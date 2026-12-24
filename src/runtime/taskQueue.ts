import { targetIdentity } from "./targetIdentity.js";
import { buildExecution } from "./projectBuilder.js";
import os from "node:os";
import path from "node:path";
import type { QueueTask, QueueTaskSpec, TaskQueueConfig, TaskQueueSnapshot } from "../types.js";

export const DEFAULT_QUEUE_CONCURRENCY = 2;
export const DEFAULT_QUEUE_MAX_SIZE = 32;
export const MIN_QUEUE_CONCURRENCY = 1;
export const MAX_QUEUE_CONCURRENCY = 16;
export const MIN_QUEUE_MAX_SIZE = 1;
export const MAX_QUEUE_MAX_SIZE = 200;
export const QUEUE_RECENT_LIMIT = 80;

export function detectCpuCount(): number {
  try {
    if (typeof os.availableParallelism === "function") {
      return Math.max(1, os.availableParallelism());
    }
  } catch {
    // ignore
  }
  const listed = os.cpus()?.length ?? 0;
  return Math.max(1, listed || 4);
}

/** Conservative default: Maven/Gradle already parallelizes internally. */
export function recommendQueueConcurrency(cpuCount = detectCpuCount()): number {
  if (cpuCount <= 4) return 1;
  if (cpuCount <= 8) return 2;
  if (cpuCount <= 16) return 3;
  return 4;
}

export function clampQueueConcurrency(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_QUEUE_CONCURRENCY;
  return Math.max(MIN_QUEUE_CONCURRENCY, Math.min(MAX_QUEUE_CONCURRENCY, Math.round(value)));
}

export function clampQueueMaxSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_QUEUE_MAX_SIZE;
  return Math.max(MIN_QUEUE_MAX_SIZE, Math.min(MAX_QUEUE_MAX_SIZE, Math.round(value)));
}

export class TaskQueueFullError extends Error {
  readonly code = "QUEUE_FULL" as const;
  constructor(public readonly snapshot: TaskQueueSnapshot) {
    super(
      `任务队列已满（等待 ${snapshot.queued.length}/${snapshot.config.queueMaxSize}），请稍后再试、取消排队任务或增大队列容量`
    );
    this.name = "TaskQueueFullError";
  }
}

export class TaskQueueCancelledError extends Error {
  readonly code = "QUEUE_CANCELLED" as const;
  constructor(public readonly taskId: string) {
    super(`排队任务 ${taskId} 已取消`);
    this.name = "TaskQueueCancelledError";
  }
}

interface PendingItem {
  task: QueueTask;
  run: (signal: AbortSignal, setCancellable: (enabled: boolean) => void) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

export interface TaskQueueOptions {
  concurrency?: number;
  queueMaxSize?: number;
  recentLimit?: number;
  onChange?: (snapshot: TaskQueueSnapshot) => void;
}

function nowIso(): string {
  return new Date().toISOString();
}

function serviceKey(task: Pick<QueueTask, "projectRoot" | "serviceName">): string {
  return `${path.resolve(task.projectRoot)}::${task.serviceName}`;
}

export function inferOutcome(result: unknown): { failed: boolean; message?: string } {
  if (!result || typeof result !== "object") return { failed: false };
  const r = result as Record<string, unknown>;
  const message = typeof r.message === "string" ? r.message : undefined;
  if (r.ok === false) return { failed: true, message };
  if (r.ready === false && !r.monitoring && !r.cancelled) return { failed: true, message };
  if (r.stopped === false && r.previousStatus !== undefined) return { failed: true, message };
  return { failed: false, message };
}

export class TaskQueue {
  private concurrency: number;
  private queueMaxSize: number;
  private paused = false;
  private readonly recentLimit: number;
  private readonly pending: PendingItem[] = [];
  private readonly running = new Map<string, QueueTask>();
  private readonly cancellable = new Map<string, AbortController>();
  private readonly runningByService = new Set<string>();
  private readonly recent: QueueTask[] = [];
  private seq = 0;
  private readonly onChange?: (snapshot: TaskQueueSnapshot) => void;

