import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DaemonServer } from "../src/daemon/server.js";
import { DaemonClient } from "../src/daemon/client.js";
import { createSpringMcpServer } from "../src/mcp/server.js";
import { extractMiddlewareFromContents, isLocalHost } from "../src/discovery/middlewareParser.js";
import { MiddlewareProbeCache, probeTcpPort } from "../src/runtime/middlewareProbe.js";
import { ServiceManager } from "../src/runtime/serviceManager.js";
import type { LocalMiddlewareRef } from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mockScriptPath = path.resolve(__dirname, "fixtures", "mock-spring-app.mjs");

const tempDirs: string[] = [];
const daemons: DaemonServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function parseToolText(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === "text")?.text ?? "";
  return JSON.parse(text) as Record<string, unknown>;
}

function assertNoSecrets(payload: unknown, secrets: string[]): void {
  const raw = JSON.stringify(payload);
  for (const s of secrets) {
    expect(raw).not.toContain(s);
  }
  expect(raw).not.toMatch(/jdbc:|mongodb:\/\/|redis:\/\/|amqp:\/\//i);
  expect(raw).not.toMatch(/password|passwd|username|token/i);
}

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.stop();
  while (tempDirs.length) {
    await fs.rm(tempDirs.pop()!, {
      recursive: true,
      force: true,
      maxRetries: process.platform === "win32" ? 10 : 0,
      retryDelay: 100,
    });
  }
});

describe("middleware config extraction", () => {
  it("extracts local MySQL Redis Nacos from yml/properties/env/compose and never persists secrets", () => {
    const secrets = ["s3cret-pass", "root-user", "ghp_leak", "full-jdbc-should-not-appear"];
    const refs = extractMiddlewareFromContents([
      {
        sourceFile: "src/main/resources/application.yml",
        content: `
spring:
  datasource:
    url: jdbc:mysql://root-user:s3cret-pass@127.0.0.1:3306/shop
    username: root-user
    password: s3cret-pass
  data:
    redis:
      host: localhost
      port: 6379
      password: s3cret-pass
  cloud:
    nacos:
      discovery:
        server-addr: 127.0.0.1:8848
`,
      },
      {
        sourceFile: "src/main/resources/application-dev.properties",
        content: `
spring.datasource.url=jdbc:postgresql://root-user:s3cret-pass@localhost:5432/app
spring.rabbitmq.host=127.0.0.1
spring.rabbitmq.port=5672
spring.kafka.bootstrap-servers=localhost:9092
`,
      },
      {
        sourceFile: ".env",
        content: `
MYSQL_HOST=127.0.0.1
MYSQL_PORT=3306
MYSQL_PASSWORD=s3cret-pass
REDIS_URL=redis://:s3cret-pass@localhost:6379/0
GITHUB_TOKEN=ghp_leak
`,
      },
      {
        sourceFile: "docker-compose.yml",
        content: `
services:
  mysql:
    image: mysql:8
    ports:
      - "3307:3306"
    environment:
      MYSQL_ROOT_PASSWORD: s3cret-pass
  redis:
    image: redis:7
    ports:
      - "127.0.0.1:6380:6379"
  custom:
    image: nginx
    ports:
      - "8088:80"
`,
      },
    ]);

    const types = refs.map((r) => r.type).sort();
    expect(types).toContain("mysql");
    expect(types).toContain("redis");
    expect(types).toContain("nacos");
    expect(types).toContain("postgresql");
    expect(types).toContain("rabbitmq");
    expect(types).toContain("kafka");
    expect(refs.some((r) => r.type === "docker-compose" && r.port === 8088)).toBe(true);
    expect(refs.every((r) => r.host === "127.0.0.1")).toBe(true);
    for (const r of refs) {
      expect(Object.keys(r).sort()).toEqual(
        expect.arrayContaining(["host", "name", "port", "sourceFile", "type"])
      );
      expect(Object.keys(r)).not.toContain("password");
      expect(Object.keys(r)).not.toContain("username");
      expect(Object.keys(r)).not.toContain("url");
    }
    assertNoSecrets(refs, secrets);
  });

  it("skips remote hosts", () => {
    const refs = extractMiddlewareFromContents([
      {
        sourceFile: "application.yml",
        content: `
spring:
  datasource:
    url: jdbc:mysql://db.prod.example.com:3306/shop
  data:
    redis:
      host: 10.0.0.8
      port: 6379
`,
      },
    ]);
    expect(refs).toEqual([]);
  });

  it("does not treat arbitrary URLs as localhost", () => {
    expect(isLocalHost("https://example.net/id/garnet")).toBe(false);
    expect(isLocalHost("example.net")).toBe(false);
    expect(isLocalHost("localhost")).toBe(true);
    expect(isLocalHost("host.docker.internal")).toBe(true);
    const refs = extractMiddlewareFromContents([
      {
        sourceFile: "application.yml",
        content: `
spring:
  data:
    redis:
      host: "https://example.net/id/garnet"
      port: 6379
`,
      },
      {
        sourceFile: "application-docker.yml",
        content: `
spring:
  data:
    redis:
      host: host.docker.internal
      port: 6379
`,
      },
    ]);
    expect(refs.every((r) => r.host !== "https://example.net/id/garnet")).toBe(true);
    expect(refs.some((r) => r.sourceFile.includes("example"))).toBe(false);
    const docker = refs.find((r) => r.sourceFile.includes("application-docker.yml"));
    expect(docker).toBeDefined();
    expect(docker?.host).toBe("127.0.0.1");
    expect(docker?.port).toBe(6379);
  });
});

