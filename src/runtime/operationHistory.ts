import { AsyncLocalStorage } from "node:async_hooks";
import type { QueueTaskKind, ResolvedTarget } from "../types.js";
import { redactSecrets } from "./redactSecrets.js";

type Target = Pick<ResolvedTarget, "projectId" | "serviceId" | "targetId">;
type Stage = "install" | "build" | "start" | "runtime" | "unknown";
export interface OperationFailureSummary extends Target {
  opId: string;
  stage: Stage;
  exitCode: number | null;
  firstFatalError: string | null;
  suggestion: string | null;
  timestamp: string;
}

interface Operation {
  target: Target;
  opId: string;
  action: QueueTaskKind | "runtime";
  state: "queued" | "running" | "finished";
  outcome: "failed" | "cancelled" | "completed" | null;
  lines: string[];
  count: number;
  firstFatalError: string | null;
  failure: OperationFailureSummary | null;
}

export class OperationHistory {
  readonly context = new AsyncLocalStorage<string>();
  private readonly records = new Map<string, Operation>();

  begin(opId: string, target: Target, action: QueueTaskKind | "runtime") {
    if (this.records.size >= 100) {
      const oldest = [...this.records.values()].find(item => item.state !== "running");
      if (oldest) this.records.delete(oldest.opId);
    }
    const record: Operation = { opId, target, action, state: "queued", outcome: null,
      lines: [], count: 0, firstFatalError: null, failure: null };
    this.records.set(opId, record);
    return record;
  }

  append(message: string) {
    const op = this.records.get(this.context.getStore() ?? "");
    if (!op || op.state !== "running") return;
    const line = redactSecrets(message).slice(0, 2048);
    if (!op.firstFatalError && !/antx-autoconfig|log4j:warn/i.test(line) && !line.startsWith("[asm-mcp] Starting ") && /\b(?:fatal|error|exception|APPLICATION FAILED TO START|Application run failed|Process exited prematurely|EADDRINUSE|EACCES|ENOENT)\b/i.test(line)) op.firstFatalError = line;
    if (op.lines.length >= 300) op.lines.shift();
    op.lines.push(line);
    op.count++;
  }

  pendingStart(targetId: string) {
    return [...this.records.values()].reverse().find(op => op.target.targetId === targetId &&
      op.state === "running" && (op.action === "start" || op.action === "restart"));
  }

  finishStart(id: string | undefined, ok: boolean, message: string, cancelled: boolean, exitCode: number | null) {
    const op = id && this.records.get(id);
    if (op && (op.action === "start" || op.action === "restart")) {
      this.finish(op, !ok, { message, exitCode, code: cancelled ? "QUEUE_CANCELLED" : undefined });
    }
  }

  finish(op: Operation, failed: boolean, error?: unknown) {
    if (op.state === "finished") return;
    op.state = "finished";
    if (error && typeof error === "object" && (("code" in error && error.code === "QUEUE_CANCELLED") || ("cancelled" in error && error.cancelled))) {
      op.outcome = "cancelled";
      return;
    }
    op.outcome = failed ? "failed" : "completed";
    if (!failed) return;
    const stage = error && typeof error === "object" && "failureStage" in error && error.failureStage === "build" ? "build" : op.action === "install" ? "install" : ["full_build", "incremental_build", "compile"].includes(op.action) ? "build"
      : op.action === "runtime" ? "runtime" : ["start", "restart"].includes(op.action) ? "start" : "unknown";
    const message = error && typeof error === "object" && "message" in error && typeof error.message === "string"
      ? redactSecrets(error.message).trim() : "";
    if (!op.firstFatalError && message) op.firstFatalError = message.replace(/\s+/g, " ").slice(0, 300);
    const detail = [op.firstFatalError, message].join(" ");
    const suggestion = /EADDRINUSE|address already in use/i.test(detail) ? "检查端口占用进程"
      : /EACCES|permission denied/i.test(detail) ? "检查当前用户的访问权限" : null;
    const exitCode = error && typeof error === "object" && "exitCode" in error && typeof error.exitCode === "number" ? error.exitCode : null;
    op.failure = { ...op.target, opId: op.opId, stage, firstFatalError: op.firstFatalError, exitCode, suggestion, timestamp: new Date().toISOString() };
  }

  snapshot(targetId: string) {
    const recent = [...this.records.values()].reverse().filter(r => r.target.targetId === targetId);
    const op = recent[0];
    const build = recent.find(record => ["install", "full_build", "incremental_build", "compile"].includes(record.action));
    return { lastBuild: build ? { opId: build.opId, state: build.state, outcome: build.outcome } : null, lastOperation: op ? { opId: op.opId, action: op.action, state: op.state, outcome: op.outcome } : null,
      lastFailure: this.pendingStart(targetId) ? null : recent.find(r => r.state === "finished" && r.outcome !== "cancelled")?.failure ?? null };
  }

  page(opId: string, cursor = 0, limit = 80, targetId?: string) {
    const op = this.records.get(opId);
    if (!op || (targetId && targetId !== op.target.targetId)) return undefined;
    const oldest = op.count - op.lines.length;
    const offset = Math.max(oldest, Math.min(op.count, cursor));
    const lines: string[] = [];
    let bytes = 0;
    for (const line of op.lines.slice(offset - oldest, offset - oldest + Math.min(200, limit))) {
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > 32768) break;
      lines.push(line);
    }
    const nextCursor = offset + lines.length;
    return { opId, action: op.action, state: op.state, outcome: op.outcome, ...op.target, lines, cursor, nextCursor, hasMore: nextCursor < op.count,
      truncated: cursor < oldest || nextCursor < op.count, failureSummary: op.failure, stage: op.failure?.stage, suggestion: op.failure?.suggestion };
  }
}
