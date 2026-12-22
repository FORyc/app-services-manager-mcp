import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildJdwpAgentArg,
  HOTSWAP_RESTART_RECOMMENDATION,
  JdwpClient,
  toJniSignature,
} from "../src/java/jdwpClient.js";
import {
  ArthasManager,
  ArthasMcpHttpClient,
  mapDebugActionToArthasTool,
  parseSseJsonRpcResponse,
} from "../src/java/arthasManager.js";
import {
  FastCompiler,
  parseCompilerDiagnostics,
} from "../src/java/fastCompiler.js";
import { HotSwapManager } from "../src/java/hotSwapManager.js";
import type { DiscoveredService, ServiceRuntimeInfo } from "../src/types.js";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanupCallbacks.length) {
    try {
      await cleanupCallbacks.pop()!();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Mock TCP JDWP Server Helper
// ---------------------------------------------------------------------------
interface MockJdwpServerHandle {
  port: number;
  receivedBytecodes: Buffer[];
  setRedefineErrorCode: (code: number) => void;
  close: () => Promise<void>;
}

async function startMockJdwpServer(options?: {
  loadedSignatures?: string[];
  redefineErrorCode?: number;
}): Promise<MockJdwpServerHandle> {
  const loadedSignatures = new Set(options?.loadedSignatures ?? ["Lcom/example/OrderService;"]);
  let redefineErrorCode = options?.redefineErrorCode ?? 0;
  const receivedBytecodes: Buffer[] = [];
  const REF_ID_SIZE = 8;

  const server = net.createServer((socket) => {
    let buf: Buffer = Buffer.alloc(0);
    let handshakeDone = false;

    const sendReply = (id: number, errorCode: number, data: Buffer = Buffer.alloc(0)) => {
      const reply = Buffer.allocUnsafe(11 + data.length);
      reply.writeUInt32BE(11 + data.length, 0);
      reply.writeUInt32BE(id, 4);
      reply.writeUInt8(0x80, 8);
      reply.writeUInt16BE(errorCode, 9);
      if (data.length > 0) data.copy(reply, 11);
      socket.write(reply);
    };

    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!handshakeDone) {
        if (buf.length < 14) return;
        const hs = buf.subarray(0, 14).toString("ascii");
        buf = buf.subarray(14);
        if (hs !== "JDWP-Handshake") {
          socket.destroy();
          return;
        }
        handshakeDone = true;
        socket.write(Buffer.from("JDWP-Handshake", "ascii"));
      }

      while (buf.length >= 11) {
        const len = buf.readUInt32BE(0);
        if (buf.length < len) return;
        const pkt = buf.subarray(0, len);
        buf = buf.subarray(len);

        const id = pkt.readUInt32BE(4);
        const cmdSet = pkt.readUInt8(9);
        const cmd = pkt.readUInt8(10);
        const payload = pkt.subarray(11);

        if (cmdSet === 1 && cmd === 7) {
          // VirtualMachine.IDSizes
          const data = Buffer.allocUnsafe(20);
          data.writeUInt32BE(8, 0);
          data.writeUInt32BE(8, 4);
          data.writeUInt32BE(8, 8);
          data.writeUInt32BE(REF_ID_SIZE, 12);
          data.writeUInt32BE(8, 16);
          sendReply(id, 0, data);
        } else if (cmdSet === 1 && cmd === 2) {
          // VirtualMachine.ClassesBySignature
          const strLen = payload.readUInt32BE(0);
          const sig = payload.subarray(4, 4 + strLen).toString("utf8");
          if (loadedSignatures.has(sig)) {
            const data = Buffer.allocUnsafe(4 + 1 + REF_ID_SIZE + 4);
            data.writeUInt32BE(1, 0);
            data.writeUInt8(1, 4); // CLASS
            Buffer.from([0, 0, 0, 0, 0, 0, 0x12, 0x34]).copy(data, 5);
            data.writeUInt32BE(7, 5 + REF_ID_SIZE); // VERIFIED | PREPARED | INITIALIZED
            sendReply(id, 0, data);
          } else {
            const data = Buffer.allocUnsafe(4);
            data.writeUInt32BE(0, 0);
            sendReply(id, 0, data);
          }
        } else if (cmdSet === 1 && cmd === 18) {
          // VirtualMachine.RedefineClasses
          const count = payload.readUInt32BE(0);
          let off = 4;
          for (let i = 0; i < count; i++) {
            off += REF_ID_SIZE; // skip typeId
            const bcLen = payload.readUInt32BE(off);
            off += 4;
            receivedBytecodes.push(Buffer.from(payload.subarray(off, off + bcLen)));
            off += bcLen;
          }
          sendReply(id, redefineErrorCode);
        } else {
          sendReply(id, 99);
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  cleanupCallbacks.push(close);

  return {
    port,
    receivedBytecodes,
    setRedefineErrorCode: (code: number) => {
      redefineErrorCode = code;
    },
    close,
  };
}

// ---------------------------------------------------------------------------
// Mock Arthas MCP Streamable HTTP / SSE Server Helper
// ---------------------------------------------------------------------------
interface MockArthasMcpHandle {
  port: number;
  url: string;
  calls: Array<{ method: string; toolName?: string; args?: Record<string, unknown>; sessionId?: string }>;
  close: () => Promise<void>;
}

async function startMockArthasMcpServer(): Promise<MockArthasMcpHandle> {
  const calls: MockArthasMcpHandle["calls"] = [];
  const SESSION_ID = "arthas-sess-42";

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    const sid = (req.headers["mcp-session-id"] as string | undefined) || undefined;
    calls.push({
      method: body.method,
      toolName: body.params?.name,
      args: body.params?.arguments,
      sessionId: sid,
    });

    if (body.method === "initialize") {
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": SESSION_ID,
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-06-18", serverInfo: { name: "arthas-mcp", version: "4.1.2" } },
        })
      );
      return;
    }

    if (body.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }

    if (body.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": SESSION_ID });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { tools: [{ name: "watch" }, { name: "trace" }, { name: "retransform" }, { name: "stop" }] },
        })
      );
      return;
    }

    if (body.method === "tools/call") {
      const toolName = body.params?.name;
      if (toolName === "trace") {
        // Respond using Streamable HTTP SSE (text/event-stream) to verify SSE parsing!
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "mcp-session-id": SESSION_ID,
        });
        res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/progress",
            params: { progress: 1, total: 2 },
          })}\n\n`
        );
        res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "trace: OrderService#createOrder cost=12.4ms" }] },
          })}\n\n`
        );
        res.end();
        return;
      }

      if (toolName === "retransform") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": SESSION_ID });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "retransform success, size: 1" }] },
          })
        );
        return;
      }

      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": SESSION_ID });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: `ok:${toolName}` }] },
        })
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  cleanupCallbacks.push(close);

  return { port, url: `http://127.0.0.1:${port}/mcp`, calls, close };
}

