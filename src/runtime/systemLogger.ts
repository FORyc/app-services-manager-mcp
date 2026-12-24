import { redactSecrets } from "./redactSecrets.js";
import { resolveStateDir } from "./appPaths.js";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type SystemLogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";
export type SystemLogSource = "daemon" | "mcp" | "ui" | "tauri" | "discovery" | "runtime";
export type SystemLogKind = "system" | "agent";

export interface SystemLogEntry {
  id: string;
  timestamp: string;
  level: SystemLogLevel;
  source: SystemLogSource;
  event: string;
  message: string;
  stack?: string;
  meta?: Record<string, unknown>;
}

export interface SystemLogInput {
  level?: SystemLogLevel | string;
  source?: SystemLogSource | string;
  event?: string;
  message?: string;
  stack?: string;
  meta?: Record<string, unknown>;
}

export interface AgentCallEntry {
  opId?: string;
  targetId?: string;
  id: string;
  timestamp: string;
  tool: string;
  client: string;
  args: unknown;
  durationMs: number;
  ok: boolean;
  resultSummary: string;
  error?: string;
  stack?: string;
}

export interface AgentCallInput {
  opId?: string;
  targetId?: string;
  timestamp?: string;
  tool?: string;
  client?: string;
  args?: unknown;
  durationMs?: number;
  ok?: boolean;
  resultSummary?: string;
  error?: string;
  stack?: string;
}

export interface SystemLogDiskStats {
  dir: string;
  bytes: number;
  files: number;
  currentFile: string;
}

export const SYSTEM_LOG_LEVELS: SystemLogLevel[] = ["DEBUG", "INFO", "WARN", "ERROR"];
export const SYSTEM_LOG_SOURCES: SystemLogSource[] = ["daemon", "mcp", "ui", "tauri", "discovery", "runtime"];

const SENSITIVE_KEY = /(pass(word)?|secret|token|api[-_]?key|authorization|credentials?)/i;
const TEXT_SECRET_KEY = "(pass(?:word)?|secret|token|api[-_]?key|authorization|credentials?)";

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

function regexRedactSecrets(text: string): string {
  let out = text.replace(/Bearer\s+[A-Za-z0-9._\-+=/]+/gi, "Bearer ***");
  const keyRe = new RegExp(`"${TEXT_SECRET_KEY}"\\s*:\\s*("(?:\\\\.|[^"\\\\])*"|[^,}\\s]+)`, "gi");
  out = out.replace(keyRe, `"$1":"***"`);
  const singleKeyRe = new RegExp(
    `'${TEXT_SECRET_KEY}'\\s*:\\s*('(?:\\\\.|[^'\\\\])*'|"(?:\\\\.|[^"\\\\])*"|[^,}\\s]+)`,
    "gi"
  );
  out = out.replace(singleKeyRe, `'$1': '***'`);
  const assignRe = new RegExp(
    `${TEXT_SECRET_KEY}\\s*[:=]\\s*("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s,;]+)`,
    "gi"
  );
  out = out.replace(assignRe, `$1: "***"`);
  return out;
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
          out += JSON.stringify(sanitizeForLog(parsed, 1));
          i = extracted.end;
          continue;
        } catch {
          // not valid JSON
        }
      }
    }
    out += text[i];
    i += 1;
  }
  return out;
}

/** Strip leftover secret-looking assignments from free-form summaries (incl. single-quoted dicts). */
export function redactSecretsInText(text: string): string {
  if (!text) return text;
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.stringify(sanitizeForLog(JSON.parse(trimmed), 1));
    } catch {
      // fall through
    }
  }
  return regexRedactSecrets(redactEmbeddedJson(text));
}

/** Read the last `maxLines` non-empty lines of a file from the tail without loading the whole file. */
export function readLastLinesFromTail(filePath: string, maxLines: number): string[] {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const size = fs.fstatSync(fd).size;
    if (size <= 0 || maxLines <= 0) return [];
    const chunkSize = 64 * 1024;
    let pos = size;
    const pieces: Buffer[] = [];
    let newlineCount = 0;
    while (pos > 0) {
      const len = Math.min(chunkSize, pos);
      pos -= len;
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, pos);
      pieces.unshift(buf);
      for (const byte of buf) {
        if (byte === 0x0a) newlineCount += 1;
      }
      if (newlineCount >= maxLines + 1) break;
    }
    const text = Buffer.concat(pieces).toString("utf8");
    const lines: string[] = [];
    for (const raw of text.split("\n")) {
      const t = raw.trim();
      if (t) lines.push(t);
    }
    return lines.slice(-maxLines);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Windows: never leak the handle
      }
    }
  }
}

