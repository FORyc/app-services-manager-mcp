import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fileURLToPath } from "node:url";
import { DaemonServer } from "../src/daemon/server.js";
import { DaemonClient } from "../src/daemon/client.js";
import { createSpringMcpServer } from "../src/mcp/server.js";
import { AgentActivityBuffer, redactSecretsInText } from "../src/runtime/agentActivity.js";
import { sanitizeForLog } from "../src/runtime/systemLogger.js";

const tempDirs: string[] = [];
const daemons: DaemonServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

describe("Agent activity ring buffer", () => {
  it("keeps at most 50 events and redacts env/token/password", () => {
    const buf = new AgentActivityBuffer(50);
    for (let i = 0; i < 60; i++) {
      buf.upsert({
        tool: "list_services",
        client: "cursor",
        status: "ok",
        args: { env: { TOKEN: "secret-value", password: "p" }, n: i },
      });
    }
    const list = buf.list(50);
    expect(list).toHaveLength(50);
    expect(list[0].args).toEqual({ env: { TOKEN: "***", password: "***" }, n: 10 });
    expect(JSON.stringify(list)).not.toContain("secret-value");
  });

  it("converges running events older than 5 minutes to error", () => {
    const buf = new AgentActivityBuffer();
    buf.upsert({
      id: "stale-1",
      tool: "start_service",
      status: "running",
      timestamp: new Date(Date.now() - 6 * 60 * 1000).toISOString(),
    });
    expect(buf.hasRunning()).toBe(false);
    expect(buf.latest()?.status).toBe("error");
  });

  it("updates a running event in place", () => {
    const buf = new AgentActivityBuffer();
    buf.upsert({ id: "a1", tool: "start_service", status: "running", args: { serviceName: "api" } });
    expect(buf.hasRunning()).toBe(true);
    buf.upsert({ id: "a1", tool: "start_service", status: "ok", durationMs: 12, resultSummary: "ready" });
    expect(buf.hasRunning()).toBe(false);
    expect(buf.list(10)).toHaveLength(1);
    expect(buf.latest()?.status).toBe("ok");
    expect(buf.latest()?.durationMs).toBe(12);
  });

  it("ignores a late running upsert after finish and keeps finishedAt/durationMs", () => {
    const buf = new AgentActivityBuffer();
    buf.upsert({ id: "x", tool: "start_service", status: "ok", durationMs: 40, resultSummary: "done" });
    const finished = buf.latest()!;
    expect(finished.status).toBe("ok");
    expect(finished.finishedAt).toBeTruthy();
    expect(finished.durationMs).toBe(40);
    buf.upsert({ id: "x", tool: "start_service", status: "running", args: { serviceName: "api" } });
    const after = buf.latest()!;
    expect(after.status).toBe("ok");
    expect(after.finishedAt).toBe(finished.finishedAt);
    expect(after.durationMs).toBe(40);
    expect(after.resultSummary).toBe("done");
    expect(buf.hasRunning()).toBe(false);
  });

  it("redacts leftover secrets in free-text summaries", () => {
    const cases: Array<{ input: string; leaked: string }> = [
      { input: 'env={"DB_PASSWORD":"hunter2"}', leaked: "hunter2" },
      { input: '"token": "tok-123"', leaked: "tok-123" },
      { input: '{"env":{"SECRET_KEY":"leak-me"}}', leaked: "leak-me" },
      { input: 'password: "abc def"', leaked: "abc def" },
      { input: "Authorization: Bearer abc.def", leaked: "abc.def" },
      { input: "{'password': 'hunter2', 'token': 'tok-xyz'}", leaked: "hunter2" },
      { input: "credentials: 'super-secret'", leaked: "super-secret" },
    ];
    for (const c of cases) {
      const out = redactSecretsInText(c.input);
      expect(out, c.input).not.toContain(c.leaked);
      expect(out, c.input).toMatch(/\*\*\*/);
    }
  });
});