  constructor(options: TaskQueueOptions = {}) {
    this.concurrency = clampQueueConcurrency(options.concurrency);
    this.queueMaxSize = clampQueueMaxSize(options.queueMaxSize);
    this.recentLimit = options.recentLimit ?? QUEUE_RECENT_LIMIT;
    this.onChange = options.onChange;
  }

  public configure(patch: { concurrency?: number; queueMaxSize?: number }): TaskQueueConfig {
    if (patch.concurrency !== undefined) {
      this.concurrency = clampQueueConcurrency(patch.concurrency);
    }
    if (patch.queueMaxSize !== undefined) {
      this.queueMaxSize = clampQueueMaxSize(patch.queueMaxSize);
    }
    this.pump();
    this.emitChange();
    return this.getConfig();
  }

  public getConfig(): TaskQueueConfig {
    return {
      concurrency: this.concurrency,
      queueMaxSize: this.queueMaxSize,
      paused: this.paused,
    };
  }

  public setPaused(paused: boolean): void {
    this.paused = paused === true;
    if (!this.paused) this.pump();
    this.emitChange();
  }

  private conflict(task: QueueTask) {
    return this.runningByService.has(serviceKey(task)) || Array.from(this.running.values()).some(active =>
      active.projectRoot === task.projectRoot && (active.serviceName === "@project" || task.serviceName === "@project" ||
        (["install", "full_build", "incremental_build", "compile", "hot_reload"].includes(task.kind) && ["install", "full_build", "incremental_build", "compile", "hot_reload"].includes(active.kind))));
  }

  public snapshot(): TaskQueueSnapshot {
    return {
      config: this.getConfig(),
      running: Array.from(this.running.values()).map((t) => ({ ...t })),
      queued: this.pending.map((p, i) => ({ ...p.task, position: i + 1, waitingReason: this.paused ? "队列暂停" : this.conflict(p.task) ? "等待同一工作树的写操作" : "等待全局并发配额" })),
      recent: this.recent.map((t) => ({ ...t })),
      counts: {
        running: this.running.size,
        queued: this.pending.length,
        recent: this.recent.length,
      },
    };
  }

  public enqueue<T>(spec: QueueTaskSpec, run: (signal: AbortSignal, setCancellable: (enabled: boolean) => void) => Promise<T>): Promise<T> {
    const id = spec.opId ?? this.nextId();
    const task: QueueTask = {
      id, opId: id, state: "queued", cancellable: true,
      ...targetIdentity(spec.projectRoot, spec.projectName ?? path.basename(spec.projectRoot), spec.serviceName, spec.serviceId),
      kind: spec.kind, retryOf: spec.retryOf,
      projectRoot: spec.projectRoot,
      source: spec.source ?? "api",
      status: "queued",
      enqueuedAt: nowIso(),
    };

    if (this.pending.length >= this.queueMaxSize) {
      task.status = "rejected";
      task.finishedAt = nowIso();
      task.error = `队列已满（容量 ${this.queueMaxSize}）`;
      this.pushRecent(task);
      this.emitChange();
      throw new TaskQueueFullError(this.snapshot());
    }

    return new Promise<T>((resolve, reject) => {
      this.pending.push({
        task,
        run,
        resolve: (value) => resolve(value as T),
        reject,
      });
      this.emitChange();
      this.pump();
    });
  }

  public cancel(taskId: string): QueueTask | undefined {
    const idx = this.pending.findIndex((p) => p.task.id === taskId);
    if (idx < 0) {
      const controller = this.cancellable.get(taskId);
      if (!controller || controller.signal.aborted) return undefined;
      const task = this.running.get(taskId)!;
      task.state = "cancelling";
      task.cancellable = false;
      controller.abort(new TaskQueueCancelledError(taskId));
      this.emitChange();
      return { ...task };
    }
    const item = this.pending.splice(idx, 1)[0]!;
    item.task.status = "cancelled";
    item.task.finishedAt = nowIso();
    item.task.message = "已从队列取消";
    this.pushRecent(item.task);
    item.reject(new TaskQueueCancelledError(item.task.id));
    this.emitChange();
    return { ...item.task };
  }