export function getSystemLogStateDir(): string {
  return resolveStateDir();
}

let idCounter = 0;
function newId(prefix: string): string {
  idCounter = (idCounter + 1) % 1_000_000;
  return prefix + "-" + Date.now().toString(36) + "-" + idCounter.toString(36) + "-" + Math.random().toString(36).slice(2, 6);
}

function clip(value: unknown, max: number): string {
  const s = value == null ? "" : String(value);
  return s.length > max ? s.slice(0, max) + "…(truncated " + (s.length - max) + " chars)" : s;
}

function normalizeLevel(level: unknown): SystemLogLevel {
  const up = String(level ?? "INFO").toUpperCase();
  return (SYSTEM_LOG_LEVELS as string[]).includes(up) ? (up as SystemLogLevel) : "INFO";
}

function normalizeSource(source: unknown): SystemLogSource {
  const low = String(source ?? "daemon").toLowerCase();
  return (SYSTEM_LOG_SOURCES as string[]).includes(low) ? (low as SystemLogSource) : "daemon";
}

/** Sanitize + truncate arbitrary args so huge or sensitive payloads never bloat the audit log. */
export function sanitizeForLog(value: unknown, depth = 0): unknown {
  if (value == null) return value;
  if (typeof value === "string") {
    const redacted = redactSecretsInText(value);
    return clip(redacted, 400);
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return String(value);
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  if (depth >= 4) return "[…]";
  if (Array.isArray(value)) {
    const arr = value.slice(0, 20).map((v) => sanitizeForLog(v, depth + 1));
    if (value.length > 20) arr.push("…(" + (value.length - 20) + " more)");
    return arr;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let n = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (n++ >= 30) {
        out["…"] = "truncated";
        break;
      }
      if (SENSITIVE_KEY.test(k) || /^(env|environment|environmentvariables)$/i.test(k)) {
        if (v && typeof v === "object" && !Array.isArray(v)) {
          const redacted: Record<string, string> = {};
          for (const ek of Object.keys(v as Record<string, unknown>)) redacted[ek] = "***";
          out[k] = redacted;
        } else {
          out[k] = "***";
        }
        continue;
      }
      out[k] = sanitizeForLog(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^()|[\]\\]/g, "\\$&");
}

/** Generic rotating JSONL file with an in-memory ring buffer hydrated from disk. */
export class RotatingJsonlFile<T extends { id: string }> {
  public readonly dir: string;
  public readonly baseName: string;
  private readonly persist: boolean;
  private readonly maxFileBytes: number;
  private readonly maxRotatedFiles: number;
  private readonly ringSize: number;
  private ring: T[] = [];
  private hydrated = false;

  constructor(options: {
    dir: string;
    baseName: string;
    persist?: boolean;
    maxFileBytes?: number;
    maxRotatedFiles?: number;
    ringSize?: number;
  }) {
    this.dir = options.dir;
    this.baseName = options.baseName;
    this.persist = options.persist ?? true;
    this.maxFileBytes = Math.max(512, options.maxFileBytes ?? 5 * 1024 * 1024);
    this.maxRotatedFiles = Math.max(1, options.maxRotatedFiles ?? 3);
    this.ringSize = Math.max(10, options.ringSize ?? 1000);
  }

  public get currentPath(): string {
    return path.join(this.dir, this.baseName + ".jsonl");
  }

  private rotatedPath(i: number): string {
    return path.join(this.dir, this.baseName + "." + i + ".jsonl");
  }

  private isOwnFile(name: string): boolean {
    if (name === this.baseName + ".jsonl") return true;
    return new RegExp("^" + escapeRegex(this.baseName) + "\\.\\d+\\.jsonl$").test(name);
  }

  /** Load the most recent entries from rotated + current files into the ring buffer. */
  public hydrate(): void {
    this.hydrated = true;
    if (!this.persist) return;
    const newestFirstFiles = [this.currentPath];
    for (let i = 1; i <= this.maxRotatedFiles; i++) newestFirstFiles.push(this.rotatedPath(i));
    const collected: T[] = [];
    for (const f of newestFirstFiles) {
      const remaining = this.ringSize - collected.length;
      if (remaining <= 0) break;
      const lines = readLastLinesFromTail(f, remaining);
      const parsed: T[] = [];
      for (const line of lines) {
        try {
          const obj = JSON.parse(line) as T;
          if (obj && typeof obj === "object") parsed.push(obj);
        } catch {
          // skip corrupt line
        }
      }
      collected.unshift(...parsed);
    }
    this.ring = collected.slice(-this.ringSize);
  }

  public get entries(): T[] {
    if (!this.hydrated) this.hydrate();
    return this.ring;
  }

  private rotateIfNeededSync(incomingBytes: number): void {
    let size = 0;
    try {
      size = fs.statSync(this.currentPath).size;
    } catch {
      return;
    }
    if (size + incomingBytes <= this.maxFileBytes) return;
    try {
      fs.unlinkSync(this.rotatedPath(this.maxRotatedFiles));
    } catch {
      // ignore
    }
    for (let i = this.maxRotatedFiles - 1; i >= 1; i--) {
      try {
        if (fs.existsSync(this.rotatedPath(i))) fs.renameSync(this.rotatedPath(i), this.rotatedPath(i + 1));
      } catch {
        // ignore
      }
    }
    try {
      fs.renameSync(this.currentPath, this.rotatedPath(1));
    } catch {
      // ignore
    }
  }

  public append(entry: T): void {
    if (!this.hydrated) this.hydrate();
    this.ring.push(entry);
    if (this.ring.length > this.ringSize) this.ring.splice(0, this.ring.length - this.ringSize);
    if (!this.persist) return;
    try {
      const line = JSON.stringify(entry) + "\n";
      fs.mkdirSync(this.dir, { recursive: true });
      this.rotateIfNeededSync(Buffer.byteLength(line, "utf8"));
      fs.appendFileSync(this.currentPath, line, "utf8");
    } catch {
      // Logging must never crash the host process
    }
  }

  /** Append to disk only (used by other processes as fallback). */
  public static appendToDisk(dir: string, baseName: string, entry: unknown): void {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, baseName + ".jsonl"), JSON.stringify(entry) + "\n", "utf8");
    } catch {
      // ignore
    }
  }

  public async getDiskStats(): Promise<SystemLogDiskStats> {
    let bytes = 0;
    let files = 0;
    try {
      const names = await fsp.readdir(this.dir);
      for (const n of names) {
        if (!this.isOwnFile(n)) continue;
        try {
          const st = await fsp.stat(path.join(this.dir, n));
          bytes += st.size;
          files += 1;
        } catch {
          // ignore
        }
      }
    } catch {
      // dir missing
    }
    return { dir: this.dir, bytes, files, currentFile: this.currentPath };
  }

  /** Full content (oldest rotated first, then current) for download. */
  public async readAll(): Promise<string> {
    const parts: string[] = [];
    for (let i = this.maxRotatedFiles; i >= 1; i--) {
      try {
        parts.push(await fsp.readFile(this.rotatedPath(i), "utf8"));
      } catch {
        // ignore
      }
    }
    try {
      parts.push(await fsp.readFile(this.currentPath, "utf8"));
    } catch {
      // ignore
    }
    if (parts.length === 0 && !this.persist) {
      return this.ring.map((e) => JSON.stringify(e)).join("\n") + (this.ring.length ? "\n" : "");
    }
    return parts.join("");
  }

  public async clear(): Promise<void> {
    this.ring = [];
    this.hydrated = true;
    try {
      const names = await fsp.readdir(this.dir);
      for (const n of names) {
        if (this.isOwnFile(n)) await fsp.unlink(path.join(this.dir, n)).catch(() => undefined);
      }
    } catch {
      // ignore
    }
  }
}

