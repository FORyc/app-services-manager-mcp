import type { AgentActivityEvent, AgentActivityInput, AgentActivityStatus } from "../types.js";
import { redactSecretsInText, sanitizeForLog } from "./systemLogger.js";

export { redactSecretsInText };

export const AGENT_ACTIVITY_CAPACITY = 50;
const STALE_RUNNING_MS = 5 * 60 * 1000;

function clip(value: unknown, max: number): string {
  const s = value == null ? "" : String(value);
  return s.length > max ? s.slice(0, max) + "…" : s;
}

function newId(): string {
  return "act-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
}

function normalizeStatus(input: AgentActivityInput): AgentActivityStatus {
  const s = String(input.status ?? "").toLowerCase();
  if (s === "running" || s === "start" || s === "started" || s === "in_progress") return "running";
  if (s === "error" || s === "failed" || s === "fail") return "error";
  if (s === "ok" || s === "success" || s === "done") return "ok";
  if (input.ok === false || (typeof input.error === "string" && input.error.trim())) return "error";
  if (input.ok === true) return "ok";
  return "ok";
}

export class AgentActivityBuffer {
  private readonly items: AgentActivityEvent[] = [];
  private readonly listeners = new Set<(event: AgentActivityEvent) => void>();

  constructor(private readonly capacity = AGENT_ACTIVITY_CAPACITY) {}

  public onChange(fn: (event: AgentActivityEvent) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private settleStaleRunning(): void {
    const now = Date.now();
    for (const item of this.items) {
      if (item.status !== "running") continue;
      const started = Date.parse(item.timestamp);
      if (!Number.isFinite(started) || now - started < STALE_RUNNING_MS) continue;
      item.status = "error";
      item.finishedAt = new Date().toISOString();
      item.durationMs = Math.max(0, now - started);
      item.error = item.error || "stale running activity timed out after 5 minutes";
    }
  }

  public upsert(input: AgentActivityInput): AgentActivityEvent {
    const id = (input.id && String(input.id).trim()) || newId();
    const existing = this.items.find((e) => e.id === id);
    const status = normalizeStatus(input);
    if (existing && (existing.status === "ok" || existing.status === "error") && status === "running") {
      return { ...existing };
    }
    const event: AgentActivityEvent = {
      id,
      timestamp:
        input.timestamp && !Number.isNaN(Date.parse(input.timestamp))
          ? input.timestamp
          : (existing?.timestamp ?? new Date().toISOString()),
      tool: clip(input.tool || existing?.tool || "unknown", 120),
      client: clip(input.client || existing?.client || "mcp-client", 160),
      args: sanitizeForLog(input.args !== undefined ? input.args : (existing?.args ?? {})),
      status,
    };
    if (status !== "running") {
      event.finishedAt = input.finishedAt ?? new Date().toISOString();
    } else if (existing?.finishedAt) {
      event.finishedAt = existing.finishedAt;
    }
    const dur = input.durationMs ?? existing?.durationMs;
    if (typeof dur === "number" && Number.isFinite(dur)) {
      event.durationMs = Math.max(0, Math.round(dur));
    }
    const summary = input.resultSummary ?? existing?.resultSummary;
    if (summary) event.resultSummary = redactSecretsInText(clip(summary, 400));
    const error = input.error ?? existing?.error;
    if (error) event.error = redactSecretsInText(clip(error, 800));

    const idx = this.items.findIndex((e) => e.id === id);
    if (idx >= 0) this.items[idx] = event;
    else this.items.push(event);
    while (this.items.length > this.capacity) this.items.shift();

    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        // ignore listener errors
      }
    }
    return event;
  }

  public list(limit = AGENT_ACTIVITY_CAPACITY): AgentActivityEvent[] {
    this.settleStaleRunning();
    const n = Math.max(1, Math.min(this.capacity, Math.floor(Number(limit)) || this.capacity));
    return this.items.slice(-n).map((e) => ({ ...e }));
  }

  public hasRunning(): boolean {
    this.settleStaleRunning();
    return this.items.some((e) => e.status === "running");
  }

  public latest(): AgentActivityEvent | undefined {
    this.settleStaleRunning();
    return this.items.length ? { ...this.items[this.items.length - 1] } : undefined;
  }
}
