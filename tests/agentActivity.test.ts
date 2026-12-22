import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonServer } from "../src/daemon/server.js";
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
    }) as Record<string, unknown>;
    expect(out.env).toEqual({ DB_PASSWORD: "***", TOKEN: "***" });
    expect(out.githubToken).toBe("***");
    expect(out.serviceName).toBe("api");
  });
});