export interface SystemLoggerOptions {
  stateDir?: string;
  persist?: boolean;
  maxFileBytes?: number;
  maxRotatedFiles?: number;
  ringSize?: number;
}

export interface SystemLogQuery {
  source?: string;
  level?: string;
  keyword?: string;
  limit?: number;
}

export interface AgentCallQuery {
  tool?: string;
  status?: string;
  keyword?: string;
  limit?: number;
}

type Listener = (kind: SystemLogKind, entry: SystemLogEntry | AgentCallEntry) => void;

function matchesKeyword(obj: unknown, keyword?: string): boolean {
  if (!keyword) return true;
  const hay = JSON.stringify(obj) ?? "";
  if (hay.toLowerCase().includes(keyword.toLowerCase())) return true;
  try {
    return new RegExp(keyword, "i").test(hay);
  } catch {
    return false;
  }
}

export class SystemLogger {
  public sessionErrors = 0;
  public readonly stateDir: string;
  public readonly logDir: string;
  public readonly systemFile: RotatingJsonlFile<SystemLogEntry>;
  public readonly agentFile: RotatingJsonlFile<AgentCallEntry>;
  private readonly listeners = new Set<Listener>();

  constructor(options: SystemLoggerOptions = {}) {
    this.stateDir = options.stateDir ?? getSystemLogStateDir();
    this.logDir = path.join(this.stateDir, "system-logs");
    const common = {
      dir: this.logDir,
      persist: options.persist ?? true,
      maxFileBytes: options.maxFileBytes,
      maxRotatedFiles: options.maxRotatedFiles,
      ringSize: options.ringSize,
    };
    this.systemFile = new RotatingJsonlFile<SystemLogEntry>({ ...common, baseName: "system" });
    this.agentFile = new RotatingJsonlFile<AgentCallEntry>({ ...common, baseName: "agent-calls" });
  }