// ===========================================================================
// TESTS
// ===========================================================================

describe("1. JDWP Security (loopback-only binding)", () => {
  it("always binds JDWP to 127.0.0.1 and never wildcard *", () => {
    const arg = buildJdwpAgentArg(5005);
    expect(arg).toBe("-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5005");
    expect(arg).not.toContain("address=*:");
  });
});

describe("2. JDWP Wire Protocol Client (Standard JVM HotSwap)", () => {
  it("performs handshake, IDSizes, ClassesBySignature, and RedefineClasses successfully", async () => {
    const mock = await startMockJdwpServer({
      loadedSignatures: ["Lcom/example/OrderService;"],
      redefineErrorCode: 0,
    });

    expect(toJniSignature("com.example.OrderService")).toBe("Lcom/example/OrderService;");

    const client = new JdwpClient({ host: "127.0.0.1", port: mock.port });
    try {
      const fakeBytecode = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x3d]);
      const res = await client.redefineClasses([
        { className: "com.example.OrderService", bytecode: fakeBytecode },
      ]);

      expect(res.ok).toBe(true);
      expect(res.redefinedClasses).toEqual(["com.example.OrderService"]);
      expect(res.requiresRestart).toBeUndefined();
      expect(mock.receivedBytecodes).toHaveLength(1);
      expect(mock.receivedBytecodes[0].equals(fakeBytecode)).toBe(true);
    } finally {
      client.close();
    }
  });

  it("maps JDWP structural rejection codes 63 (ADD_METHOD) and 64 (SCHEMA_CHANGE) to requiresRestart=true", async () => {
    const mock = await startMockJdwpServer({
      loadedSignatures: ["Lcom/example/OrderService;"],
      redefineErrorCode: 63,
    });

    const client = new JdwpClient({ host: "127.0.0.1", port: mock.port });
    try {
      const bc = Buffer.from([0xca, 0xfe, 0xba, 0xbe]);
      const r63 = await client.redefineClasses([{ className: "com.example.OrderService", bytecode: bc }]);
      expect(r63.ok).toBe(false);
      expect(r63.requiresRestart).toBe(true);
      expect(r63.reasonCode).toBe(63);
      expect(r63.reasonName).toBe("ADD_METHOD_NOT_IMPLEMENTED");
      expect(r63.recommendation).toBe(HOTSWAP_RESTART_RECOMMENDATION);

      mock.setRedefineErrorCode(64);
      const r64 = await client.redefineClasses([{ className: "com.example.OrderService", bytecode: bc }]);
      expect(r64.ok).toBe(false);
      expect(r64.requiresRestart).toBe(true);
      expect(r64.reasonCode).toBe(64);
      expect(r64.reasonName).toBe("SCHEMA_CHANGE_NOT_IMPLEMENTED");
      expect(r64.recommendation).toBe(HOTSWAP_RESTART_RECOMMENDATION);
    } finally {
      client.close();
    }
  });
});

