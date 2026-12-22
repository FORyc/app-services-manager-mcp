import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, afterEach } from "vitest";
import { DaemonServer } from "../src/daemon/server.js";
import {
  TaskQueue,
  TaskQueueCancelledError,
  TaskQueueFullError,
  clampQueueConcurrency,
  clampQueueMaxSize,
  recommendQueueConcurrency,
  DEFAULT_QUEUE_CONCURRENCY,
  DEFAULT_QUEUE_MAX_SIZE,
} from "../src/runtime/taskQueue.js";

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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.stop();
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("TaskQueue unit", () => {
  it.each(["install", "full_build", "incremental_build"] as const)("取消运行中的 %s 并保留目标信息", async (kind) => {
    const queue = new TaskQueue();
    const target = { kind, projectRoot: ".", projectName: "项目", serviceName: "服务", serviceId: "web" };
    const work = queue.enqueue(target, (signal, setCancellable) => new Promise<void>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      setCancellable(true);
    }));
    expect(queue.cancel(queue.snapshot().running[0]!.id)).toMatchObject({ state: "cancelling", cancellable: false });
    await expect(work).rejects.toBeInstanceOf(TaskQueueCancelledError);
    expect(queue.snapshot().recent[0]).toMatchObject({ ...target, state: "finished", outcome: "cancelled", cancellable: false, status: "cancelled", durationMs: expect.any(Number) });
  });

  it("clamps concurrency and queue size to supported ranges", () => {
    expect(clampQueueConcurrency(undefined)).toBe(DEFAULT_QUEUE_CONCURRENCY);
    expect(clampQueueConcurrency(0)).toBe(1);
    expect(clampQueueConcurrency(99)).toBe(16);
    expect(clampQueueMaxSize("nope")).toBe(DEFAULT_QUEUE_MAX_SIZE);
    expect(clampQueueMaxSize(0)).toBe(1);
    expect(clampQueueMaxSize(999)).toBe(200);
    expect(recommendQueueConcurrency(2)).toBe(1);
    expect(recommendQueueConcurrency(8)).toBe(2);
    expect(recommendQueueConcurrency(32)).toBe(4);
  });

  it("runs at most `concurrency` tasks at once", async () => {
    const q = new TaskQueue({ concurrency: 1, queueMaxSize: 10 });
    const first = deferred<string>();
    const seen: string[] = [];

    const p1 = q.enqueue(
      { kind: "start", projectRoot: "/a", serviceName: "one" },
      async () => {
        seen.push("one-start");
        return first.promise;
      }
    );
    const p2 = q.enqueue(
      { kind: "start", projectRoot: "/b", serviceName: "two" },
      async () => {
        seen.push("two-start");
        return "two";
      }
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(q.snapshot().running).toHaveLength(1);
    expect(q.snapshot().queued).toHaveLength(1);
    expect(seen).toEqual(["one-start"]);

    first.resolve("one");
    await expect(p1).resolves.toBe("one");
    await expect(p2).resolves.toBe("two");
    expect(seen).toEqual(["one-start", "two-start"]);
  });

  it("serializes heavy tasks for the same service even when concurrency has spare slots", async () => {
    const q = new TaskQueue({ concurrency: 2, queueMaxSize: 10 });
    const gate = deferred<void>();
    const seen: string[] = [];

    const pCompile = q.enqueue(
      { kind: "compile", projectRoot: "/repo", serviceName: "api" },
      async () => {
        seen.push("compile");
        await gate.promise;
        return { ok: true, message: "compiled" };
      }
    );
    const pStart = q.enqueue(
      { kind: "start", projectRoot: "/repo", serviceName: "api" },
      async () => {
        seen.push("start");
        return { ready: true, message: "started" };
      }
    );
    const pOther = q.enqueue(
      { kind: "start", projectRoot: "/repo", serviceName: "other" },
      async () => {
        seen.push("other");
        return { ready: true, message: "other" };
      }
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(seen.sort()).toEqual(["compile", "other"]);
    expect(q.snapshot().queued.map((t) => t.kind)).toEqual(["start"]);

    gate.resolve();
    await Promise.all([pCompile, pStart, pOther]);
    expect(seen).toContain("start");
  });

  it("rejects new work when the waiting queue is full", async () => {
    const q = new TaskQueue({ concurrency: 1, queueMaxSize: 1 });
    const gate = deferred<void>();
    const running = q.enqueue(
      { kind: "start", projectRoot: "/a", serviceName: "one" },
      () => gate.promise.then(() => "ok")
    );
    const waiting = q.enqueue(
      { kind: "start", projectRoot: "/b", serviceName: "two" },
      async () => "two"
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(() =>
      q.enqueue({ kind: "compile", projectRoot: "/c", serviceName: "three" }, async () => "x")
    ).toThrow(TaskQueueFullError);
    expect(q.snapshot().recent.some((t) => t.status === "rejected")).toBe(true);
    gate.resolve();
    await running;
    await waiting;
  });

  it("cancels a waiting task and rejects its waiter", async () => {
    const q = new TaskQueue({ concurrency: 1, queueMaxSize: 8 });
    const gate = deferred<void>();
    const running = q.enqueue(
      { kind: "start", projectRoot: "/a", serviceName: "one" },
      () => gate.promise.then(() => "ok")
    );
    const waiting = q.enqueue(
      { kind: "compile", projectRoot: "/b", serviceName: "two" },
      async () => "two"
    );
    await new Promise((r) => setTimeout(r, 10));
    const id = q.snapshot().queued[0]?.id;
    expect(id).toBeTruthy();
    q.cancel(id!);
    await expect(waiting).rejects.toBeInstanceOf(TaskQueueCancelledError);
    gate.resolve();
    await running;
    expect(q.snapshot().queued).toHaveLength(0);
    expect(q.snapshot().recent.some((t) => t.status === "cancelled" && t.serviceName === "two")).toBe(
      true
    );
  });

  it("pause holds waiting tasks until resumed", async () => {
    const q = new TaskQueue({ concurrency: 2, queueMaxSize: 8 });
    q.setPaused(true);
    const p = q.enqueue(
      { kind: "compile", projectRoot: "/a", serviceName: "one" },
      async () => ({ ok: true, message: "done" })
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(q.snapshot().queued).toHaveLength(1);
    expect(q.snapshot().running).toHaveLength(0);
    q.setPaused(false);
    await expect(p).resolves.toEqual({ ok: true, message: "done" });
  });

  it("marks a completed start with ready=false as failed in recent history", async () => {
    const q = new TaskQueue({ concurrency: 1, queueMaxSize: 4 });
    await q.enqueue(
      { kind: "start", projectRoot: "/a", serviceName: "one" },
      async () => ({ ready: false, message: "timeout" })
    );
    expect(q.snapshot().recent[0]?.status).toBe("failed");
    expect(q.snapshot().recent[0]?.message).toBe("timeout");
  });
});

describe("Daemon task queue HTTP API", () => {
  async function startDaemon(stateDir: string): Promise<string> {
    const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: true });
    daemons.push(daemon);
    const st = await daemon.start();
    return "http://127.0.0.1:" + st.port;
  }

  it("exposes defaults, persists concurrency/size, and applies them after restart", async () => {
    const stateDir = await makeTempDir("asm-queue-settings-");
    const base = await startDaemon(stateDir);
    const initial = (await (await fetch(base + "/api/queue")).json()) as {
      config: { concurrency: number; queueMaxSize: number; paused: boolean };
      cpuCount: number;
      recommendedConcurrency: number;
    };
    expect(initial.config.concurrency).toBe(2);
    expect(initial.config.queueMaxSize).toBe(32);
    expect(initial.config.paused).toBe(false);
    expect(initial.cpuCount).toBeGreaterThan(0);
    expect(initial.recommendedConcurrency).toBeGreaterThanOrEqual(1);

    const saved = await fetch(base + "/api/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ queueConcurrency: 1, queueMaxSize: 5 }),
    });
    expect(saved.status).toBe(200);
    const settings = (await saved.json()) as { queueConcurrency: number; queueMaxSize: number };
    expect(settings.queueConcurrency).toBe(1);
    expect(settings.queueMaxSize).toBe(5);

    const live = (await (await fetch(base + "/api/queue")).json()) as {
      config: { concurrency: number; queueMaxSize: number };
    };
    expect(live.config).toMatchObject({ concurrency: 1, queueMaxSize: 5 });

    await daemons.pop()!.stop();
    const base2 = await startDaemon(stateDir);
    const reloaded = (await (await fetch(base2 + "/api/settings")).json()) as {
      queueConcurrency: number;
      queueMaxSize: number;
    };
    expect(reloaded.queueConcurrency).toBe(1);
    expect(reloaded.queueMaxSize).toBe(5);
  });

  it("queues a paused start, lists it, then cancels with HTTP 409", async () => {
    const stateDir = await makeTempDir("asm-queue-http-");
    const projectDir = path.join(stateDir, "demo");
    const svcPort = await getFreePort();
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(
      path.join(projectDir, ".spring-mcp.yaml"),
      `services:
  demo-api:
    modulePath: .
    port: ${svcPort}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]
    env:
      MOCK_PORT: "${svcPort}"
      MOCK_APP_NAME: "DemoApi"
`,
      "utf8"
    );

    const base = await startDaemon(stateDir);
    const imported = await fetch(base + "/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: projectDir }),
    });
    expect(imported.status).toBe(200);

    const paused = await fetch(base + "/api/queue/pause", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paused: true }),
    });
    expect(paused.status).toBe(200);

    const startPromise = fetch(base + "/services/start", {
      method: "POST",
      headers: { "content-type": "application/json", "x-asm-client": "ui" },
      body: JSON.stringify({ projectRoot: projectDir, serviceName: "demo-api", timeoutMs: 8000 }),
    });

    let queuedId = "";
    for (let i = 0; i < 30 && !queuedId; i++) {
      const snap = (await (await fetch(base + "/api/queue")).json()) as {
        queued: Array<{ id: string; kind: string; source: string; serviceName: string }>;
      };
      if (snap.queued.length > 0) {
        queuedId = snap.queued[0].id;
        expect(snap.queued[0].kind).toBe("start");
        expect(snap.queued[0].source).toBe("ui");
        expect(snap.queued[0].serviceName).toBe("demo-api");
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(queuedId).toBeTruthy();
    const retry = await fetch(base + "/services/start", {
      method: "POST",
      body: JSON.stringify({ service: "demo-api", timeoutMs: 8000 }),
    });
    expect(await retry.json()).toMatchObject({ opId: queuedId, deduplicated: true, state: "queued" });
    expect((await (await fetch(base + "/api/queue")).json()).queued).toHaveLength(1);

    const cancelRes = await fetch(base + "/api/queue/" + encodeURIComponent(queuedId) + "/cancel", {
      method: "POST",
    });
    expect(cancelRes.status).toBe(200);
    const startRes = await startPromise;
    expect(startRes.status).toBe(409);
    const body = (await startRes.json()) as { code?: string };
    expect(body.code).toBe("QUEUE_CANCELLED");
  });

  it("records a finished start in recent history", async () => {
    const stateDir = await makeTempDir("asm-queue-recent-");
    const projectDir = path.join(stateDir, "demo");
    const svcPort = await getFreePort();
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(
      path.join(projectDir, ".spring-mcp.yaml"),
      `services:
  demo-api:
    modulePath: .
    port: ${svcPort}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]
    env:
      MOCK_PORT: "${svcPort}"
      MOCK_APP_NAME: "DemoApi"
`,
      "utf8"
    );
    const base = await startDaemon(stateDir);
    await fetch(base + "/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: projectDir }),
    });
    const startRes = await fetch(base + "/services/start", {
      method: "POST",
      headers: { "content-type": "application/json", "x-asm-client": "mcp" },
      body: JSON.stringify({ projectRoot: projectDir, serviceName: "demo-api", timeoutMs: 10000 }),
    });
    expect(startRes.status).toBe(200);
    const snap = (await (await fetch(base + "/api/queue")).json()) as {
      recent: Array<{ kind: string; source: string; status: string; serviceName: string }>;
    };
    expect(snap.recent[0]).toMatchObject({
      kind: "start",
      source: "mcp",
      serviceName: "demo-api",
    });
    expect(["succeeded", "failed"]).toContain(snap.recent[0].status);
  });
});