  public hydrate(): void {
    this.systemFile.hydrate();
    this.agentFile.hydrate();
  }

  public onEntry(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(kind: SystemLogKind, entry: SystemLogEntry | AgentCallEntry): void {
    for (const l of this.listeners) {
      try {
        l(kind, entry);
      } catch {
        // ignore listener errors
      }
    }
  }

  public log(input: SystemLogInput): SystemLogEntry {
    const entry: SystemLogEntry = {
      id: newId("sys"),
      timestamp: new Date().toISOString(),
      level: normalizeLevel(input.level),
      source: normalizeSource(input.source),
      event: clip(input.event || "log", 120),
      message: clip(redactSecrets(input.message ?? ""), 4000),
    };
    if (input.stack) entry.stack = clip(redactSecrets(input.stack), 12000);
    if (input.meta && typeof input.meta === "object") {
      entry.meta = sanitizeForLog(input.meta) as Record<string, unknown>;
    }
    if (entry.level === "ERROR") this.sessionErrors++;
    this.systemFile.append(entry);
    this.emit("system", entry);
    return entry;
  }

  public info(source: SystemLogSource, event: string, message: string, meta?: Record<string, unknown>): SystemLogEntry {
    return this.log({ level: "INFO", source, event, message, meta });
  }
  public warn(source: SystemLogSource, event: string, message: string, meta?: Record<string, unknown>): SystemLogEntry {
    return this.log({ level: "WARN", source, event, message, meta });
  }
  public error(
    source: SystemLogSource,
    event: string,
    message: string,
    err?: unknown,
    meta?: Record<string, unknown>
  ): SystemLogEntry {
    const stack = err instanceof Error ? err.stack : undefined;
    return this.log({ level: "ERROR", source, event, message, stack, meta });
  }

  public recordAgentCall(input: AgentCallInput): AgentCallEntry {
    const entry: AgentCallEntry = {
      id: newId("call"),
      ...(input.opId && { opId: clip(input.opId, 100) }),
      ...(input.targetId && { targetId: clip(input.targetId, 4096) }),
      timestamp:
        input.timestamp && !Number.isNaN(Date.parse(input.timestamp)) ? input.timestamp : new Date().toISOString(),
      tool: clip(input.tool || "unknown", 120),
      client: clip(input.client || "mcp-client", 160),
      args: sanitizeForLog(input.args ?? {}),
      durationMs: Math.max(0, Math.round(Number(input.durationMs ?? 0))),
      ok: input.ok !== false,
      resultSummary: clip(input.resultSummary ?? "", 1000),
    };
    if (input.error) entry.error = clip(input.error, 4000);
    if (input.stack) entry.stack = clip(redactSecrets(input.stack), 12000);
    this.agentFile.append(entry);
    this.emit("agent", entry);
    return entry;
  }

  public querySystem(q: SystemLogQuery = {}): { entries: SystemLogEntry[]; total: number; errorCount: number } {
    const all = this.systemFile.entries;
    const source = q.source && q.source.toLowerCase() !== "all" ? q.source.toLowerCase() : undefined;
    const level = q.level && q.level.toUpperCase() !== "ALL" ? q.level.toUpperCase() : undefined;
    const matched = all.filter(
      (e) => (!source || e.source === source) && (!level || e.level === level) && matchesKeyword(e, q.keyword)
    );
    const limit = Math.max(1, Math.min(5000, q.limit ?? 300));
    return {
      entries: matched.slice(-limit),
      total: matched.length,
      errorCount: all.filter((e) => e.level === "ERROR").length,
    };
  }

  public queryAgentCalls(q: AgentCallQuery = {}): {
    entries: AgentCallEntry[];
    stats: { total: number; ok: number; errors: number; avgDurationMs: number };
    tools: string[];
  } {
    const all = this.agentFile.entries;
    const tool = q.tool && q.tool.toLowerCase() !== "all" ? q.tool : undefined;
    const status = q.status && q.status.toLowerCase() !== "all" ? q.status.toLowerCase() : undefined;
    const matched = all.filter(
      (e) =>
        (!tool || e.tool === tool) &&
        (!status || (status === "ok" ? e.ok : status === "error" ? !e.ok : true)) &&
        matchesKeyword(e, q.keyword)
    );
    const errors = matched.filter((e) => !e.ok).length;
    const avg = matched.length
      ? Math.round((matched.reduce((s, e) => s + (e.durationMs || 0), 0) / matched.length) * 10) / 10
      : 0;
    const limit = Math.max(1, Math.min(5000, q.limit ?? 300));
    return {
      entries: matched.slice(-limit),
      stats: { total: matched.length, ok: matched.length - errors, errors, avgDurationMs: avg },
      tools: [...new Set(all.map((e) => e.tool))].sort(),
    };
  }
}

/** Direct-to-disk system log write used by other processes (MCP) when the Daemon is unreachable. */
export function appendSystemLogToDisk(stateDir: string, input: SystemLogInput): SystemLogEntry {
  const entry: SystemLogEntry = {
    id: newId("sys"),
    timestamp: new Date().toISOString(),
    level: normalizeLevel(input.level),
    source: normalizeSource(input.source ?? "mcp"),
    event: clip(input.event || "log", 120),
    message: clip(redactSecrets(input.message ?? ""), 4000),
  };
  if (input.stack) entry.stack = clip(redactSecrets(input.stack), 12000);
  if (input.meta) entry.meta = sanitizeForLog(input.meta) as Record<string, unknown>;
  RotatingJsonlFile.appendToDisk(path.join(stateDir, "system-logs"), "system", entry);
  return entry;
}

/** Direct-to-disk agent call write used by the MCP process when the Daemon is unreachable. */
export function appendAgentCallToDisk(stateDir: string, input: AgentCallInput): void {
  const entry: AgentCallEntry = {
    id: newId("call"),
    timestamp: input.timestamp ?? new Date().toISOString(),
    tool: clip(input.tool || "unknown", 120),
    client: clip(input.client || "mcp-client", 160),
    args: sanitizeForLog(input.args ?? {}),
    durationMs: Math.max(0, Math.round(Number(input.durationMs ?? 0))),
    ok: input.ok !== false,
    resultSummary: clip(input.resultSummary ?? "", 1000),
  };
  if (input.error) entry.error = clip(input.error, 4000);
  if (input.stack) entry.stack = clip(redactSecrets(input.stack), 12000);
  RotatingJsonlFile.appendToDisk(path.join(stateDir, "system-logs"), "agent-calls", entry);
}

/**
 * Install uncaughtException / unhandledRejection hooks that persist the error.
 * Returns an uninstall function. uncaughtException keeps Node's default crash behaviour
 * (exit 1) unless other listeners exist or running under Vitest.
 */
export function installProcessErrorHooks(
  label: "daemon" | "mcp",
  handler: (entry: SystemLogInput) => void | Promise<void>
): () => void {
  const onUncaught = (err: unknown) => {
    const e = err instanceof Error ? err : new Error(String(err));
    try {
      void handler({
        level: "ERROR",
        source: label,
        event: "uncaughtException",
        message: e.message,
        stack: e.stack,
        meta: { pid: process.pid, process: label },
      });
    } catch {
      // ignore
    }
    if (!process.env.VITEST && process.listenerCount("uncaughtException") <= 1) {
      console.error("[" + label + "] uncaughtException:", e);
      process.exit(1);
    }
  };
  const onRejection = (reason: unknown) => {
    const e = reason instanceof Error ? reason : new Error(String(reason));
    try {
      void handler({
        level: "ERROR",
        source: label,
        event: "unhandledRejection",
        message: e.message,
        stack: e.stack,
        meta: { pid: process.pid, process: label },
      });
    } catch {
      // ignore
    }
  };
  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onRejection);
  return () => {
    process.off("uncaughtException", onUncaught);
    process.off("unhandledRejection", onRejection);
  };
}
