import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DaemonServer } from "../src/daemon/server.js";
import { expect, it, vi } from "vitest";
import { TaskQueue } from "../src/runtime/taskQueue.js";
import { targetIdentity } from "../src/runtime/targetIdentity.js";

it("目标标识区分项目并独立于显示名称", () => {
  const target = targetIdentity("a", "旧名称", "服务/甲");
  expect(targetIdentity("a", "新名称", "服务/甲").targetId).toBe(target.targetId);
  expect(targetIdentity("b", "旧名称", "服务/甲").targetId).not.toBe(target.targetId);
});

it("等待中的任务可取消，未注册进程树处理器的运行任务不可取消", async () => {
  const queue = new TaskQueue();
  queue.setPaused(true);
  let finish!: () => void;
  const result = queue.enqueue({ kind: "full_build", projectRoot: ".", serviceName: "demo" },
    () => new Promise<void>(resolve => { finish = resolve; }));
  const task = queue.snapshot().queued[0];
  expect(task).toMatchObject({ state: "queued", cancellable: true, opId: task.id });
  queue.setPaused(false);
  expect(queue.snapshot().running[0]).toMatchObject({ state: "running", cancellable: false });
  expect(queue.cancel(task.id)).toBeUndefined();
  finish();
  await result;
  expect(queue.snapshot().recent[0]).toMatchObject({ state: "finished", outcome: "completed", cancellable: false });
});

it("重复取消只触发一次中止并只记录一次终态", async () => {
  const queue = new TaskQueue();
  let aborted = 0;
  let finish!: () => void;
  const result = queue.enqueue({ kind: "install", projectRoot: ".", serviceName: "demo" }, (signal, enable) => {
    signal.addEventListener("abort", () => aborted++);
    enable(true);
    return new Promise<void>(resolve => { finish = resolve; });
  });
  const id = queue.snapshot().running[0].id;
  expect(queue.cancel(id)?.state).toBe("cancelling");
  expect(queue.cancel(id)).toBeUndefined();
  finish();
  await expect(result).rejects.toThrow();
  expect(aborted).toBe(1);
  expect(queue.snapshot().recent).toHaveLength(1);
  expect(queue.snapshot().recent[0]).toMatchObject({ state: "finished", outcome: "cancelled" });
});

it("断开客户端保留后台任务，失败后仅显式幂等键复用旧回执", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "asm-retry-"));
  const daemon = new DaemonServer({ port: 0, stateDir: root, writeStateFile: false });
  const target = targetIdentity(root, "项目", "服务");
  vi.spyOn(daemon.manager, "resolveServiceRef").mockResolvedValue({ projectRoot: root, ...target });
  let reject!: (error: Error) => void;
  const starts = vi.spyOn(daemon.manager, "startService").mockImplementation(() =>
    new Promise((_, fail) => { reject = fail; }));
  try {
    const { port } = await daemon.start();
    const base = `http://127.0.0.1:${port}`;
    const start = (key?: string, signal?: AbortSignal) => fetch(base + "/services/start", {
      method: "POST", signal, body: JSON.stringify({ serviceName: "服务", idempotencyKey: key }),
    }).then(r => r.json());
    const client = new AbortController();
    const first = start(undefined, client.signal).catch(() => null);
    await vi.waitFor(() => expect(starts).toHaveBeenCalledTimes(1));
    client.abort();
    await first;
    const duplicate = await start();
    expect(duplicate).toMatchObject({ deduplicated: true, state: "running" });
    reject(new Error("启动失败"));
    await vi.waitFor(async () => {
      const op = await (await fetch(base + "/api/operations/" + duplicate.opId)).json();
      expect(op.outcome).toBe("failed");
    });
    const retry = start();
    await vi.waitFor(() => expect(starts).toHaveBeenCalledTimes(2));
    reject(new Error("启动失败"));
    expect((await retry).opId).not.toBe(duplicate.opId);
    const keyed = start("固定键");
    await vi.waitFor(() => expect(starts).toHaveBeenCalledTimes(3));
    reject(new Error("启动失败"));
    const receipt = await keyed;
    expect(await start("固定键")).toMatchObject({ opId: receipt.opId, deduplicated: true });
    expect(starts).toHaveBeenCalledTimes(3);
    daemon.taskQueue.setPaused(true);
    let lastId = "";
    for (let i = 0; i < 2; i++) {
      const pending = start();
      await vi.waitFor(() => expect(daemon.taskQueue.snapshot().queued.length).toBe(1));
      const task = daemon.taskQueue.snapshot().queued[0];
      expect(task.opId).not.toBe(lastId);
      lastId = task.id;
      daemon.taskQueue.cancel(task.id);
      expect(await pending).toMatchObject({ code: "QUEUE_CANCELLED" });
    }
  } finally {
    await daemon.stop();
    await rm(root, { recursive: true, force: true });
  }
});

it("同树项目构建等待服务写入，另一工作树能立即运行", async () => {
  const queue = new TaskQueue({ concurrency: 2 });
  let finish!: () => void;
  const first = queue.enqueue({kind:"install",projectRoot:"a",serviceName:"api"}, () => new Promise<void>(resolve => { finish = resolve; }));
  const second = queue.enqueue({kind:"full_build",projectRoot:"a",serviceName:"@project"}, async () => "a");
  const other = queue.enqueue({kind:"full_build",projectRoot:"b",serviceName:"api"}, async () => "b");
  expect(await other).toBe("b");
  expect(queue.snapshot().queued[0]?.waitingReason).toContain("同一工作树");
  finish();
  await first;
  expect(await second).toBe("a");
});