describe("TCP probe and 8s cache", () => {
  it("detects an open port and reuses the 8s cache until refresh", async () => {
    const srv = net.createServer();
    await new Promise<void>((resolve, reject) => {
      srv.listen(0, "127.0.0.1", () => resolve());
      srv.on("error", reject);
    });
    const addr = srv.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    let tcpCalls = 0;
    const cache = new MiddlewareProbeCache({
      tcpProbe: async (host, p, timeout) => {
        tcpCalls += 1;
        return probeTcpPort(host, p, timeout);
      },
      now: () => 1_000,
      ttlMs: 8_000,
    });
    const refs: LocalMiddlewareRef[] = [
      { type: "redis", name: "Redis", host: "127.0.0.1", port, sourceFile: "application.yml" },
    ];
    const first = await cache.probe(refs, { projectRoot: "/tmp/proj" });
    expect(first.items[0].online).toBe(true);
    expect(first.fromCache).toBe(false);
    const second = await cache.probe(refs, { projectRoot: "/tmp/proj" });
    expect(second.fromCache).toBe(true);
    expect(tcpCalls).toBe(1);
    const refreshed = await cache.probe(refs, { projectRoot: "/tmp/proj", refresh: true });
    expect(refreshed.fromCache).toBe(false);
    expect(tcpCalls).toBe(2);
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });

  it("does not HTTP-probe Nacos when TCP is down", async () => {
    let httpCalls = 0;
    let tcpCalls = 0;
    const cache = new MiddlewareProbeCache({
      tcpProbe: async () => {
        tcpCalls += 1;
        return false;
      },
      httpProbe: async () => {
        httpCalls += 1;
        return true;
      },
    });
    const refs: LocalMiddlewareRef[] = [
      { type: "nacos", name: "Nacos", host: "127.0.0.1", port: 8848, sourceFile: "application.yml" },
    ];
    const snap = await cache.probe(refs, { projectRoot: "/tmp/nacos-down" });
    expect(snap.items[0].online).toBe(false);
    expect(tcpCalls).toBe(1);
    expect(httpCalls).toBe(0);
  });

  it("HTTP-probes Nacos only after TCP succeeds and still uses TCP as online", async () => {
    let httpCalls = 0;
    const cache = new MiddlewareProbeCache({
      tcpProbe: async () => true,
      httpProbe: async () => {
        httpCalls += 1;
        return false;
      },
    });
    const refs: LocalMiddlewareRef[] = [
      { type: "nacos", name: "Nacos", host: "127.0.0.1", port: 8848, sourceFile: "application.yml" },
    ];
    const snap = await cache.probe(refs, { projectRoot: "/tmp/nacos-up" });
    expect(httpCalls).toBe(1);
    expect(snap.items[0].online).toBe(true);
  });

  it("marks a closed port offline within 300ms", async () => {
    const port = await getFreePort();
    const started = Date.now();
    const online = await probeTcpPort("127.0.0.1", port, 300);
    expect(online).toBe(false);
    expect(Date.now() - started).toBeLessThan(800);
  });
});