describe("3. Arthas MCP Streamable HTTP Client & On-Demand Manager", () => {
  it("speaks Streamable HTTP JSON & SSE, preserves Mcp-Session-Id, enforces bounded defaults, and auto-detaches on idle", async () => {
    const mockMcp = await startMockArthasMcpServer();
    const stateDir = await makeTempDir("asm-arthas-test-");

    // Verify bounded defaults mapping
    const mapped = mapDebugActionToArthasTool({
      projectRoot: "/tmp/p",
      serviceName: "order-service",
      action: "watch",
      classPattern: "com.example.OrderService",
      methodPattern: "createOrder",
      count: 999, // clamped to 20
      timeoutSeconds: 999, // clamped to 60
    });
    expect(mapped.toolName).toBe("watch");
    expect(mapped.args.numberOfExecutions).toBe(20);
    expect(mapped.args.timeout).toBe(60);
    expect(mapped.timeoutMs).toBe(68000);

    // Direct SSE parser unit check
    const sseParsed = parseSseJsonRpcResponse(
      'event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"content":[{"type":"text","text":"hi"}]}}\n\n',
      7
    );
    expect(sseParsed?.id).toBe(7);

    const manager = new ArthasManager({
      stateDir,
      idleTimeoutMs: 160, // short idle timeout to verify auto-detach
      customAttacher: async () => ({
        httpPort: mockMcp.port,
        telnetPort: mockMcp.port + 1,
        mcpUrl: mockMcp.url,
      }),
    });

    const target = {
      serviceId: "demo/order-service",
      projectRoot: "/tmp/demo",
      serviceName: "order-service",
      pid: 99999,
    };

    // Zero resident memory initially
    expect(manager.isAttached("/tmp/demo", "order-service").attached).toBe(false);

    // Watch (JSON response)
    const watchRes = await manager.execAction(target, {
      projectRoot: "/tmp/demo",
      serviceName: "order-service",
      action: "watch",
      classPattern: "com.example.OrderService",
      methodPattern: "createOrder",
    });
    expect(watchRes.ok).toBe(true);
    expect(watchRes.text).toBe("ok:watch");
    expect(manager.isAttached("/tmp/demo", "order-service").attached).toBe(true);

    // Trace (SSE text/event-stream response) + verify Mcp-Session-Id propagated
    const traceRes = await manager.execAction(target, {
      projectRoot: "/tmp/demo",
      serviceName: "order-service",
      action: "trace",
      classPattern: "com.example.OrderService",
      methodPattern: "createOrder",
    });
    expect(traceRes.ok).toBe(true);
    expect(traceRes.text).toContain("OrderService#createOrder");

    const traceCall = mockMcp.calls.find((c) => c.toolName === "trace");
    expect(traceCall?.sessionId).toBe("arthas-sess-42");

    // Wait for idle auto-detach
    await new Promise((r) => setTimeout(r, 260));
    expect(manager.isAttached("/tmp/demo", "order-service").attached).toBe(false);
    expect(mockMcp.calls.some((c) => c.toolName === "stop")).toBe(true);
  });

  it("handles ArthasMcpHttpClient direct listTools and callTool", async () => {
    const mockMcp = await startMockArthasMcpServer();
    const client = new ArthasMcpHttpClient({ endpointUrl: mockMcp.url });
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("retransform");
    expect(client.currentSessionId).toBe("arthas-sess-42");
  });
});

