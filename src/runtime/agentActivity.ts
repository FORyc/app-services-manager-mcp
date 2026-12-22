import type { AgentActivityEvent, AgentActivityInput, AgentActivityStatus } from "../types.js";
import { sanitizeForLog } from "./systemLogger.js";

export const AGENT_ACTIVITY_CAPACITY = 50;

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

const TEXT_SECRET_KEY = "(pass(?:word)?|secret|token|api[-_]?key|authorization|credential)";

function extractJsonValue(text: string, start: number): { json: string; end: number } | null {
  const open = text[start];
  if (open !== "{" && open !== "[") return null;
  const stack: string[] = [];
  let inStr = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") {
      stack.pop();
      if (stack.length === 0) return { json: text.slice(start, i + 1), end: i + 1 };
    }
  }
  return null;
}

function redactEmbeddedJson(text: string): string {
  let i = 0;
  let out = "";
  while (i < text.length) {
    if (text[i] === "{" || text[i] === "[") {
      const extracted = extractJsonValue(text, i);
      if (extracted) {
        try {
          const parsed = JSON.parse(extracted.json) as unknown;
          out += JSON.stringify(sanitizeForLog(parsed));
          i = extracted.end;
          continue;
        } catch {
          // not valid JSON; copy the opening char and keep scanning
        }
      }
    }
    out += text[i];
    i += 1;
  }
  return out;
}

/** Strip leftover secret-looking assignments from free-form summaries. */
export function redactSecretsInText(text: string): string {
  if (!text) return text;
  let out = text.replace(/Bearer\s+[A-Za-z0-9._\-+=/]+/gi, "Bearer ***");
  const trimmed = out.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.stringify(sanitizeForLog(JSON.parse(trimmed)));
    } catch {
      // fall through to embedded / key-value redaction
    }
  }
  out = redactEmbeddedJson(out);
  const keyRe = new RegExp(`"${TEXT_SECRET_KEY}"\\s*:\\s*("(?:\\\\.|[^"\\\\])*"|[^,}\\s]+)`, "gi");
  out = out.replace(keyRe, `"$1":"***"`);
  const assignRe = new RegExp(
    `${TEXT_SECRET_KEY}\\s*[:=]\\s*("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s,;]+)`,
    "gi"
  );
  out = out.replace(assignRe, `$1: "***"`);
  return out;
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
    const n = Math.max(1, Math.min(this.capacity, Math.floor(Number(limit)) || this.capacity));
    return this.items.slice(-n).map((e) => ({ ...e }));
  }

  public hasRunning(): boolean {
    return this.items.some((e) => e.status === "running");
  }

  public latest(): AgentActivityEvent | undefined {
    return this.items.length ? { ...this.items[this.items.length - 1] } : undefined;
  }
}