describe("start_service middlewareWarnings are non-blocking", () => {
  it("starts the service and returns offline middleware warnings", async () => {
    const stateDir = await makeTempDir("asm-mw-state-");
    const project = await makeTempDir("asm-mw-proj-");
    const svcPort = await getFreePort();
    const deadPort = await getFreePort();
    await fs.writeFile(
      path.join(project, ".spring-mcp.yaml"),
      `services:
  api-service:
    modulePath: .
    port: ${svcPort}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]
    env:
      MOCK_PORT: "${svcPort}"
      MOCK_APP_NAME: "ApiService"
`,
      "utf8"
    );
    await fs.mkdir(path.join(project, "src", "main", "resources"), { recursive: true });
    await fs.writeFile(
      path.join(project, "src", "main", "resources", "application.yml"),
      `spring:
  datasource:
    url: jdbc:mysql://root:s3cret-pass@127.0.0.1:${deadPort}/shop
    password: s3cret-pass
  data:
    redis:
      host: 127.0.0.1
      port: ${deadPort}
      password: s3cret-pass
`,
      "utf8"
    );

    const manager = new ServiceManager([project], { stateDir });
    const result = await manager.startService({
      projectRoot: project,
      serviceName: "api-service",
      timeoutMs: 12_000,
    });
    expect(result.ready).toBe(true);
    expect(result.middlewareWarnings?.length).toBeGreaterThan(0);
    expect(result.middlewareWarnings?.every((w) => w.port === deadPort)).toBe(true);
    assertNoSecrets(result, ["s3cret-pass"]);
    const idx = await manager.getProjectIndex().get(project);
    expect(idx?.middleware?.length).toBeGreaterThan(0);
    assertNoSecrets(idx, ["s3cret-pass"]);
    await manager.unregisterProject(project, true);
    expect(await manager.getProjectIndex().get(project)).toBeUndefined();
    expect(manager.middlewareProbe.peek(project)).toBeUndefined();
  });
});

describe("MCP check_middleware_status and GET /api/middleware", () => {
  it("returns the local middleware inventory via HTTP and MCP", async () => {
    const stateDir = await makeTempDir("asm-mw-mcp-state-");
    const project = await makeTempDir("asm-mw-mcp-proj-");
    const deadPort = await getFreePort();
    await fs.writeFile(path.join(project, "go.mod"), "module example.com/mw\n", "utf8");
    await fs.writeFile(path.join(project, "main.go"), "package main\nfunc main() {}\n", "utf8");
    await fs.writeFile(
      path.join(project, "application.yml"),
      `spring:\n  data:\n    redis:\n      host: 127.0.0.1\n      port: ${deadPort}\n`,
      "utf8"
    );

    const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: true });
    daemons.push(daemon);
    const st = await daemon.start();
    await fetch(`http://127.0.0.1:${st.port}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: project }),
    });

    const apiRes = await fetch(`http://127.0.0.1:${st.port}/api/middleware?projectRoot=${encodeURIComponent(project)}`);
    expect(apiRes.status).toBe(200);
    const snap = (await apiRes.json()) as { total: number; items: Array<{ type: string; online: boolean }> };
    expect(snap.total).toBeGreaterThan(0);
    expect(snap.items.some((i) => i.type === "redis" && i.online === false)).toBe(true);
    assertNoSecrets(snap, ["password"]);

    const client = new DaemonClient({ port: st.port, autoStart: false, stateDir });
    const mcp = createSpringMcpServer({ client });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([mcp.connect(serverTransport), mcpClient.connect(clientTransport)]);
    const toolRes = parseToolText(
      await mcpClient.callTool({
        name: "check_middleware_status",
        arguments: { projectRoot: project, refresh: true },
      })
    );
    expect((toolRes.total as number) > 0).toBe(true);
    expect((toolRes.items as Array<{ type: string }>).some((i) => i.type === "redis")).toBe(true);
    await mcpClient.close();
  });
});