  public cancelAllQueued(): QueueTask[] {
    const cancelled: QueueTask[] = [];
    while (this.pending.length > 0) {
      const item = this.pending.shift()!;
      item.task.status = "cancelled";
      item.task.finishedAt = nowIso();
      item.task.message = "已从队列取消";
      this.pushRecent(item.task);
      item.reject(new TaskQueueCancelledError(item.task.id));
      cancelled.push({ ...item.task });
    }
    if (cancelled.length > 0) this.emitChange();
    return cancelled;
  }

  public clearRecent(): void {
    if (this.recent.length === 0) return;
    this.recent.length = 0;
    this.emitChange();
  }

  public dispose(): void {
    this.cancelAllQueued();
  }

  private nextId(): string {
    this.seq += 1;
    return `tq_${Date.now().toString(36)}_${this.seq.toString(36)}`;
  }

  private pump(): void {
    if (this.paused) return;
    while (this.running.size < this.concurrency) {
      const idx = this.pending.findIndex(({ task }) => !this.conflict(task));
      if (idx < 0) break;
      const item = this.pending.splice(idx, 1)[0]!;
      void this.execute(item);
    }
  }

  private async execute(item: PendingItem): Promise<void> {
    const key = serviceKey(item.task);
    const task = item.task;
    task.status = "running";
    task.startedAt = nowIso();
    this.running.set(task.id, task);
    const controller = new AbortController();
    task.state = "running";
    task.cancellable = false;
    task.cancelReason = "任务未注册进程树取消处理器";
    const setCancellable = (enabled: boolean) => {
      if (task.state !== "running") return;
      task.cancellable = enabled;
      if (enabled) {
        delete task.cancelReason;
        this.cancellable.set(task.id, controller);
      } else {
        task.cancelReason = "任务未注册进程树取消处理器";
        this.cancellable.delete(task.id);
      }
      this.emitChange();
    };
    this.runningByService.add(key);
    this.emitChange();
    try {
      const result = await buildExecution.run({
        kind: task.kind, signal: controller.signal, setCancellable,
        progress: value => { task.progress = value; this.emitChange(); },
      }, item.run, controller.signal, setCancellable);
      controller.signal.throwIfAborted();
      const outcome = inferOutcome(result);
      task.status = outcome.failed ? "failed" : "succeeded";
      if (outcome.message) task.message = outcome.message;
      task.finishedAt = nowIso();
      task.durationMs = Date.parse(task.finishedAt) - Date.parse(task.startedAt);
      item.resolve(result);
    } catch (err) {
      task.status = controller.signal.aborted ? "cancelled" : "failed";
      task.error = err instanceof Error ? err.message : String(err);
      task.finishedAt = nowIso();
      task.durationMs = Date.parse(task.finishedAt) - Date.parse(task.startedAt!);
      item.reject(err);
    } finally {
      delete task.progress;
      this.running.delete(task.id);
      this.cancellable.delete(task.id);
      this.runningByService.delete(key);
      this.pushRecent(task);
      this.emitChange();
      this.pump();
    }
  }

  private pushRecent(task: QueueTask): void {
    task.state = "finished";
    task.cancellable = false;
    delete task.cancelReason;
    task.outcome = task.status === "succeeded" ? "completed" : task.status === "cancelled" ? "cancelled" : "failed";
    this.recent.unshift({ ...task });
    if (this.recent.length > this.recentLimit) {
      this.recent.length = this.recentLimit;
    }
  }

  private emitChange(): void {
    try {
      this.onChange?.(this.snapshot());
    } catch {
      // listener errors must not break the queue
    }
  }
}