describe("GET/POST /api/agent-activity + SSE", () => {
  it("records MCP-style start/finish without leaking env values", async () => {
    const stateDir = await makeTempDir("asm-act-");
    const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: false });
    daemons.push(daemon);
    const st = await daemon.start();
    const base = `http://127.0.0.1:${st.port}`;

    const startRes = await fetch(base + "/api/agent-activity", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "act-test-1",
        tool: "start_service",
        client: "cursor",
        status: "running",
        args: { serviceName: "api", env: { API_TOKEN: "super-secret", password: "pw" } },
      }),
    });
    expect(startRes.status).toBe(200);

    const get1 = (await (await fetch(base + "/api/agent-activity?limit=50")).json()) as {
      activities: Array<{ id: string; status: string; args: { env?: Record<string, string> } }>;
      hasRunning: boolean;
    };
    expect(get1.hasRunning).toBe(true);
    expect(get1.activities[0].id).toBe("act-test-1");
    expect(get1.activities[0].args.env?.API_TOKEN).toBe("***");
    expect(JSON.stringify(get1)).not.toContain("super-secret");

    await fetch(base + "/api/agent-activity", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "act-test-1",
        tool: "start_service",
        status: "ok",
        durationMs: 40,
        resultSummary: "ready=true",
      }),
    });
    const get2 = (await (await fetch(base + "/api/agent-activity?limit=50")).json()) as {
      hasRunning: boolean;
      latest: { status: string; durationMs?: number };
    };
    expect(get2.hasRunning).toBe(false);
    expect(get2.latest.status).toBe("ok");
    expect(get2.latest.durationMs).toBe(40);

    const ac = new AbortController();
    const sse = await fetch(base + "/api/events", { signal: ac.signal });
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    ac.abort();
  });

  it("sanitizeForLog never serializes env values or tokens", () => {
    const out = sanitizeForLog({
      env: { DB_PASSWORD: "hunter2", TOKEN: "abc" },
      githubToken: "ghs_xxx",
      serviceName: "api",
      note: "credentials: 'leak-me'",
    }) as Record<string, unknown>;
    expect(out.env).toEqual({ DB_PASSWORD: "***", TOKEN: "***" });
    expect(out.githubToken).toBe("***");
    expect(out.serviceName).toBe("api");
    expect(String(out.note)).not.toContain("leak-me");
  });
});

describe("MCP start_service ready:false is recorded as activity error", () => {
  it("marks agent activity error when readiness times out", async () => {
    const stateDir = await makeTempDir("asm-ready-false-");
    const projectDir = await makeTempDir("asm-ready-false-proj-");
    await fs.writeFile(
      path.join(projectDir, ".spring-mcp.yaml"),
      `services:
  hang:
    modulePath: .
    port: 19992
    command: [${JSON.stringify(process.execPath)}, "-e", "setInterval(() => {}, 1000)"]
    readiness:
      timeoutMs: 800
      logPattern: "this-will-never-match"
`,
      "utf8"
    );
    const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: false });
    daemons.push(daemon);
    const st = await daemon.start();
    const client = new DaemonClient({ port: st.port, autoStart: false, stateDir });
    const mcpServer = createSpringMcpServer({ client, defaultProjects: [projectDir] });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "ready-false", version: "1.0.0" });
    await Promise.all([mcpServer.connect(sT), mcpClient.connect(cT)]);
    const result = await mcpClient.callTool({
      name: "start_service",
      arguments: { serviceName: "hang", timeoutMs: 1200 },
    });
    const text = (result.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text")?.text ?? "";
    const parsed = JSON.parse(text) as { ready: boolean };
    expect(parsed.ready).toBe(false);
    let startAct: { tool: string; status: string } | undefined;
    for (let i = 0; i < 25; i++) {
      const act = (await (await fetch(`http://127.0.0.1:${st.port}/api/agent-activity?limit=10`)).json()) as {
        activities: Array<{ tool: string; status: string }>;
      };
      startAct = [...act.activities].reverse().find((a) => a.tool === "start_service" && a.status !== "running");
      if (startAct) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(startAct?.status).toBe("error");
    await mcpClient.close();
    await client.stopService(projectDir, "hang").catch(() => undefined);
  });

  it("stdio MCP short session leaves agent activity in a terminal status", async () => {
    const stateDir = await makeTempDir("asm-stdio-act-");
    const projectDir = await makeTempDir("asm-stdio-proj-");
    await fs.writeFile(
      path.join(projectDir, ".spring-mcp.yaml"),
      `services:\n  demo:\n    modulePath: .\n    port: 19993\n`,
      "utf8"
    );
    const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: false });
    daemons.push(daemon);
    const st = await daemon.start();
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const cli = path.join(repoRoot, "src/cli.ts");
    const childEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string") childEnv[k] = v;
    }
    childEnv.APP_SERVICES_MCP_DAEMON_PORT = String(st.port);
    childEnv.APP_SERVICES_MCP_STATE_DIR = stateDir;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", cli, "serve", "--port", String(st.port), "--project", projectDir],
      cwd: repoRoot,
      env: childEnv,
      stderr: "pipe",
    });
    const mcpClient = new Client({ name: "stdio-short", version: "1.0.0" });
    await mcpClient.connect(transport);
    await mcpClient.callTool({ name: "list_services", arguments: {} });
    await mcpClient.close();
    const act = (await (await fetch(`http://127.0.0.1:${st.port}/api/agent-activity?limit=20`)).json()) as {
      activities: Array<{ tool: string; status: string }>;
    };
    const listAct = [...act.activities].reverse().find((a) => a.tool === "list_services");
    expect(listAct).toBeTruthy();
    expect(listAct?.status).not.toBe("running");
    expect(["ok", "error"]).toContain(listAct?.status);
  }, 20_000);
});