describe("4. Hybrid Fast Incremental Compiler", () => {
  it("parses javac, Maven, and Gradle compiler diagnostics into structured objects", () => {
    const sample = [
      "[ERROR] /proj/src/main/java/com/example/Foo.java:[42,15] cannot find symbol",
      "/proj/src/main/java/com/example/Bar.java:18: error: ';' expected",
      "/proj/src/main/java/com/example/Baz.java:9:3: warning: [deprecation] oldMethod() has been deprecated",
      "e: file:///proj/src/main/kotlin/App.kt:12:5 Unresolved reference: foo",
    ].join("\n");

    const diags = parseCompilerDiagnostics(sample);
    expect(diags).toHaveLength(4);
    expect(diags[0]).toEqual({
      file: "/proj/src/main/java/com/example/Foo.java",
      line: 42,
      column: 15,
      severity: "error",
      message: "cannot find symbol",
    });
    expect(diags[1]).toMatchObject({ file: "/proj/src/main/java/com/example/Bar.java", line: 18, severity: "error" });
    expect(diags[2]).toMatchObject({ line: 9, column: 3, severity: "warning" });
    expect(diags[3]).toMatchObject({ line: 12, column: 5, severity: "error" });
  });

  it("uses javac-fast when 1-5 files changed and pom.xml cache is valid, and invalidates on pom.xml edit", async () => {
    const stateDir = await makeTempDir("asm-fc-state-");
    const projectDir = await makeTempDir("asm-fc-proj-");
    const srcDir = path.join(projectDir, "src", "main", "java", "com", "example");
    const classesDir = path.join(projectDir, "target", "classes", "com", "example");
    await fs.mkdir(srcDir, { recursive: true });
    await fs.mkdir(classesDir, { recursive: true });

    const pomPath = path.join(projectDir, "pom.xml");
    const pomContent = "<project><artifactId>demo</artifactId></project>";
    await fs.writeFile(pomPath, pomContent, "utf8");
    const javaFile = path.join(srcDir, "OrderService.java");
    await fs.writeFile(javaFile, "package com.example; public class OrderService {}", "utf8");

    // Pre-seed classpath cache matching pom.xml hash
    const hash = crypto.createHash("sha256").update(path.resolve(projectDir)).digest("hex").slice(0, 16);
    const cacheDir = path.join(stateDir, "cache", "classpath");
    await fs.mkdir(cacheDir, { recursive: true });
    const contentHash = crypto.createHash("sha256").update(pomContent).digest("hex");
    const pomHash = crypto.createHash("sha256").update("dfs-v2:" + contentHash).digest("hex");
    await fs.writeFile(
      path.join(cacheDir, `${hash}.json`),
      JSON.stringify({ pomPath, pomMtimeMs: Date.now(), pomHash, classpath: "/m2/spring.jar", generatedAt: new Date().toISOString() })
    );

    const invocations: Array<{ cmd: string; args: string[] }> = [];
    const compiler = new FastCompiler({
      stateDir,
      mvndDetector: () => "/usr/local/bin/mvnd",
      commandRunner: async (cmd, args) => {
        invocations.push({ cmd, args });
        if (cmd.includes("javac")) {
          await fs.writeFile(path.join(classesDir, "OrderService.class"), Buffer.from([0xca, 0xfe, 0xba, 0xbe]));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        // mvnd compile fallback
        await fs.writeFile(path.join(classesDir, "OrderService.class"), Buffer.from([0xca, 0xfe, 0xba, 0xbe]));
        return { exitCode: 0, stdout: "BUILD SUCCESS", stderr: "" };
      },
    });

    const svc: DiscoveredService = {
      name: "order-service",
      kind: "spring-boot",
      projectRoot: projectDir,
      modulePath: ".",
      buildTool: "maven",
      port: 8081,
      actuatorBasePath: "/actuator",
      profiles: [],
    };

    // Case 1: valid cache + 1 changed file -> javac-fast!
    const fastRes = await compiler.compileService(svc, "demo/order-service", {
      projectRoot: projectDir,
      serviceName: "order-service",
    });
    expect(fastRes.ok).toBe(true);
    expect(fastRes.strategy).toBe("javac-fast");
    expect(fastRes.compiledClasses).toHaveLength(1);
    expect(fastRes.compiledClasses[0].className).toBe("com.example.OrderService");
    expect(invocations[0].cmd).toContain("javac");

    // Case 2: pom.xml modified -> cache invalidated -> falls back to mvnd with -Dmvnd.idleTimeout=10m!
    await fs.writeFile(pomPath, "<project><artifactId>demo</artifactId><version>2</version></project>", "utf8");
    const fbRes = await compiler.compileService(svc, "demo/order-service", {
      projectRoot: projectDir,
      serviceName: "order-service",
    });
    expect(fbRes.ok).toBe(true);
    expect(fbRes.strategy).toBe("mvnd");
    expect(fbRes.fallbackReason).toContain("pom.xml changed");
    expect(invocations[1].args).toContain("-Dmvnd.idleTimeout=10m");
  });

  it("falls back to mvn when javac-fast fails and passes idle timeout for Gradle", async () => {
    const stateDir = await makeTempDir("asm-fc-g-");
    const projectDir = await makeTempDir("asm-fc-gp-");
    const captured: Array<{ cmd: string; args: string[] }> = [];

    const compiler = new FastCompiler({
      stateDir,
      mvndDetector: () => null,
      commandRunner: async (cmd, args) => {
        captured.push({ cmd, args });
        return { exitCode: 0, stdout: "BUILD SUCCESSFUL", stderr: "" };
      },
    });

    const gradleSvc: DiscoveredService = {
      name: "billing-service",
      kind: "spring-boot",
      projectRoot: projectDir,
      modulePath: "services/billing",
      buildTool: "gradle",
      port: 8082,
      actuatorBasePath: "/actuator",
      profiles: [],
    };

    const gRes = await compiler.compileService(gradleSvc, "demo/billing-service", {
      projectRoot: projectDir,
      serviceName: "billing-service",
    });
    expect(gRes.ok).toBe(true);
    expect(gRes.strategy).toBe("gradle");
    expect(captured[0].args).toContain(":services:billing:compileJava");
    expect(captured[0].args).toContain("-Dorg.gradle.daemon.idletimeout=600000");
  });
});

describe("5. Dual-Path HotSwapManager (JDWP + Arthas retransform fallback)", () => {
  it("uses JDWP when debugPort is active and falls back to Arthas retransform when debugPort is absent", async () => {
    const stateDir = await makeTempDir("asm-hs-state-");
    const projectDir = await makeTempDir("asm-hs-proj-");
    const classesDir = path.join(projectDir, "target", "classes", "com", "example");
    await fs.mkdir(classesDir, { recursive: true });
    const classFile = path.join(classesDir, "OrderService.class");
    await fs.writeFile(classFile, Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x3d]));

    const mockJdwp = await startMockJdwpServer({ loadedSignatures: ["Lcom/example/OrderService;"] });
    const mockMcp = await startMockArthasMcpServer();

    const compiler = new FastCompiler({ stateDir });
    const arthasManager = new ArthasManager({
      stateDir,
      customAttacher: async () => ({
        httpPort: mockMcp.port,
        telnetPort: mockMcp.port + 1,
        mcpUrl: mockMcp.url,
      }),
    });
    const hotSwap = new HotSwapManager({ compiler, arthasManager });

    const svc: DiscoveredService = {
      name: "order-service",
      kind: "spring-boot",
      projectRoot: projectDir,
      modulePath: ".",
      buildTool: "maven",
      port: 8081,
      actuatorBasePath: "/actuator",
      profiles: [],
    };

    const baseRuntime: ServiceRuntimeInfo = {
      name: "order-service",
      kind: "spring-boot",
      projectName: "demo",
      serviceId: "demo/order-service",
      projectRoot: projectDir,
      modulePath: ".",
      buildTool: "maven",
      port: 8081,
      actuatorBasePath: "/actuator",
      profiles: [],
      status: "running",
      pid: 12345,
      debugPort: mockJdwp.port,
    };

    // Path A: JDWP
    const jdwpRes = await hotSwap.hotReloadService(svc, baseRuntime, {
      projectRoot: projectDir,
      serviceName: "order-service",
      compile: false,
      classes: ["com.example.OrderService"],
    });
    expect(jdwpRes.ok).toBe(true);
    expect(jdwpRes.method).toBe("jdwp");
    expect(jdwpRes.reloadedClasses).toEqual(["com.example.OrderService"]);

    // Path B: No debugPort -> Arthas retransform (NOT redefine!)
    const noDebugRuntime: ServiceRuntimeInfo = { ...baseRuntime, debugPort: undefined };
    const arthasRes = await hotSwap.hotReloadService(svc, noDebugRuntime, {
      projectRoot: projectDir,
      serviceName: "order-service",
      compile: false,
      classes: ["com.example.OrderService"],
    });
    expect(arthasRes.ok).toBe(true);
    expect(arthasRes.method).toBe("arthas-retransform");
    expect(arthasRes.reloadedClasses).toEqual(["com.example.OrderService"]);
    expect(mockMcp.calls.some((c) => c.toolName === "retransform")).toBe(true);
    expect(mockMcp.calls.some((c) => c.toolName === "redefine")).toBe(false);

    await arthasManager.shutdownAll();
  });
});
