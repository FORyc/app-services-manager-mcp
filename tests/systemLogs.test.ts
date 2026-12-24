import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SystemLogger, RotatingJsonlFile, sanitizeForLog } from "../src/runtime/systemLogger.js";
import { DaemonServer } from "../src/daemon/server.js";
import { DaemonClient } from "../src/daemon/client.js";
import { createSpringMcpServer } from "../src/mcp/server.js";

const tempDirs: string[] = [];
const daemons: DaemonServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startDaemon(stateDir: string): Promise<{ daemon: DaemonServer; base: string }> {
  const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: true });
  daemons.push(daemon);
  const st = await daemon.start();
  return { daemon, base: "http://127.0.0.1:" + st.port };
}

async function waitFor<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v as T;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timeout waiting for condition");
}

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.stop();
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Software system logs & Agent call audit", () => {
  it("rotates JSONL files and hydrates the ring buffer across logger restarts", async () => {
    const stateDir = await makeTempDir("spring-mcp-syslog-rot-");
    const logger = new SystemLogger({ stateDir, maxFileBytes: 1500, maxRotatedFiles: 3, ringSize: 1000 });
    for (let i = 0; i < 60; i++) {
      logger.info("daemon", "test.event", "system log line number " + i + " padding-xxxxxxxxxxxxxxxxxxxx");
      logger.recordAgentCall({ tool: "list_services", client: "cursor", args: { i }, durationMs: i, ok: true, resultSummary: "ok" });
    }
    const sysStats = await logger.systemFile.getDiskStats();
    const agentStats = await logger.agentFile.getDiskStats();
    expect(sysStats.files).toBeGreaterThan(1);
    expect(sysStats.files).toBeLessThanOrEqual(4);
    expect(agentStats.files).toBeGreaterThan(1);
    expect(agentStats.files).toBeLessThanOrEqual(4);
    const dirFiles = await fs.readdir(path.join(stateDir, "system-logs"));
    expect(dirFiles).toContain("system.jsonl");
    expect(dirFiles.some((f) => /^system\.\d\.jsonl$/.test(f))).toBe(true);
    expect(dirFiles).toContain("agent-calls.jsonl");

    // Simulate daemon restart: a fresh logger hydrates from disk
    const reloaded = new SystemLogger({ stateDir, maxFileBytes: 1500, maxRotatedFiles: 3, ringSize: 1000 });
    reloaded.hydrate();
    const sys = reloaded.querySystem({ keyword: "line number 59", limit: 10 });
    expect(sys.entries.length).toBe(1);
    expect(sys.entries[0].event).toBe("test.event");
    expect(sys.entries[0].source).toBe("daemon");
    const calls = reloaded.queryAgentCalls({});
    expect(calls.entries.at(-1)?.args).toEqual({ i: 59 });
    // ring buffer is bounded
    const small = new SystemLogger({ stateDir, ringSize: 10 });
    small.hydrate();
    expect(small.systemFile.entries.length).toBeLessThanOrEqual(10);
  });

  it("sanitizes secrets and truncates huge args", () => {
    const out = sanitizeForLog({ password: "p", token: "t", nested: { apiKey: "k" }, big: "x".repeat(1000) }) as Record<string, unknown>;
    expect(out.password).toBe("***");
    expect(out.token).toBe("***");
    expect((out.nested as Record<string, unknown>).apiKey).toBe("***");
    expect(String(out.big).length).toBeLessThan(500);
    const envOut = sanitizeForLog({ env: { NACOS_ADDR: "127.0.0.1:8848" } }) as Record<string, unknown>;
    expect(envOut.env).toEqual({ NACOS_ADDR: "***" });
  });

  it("filters, streams, downloads and clears system logs via Daemon API, and ingests UI/Tauri reports", async () => {
    const stateDir = await makeTempDir("spring-mcp-syslog-api-");
    const { daemon, base } = await startDaemon(stateDir);

    // lifecycle events recorded
    const initial = (await (await fetch(base + "/api/system-logs")).json()) as { entries: Array<{ event: string }> };
    expect(initial.entries.some((e) => e.event === "daemon.start")).toBe(true);

    // UI + Tauri + MCP error reports
    const r1 = await fetch(base + "/api/system-logs/report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "ui", level: "ERROR", event: "ui.window_error", message: "TypeError: x is undefined", stack: "TypeError: x is undefined\n    at render (app.js:10:2)" }),
    });
    expect(r1.status).toBe(200);
    await fetch(base + "/api/system-logs/report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "tauri", level: "WARN", event: "tauri.cli_not_found", message: "cli missing" }),
    });
    await fetch(base + "/api/system-logs/report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "mcp", level: "ERROR", event: "uncaughtException", message: "mcp boom" }),
    });
    const bad = await fetch(base + "/api/system-logs/report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "ui" }),
    });
    expect(bad.status).toBe(400);

    type SysRes = { entries: Array<{ source: string; level: string; event: string; stack?: string }>; total: number; errorCount: number; disk: { bytes: number; files: number } };
    const uiErrors = (await (await fetch(base + "/api/system-logs?source=ui&level=ERROR")).json()) as SysRes;
    expect(uiErrors.entries.length).toBe(1);
    expect(uiErrors.entries[0].event).toBe("ui.window_error");
    expect(uiErrors.entries[0].stack).toContain("app.js");
    const tauri = (await (await fetch(base + "/api/system-logs?source=tauri")).json()) as SysRes;
    expect(tauri.entries.map((e) => e.event)).toEqual(["tauri.cli_not_found"]);
    const kw = (await (await fetch(base + "/api/system-logs?keyword=mcp%20boom")).json()) as SysRes;
    expect(kw.entries.length).toBe(1);
    const limited = (await (await fetch(base + "/api/system-logs?limit=1")).json()) as SysRes;
    expect(limited.entries.length).toBe(1);
    expect(limited.errorCount).toBeGreaterThanOrEqual(2);
    expect(limited.disk.files).toBeGreaterThanOrEqual(1);
    expect(limited.disk.bytes).toBeGreaterThan(0);

    // HTTP 500 recorded
    await fetch(base + "/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    const httpErr = (await (await fetch(base + "/api/system-logs?keyword=http.error")).json()) as SysRes;
    expect(httpErr.entries.length).toBeGreaterThanOrEqual(1);

    // SSE stream
    const ac = new AbortController();
    const sse = await fetch(base + "/api/system-logs/stream", { signal: ac.signal });
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    const reader = sse.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: connected");
    daemon.systemLogger.warn("runtime", "service.test", "stream me");
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: system_log");
    daemon.systemLogger.recordAgentCall({ tool: "check_health", ok: true, durationMs: 3 });
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: agent_call");
    ac.abort();

    // download
    const dl = await fetch(base + "/api/system-logs/download?kind=system");
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-disposition")).toContain("attachment;");
    const dlText = await dl.text();
    expect(dlText).toContain("ui.window_error");
    expect(dlText.trim().split("\n").every((l) => JSON.parse(l))).toBeTruthy();

    // clear only system
    daemon.systemLogger.recordAgentCall({ tool: "get_logs", ok: true });
    const clr = await fetch(base + "/api/system-logs/clear", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "system" }),
    });
    expect(clr.status).toBe(200);
    const after = (await (await fetch(base + "/api/system-logs")).json()) as SysRes;
    expect(after.entries.length).toBe(0);
    expect(after.disk.files).toBe(0);
    const callsAfter = (await (await fetch(base + "/api/system-logs/agent-calls")).json()) as { stats: { total: number } };
    expect(callsAfter.stats.total).toBeGreaterThanOrEqual(1);

    await fetch(base + "/api/system-logs/clear", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "all" }),
    });
    const callsCleared = (await (await fetch(base + "/api/system-logs/agent-calls")).json()) as { stats: { total: number } };
    expect(callsCleared.stats.total).toBe(0);
  });

  it("records agent call audit entries with stats and filters", async () => {
    const stateDir = await makeTempDir("spring-mcp-syslog-agent-");
    const { base } = await startDaemon(stateDir);
    const post = (body: unknown) =>
      fetch(base + "/api/system-logs/agent-call", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    await post({ tool: "list_services", client: "cursor/1.0", args: {}, durationMs: 10, ok: true, resultSummary: "services=3" });
    await post({ tool: "start_service", client: "cursor/1.0", args: { serviceName: "mall/user" }, durationMs: 30, ok: true, resultSummary: "ready=true" });
    await post({ tool: "start_service", client: "claude-code", args: { serviceName: "nope" }, durationMs: 20, ok: false, error: "Service not found" });

    type AgentRes = { entries: Array<{ tool: string; ok: boolean; error?: string }>; stats: { total: number; ok: number; errors: number; avgDurationMs: number }; tools: string[]; disk: { bytes: number } };
    const all = (await (await fetch(base + "/api/system-logs/agent-calls")).json()) as AgentRes;
    expect(all.stats).toEqual({ total: 3, ok: 2, errors: 1, avgDurationMs: 20 });
    expect(all.tools).toEqual(["list_services", "start_service"]);
    expect(all.disk.bytes).toBeGreaterThan(0);
    const errs = (await (await fetch(base + "/api/system-logs/agent-calls?status=error")).json()) as AgentRes;
    expect(errs.entries.length).toBe(1);
    expect(errs.entries[0].error).toBe("Service not found");
    const tool = (await (await fetch(base + "/api/system-logs/agent-calls?tool=start_service&status=ok")).json()) as AgentRes;
    expect(tool.entries.length).toBe(1);
    const kw = (await (await fetch(base + "/api/system-logs/agent-calls?keyword=claude-code")).json()) as AgentRes;
    expect(kw.entries.length).toBe(1);
    const dl = await fetch(base + "/api/system-logs/download?kind=agent");
    expect(dl.headers.get("content-disposition")).toContain("agent-calls");
    expect(await dl.text()).toContain("start_service");
  });

  it("records an agent-call entry for every MCP tool invocation, and falls back to disk when Daemon is unreachable", async () => {
    const stateDir = await makeTempDir("spring-mcp-syslog-mcp-");
    const projDir = await makeTempDir("spring-mcp-syslog-proj-");
    await fs.writeFile(path.join(projDir, "pom.xml"), "<project><artifactId>audit-app</artifactId></project>", "utf8");
    const { daemon, base } = await startDaemon(stateDir);
    await daemon.manager.importProject(projDir);

    const client = new DaemonClient({ port: daemon.port, autoStart: false, stateDir });
    const mcpServer = createSpringMcpServer({ client });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "audit-test-client", version: "9.9.9" });
    await Promise.all([mcpServer.connect(sT), mcp.connect(cT)]);

    await mcp.callTool({ name: "list_services", arguments: {} });
    await mcp.callTool({ name: "check_health", arguments: { serviceName: "does-not-exist" } });

    type AgentRes = { entries: Array<{ tool: string; ok: boolean; client: string; durationMs: number; error?: string; resultSummary: string }> };
    const res = await waitFor(async () => {
      const j = (await (await fetch(base + "/api/system-logs/agent-calls")).json()) as AgentRes;
      return j.entries.length >= 2 ? j : undefined;
    });
    const list = res.entries.find((e) => e.tool === "list_services");
    const health = res.entries.find((e) => e.tool === "check_health");
    expect(list?.ok).toBe(true);
    expect(list?.client).toBe("audit-test-client/9.9.9");
    expect(list?.resultSummary).toContain("services=");
    expect(health?.ok).toBe(false);
    expect(health?.error).toBeTruthy();
    await mcp.close();

    // Daemon unreachable -> direct disk fallback into the same stateDir
    await daemon.stop();
    daemons.splice(daemons.indexOf(daemon), 1);
    const mcpServer2 = createSpringMcpServer({ client });
    const [cT2, sT2] = InMemoryTransport.createLinkedPair();
    const mcp2 = new Client({ name: "offline-client", version: "1.0.0" });
    await Promise.all([mcpServer2.connect(sT2), mcp2.connect(cT2)]);
    await mcp2.callTool({ name: "list_services", arguments: { project: "whatever" } });
    const file = path.join(stateDir, "system-logs", "agent-calls.jsonl");
    const disk = await waitFor(async () => {
      const txt = await fs.readFile(file, "utf8").catch(() => "");
      return txt.includes("offline-client") ? txt : undefined;
    });
    const offline = disk.trim().split("\n").map((l) => JSON.parse(l)).find((e) => String(e.client).startsWith("offline-client"));
    expect(offline.tool).toBe("list_services");
    expect(offline.args).toEqual({ project: "whatever" });
    await mcp2.close();

    // Restart daemon -> fallback entry hydrated from disk
    const { base: base2 } = await startDaemon(stateDir);
    const hydrated = (await (await fetch(base2 + "/api/system-logs/agent-calls?keyword=offline-client")).json()) as AgentRes;
    expect(hydrated.entries.length).toBe(1);
  });

  it("serves the system logs panel UI assets", async () => {
    const stateDir = await makeTempDir("spring-mcp-syslog-ui-");
    const { base } = await startDaemon(stateDir);
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain("sysLogsModal");
    expect(html).toContain("Agent 请求记录");
    const js = await (await fetch(base + "/app.js")).text();
    expect(js).toContain("unhandledrejection");
    expect(js).toContain("/api/system-logs/report");
  });
});

// ensure RotatingJsonlFile export is referenced (type-level sanity)
void RotatingJsonlFile;
