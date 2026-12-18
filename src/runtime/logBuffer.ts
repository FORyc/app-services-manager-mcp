import type { LogEntry, LogErrorGroup, LogLevel, LogPhase, LogStream } from "../types.js";
import { parseLogErrorGroups } from "./errorParser.js";

const LEVEL_PATTERNS: Array<{ level: LogLevel; regex: RegExp }> = [
  { level: "ERROR", regex: /\b(ERROR|FATAL|SEVERE)\b|Exception:|Error:|Caused by:/ },
  { level: "WARN", regex: /\b(WARN|WARNING)\b/ },
  { level: "INFO", regex: /\bINFO\b/ },
  { level: "DEBUG", regex: /\bDEBUG\b/ },
  { level: "TRACE", regex: /\bTRACE\b/ },
];

export function inferLogLevel(line: string, stream: LogStream): LogLevel {
  for (const { level, regex } of LEVEL_PATTERNS) {
    if (regex.test(line)) return level;
  }
  return stream === "stderr" ? "ERROR" : "UNKNOWN";
}

export interface LogFilterOptions {
  lines?: number;
  level?: LogLevel;
  keyword?: string;
  startupOnly?: boolean;
  errorsOnly?: boolean;
}

export class RingLogBuffer {
  private readonly capacity: number;
  private entries: LogEntry[] = [];
  private phase: LogPhase = "startup";
  private onEntry?: (entry: LogEntry) => void;

  constructor(capacity = 2000, onEntry?: (entry: LogEntry) => void) {
    this.capacity = Math.max(10, capacity);
    this.onEntry = onEntry;
  }

  public setOnEntry(cb?: (entry: LogEntry) => void): void {
    this.onEntry = cb;
  }

  public setPhase(phase: LogPhase): void {
    this.phase = phase;
  }

  public getPhase(): LogPhase {
    return this.phase;
  }

  public clear(): void {
    this.entries = [];
    this.phase = "startup";
  }

  public push(message: string, stream: LogStream = "stdout", phase?: LogPhase): LogEntry {
    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      stream,
      level: inferLogLevel(message, stream),
      phase: phase ?? this.phase,
      message,
    };

    if (this.entries.length >= this.capacity) {
      this.entries.shift();
    }
    this.entries.push(entry);
    this.onEntry?.(entry);
    return entry;
  }

  public pushChunk(chunk: string, stream: LogStream = "stdout"): LogEntry[] {
    const added: LogEntry[] = [];
    const lines = chunk.split(/\r?\n/);
    for (const line of lines) {
      if (line.length === 0) continue;
      added.push(this.push(line, stream));
    }
    return added;
  }

  public size(): number {
    return this.entries.length;
  }

  public getAllEntries(): LogEntry[] {
    return [...this.entries];
  }

  public getErrorGroups(): LogErrorGroup[] {
    return parseLogErrorGroups(this.entries);
  }

  public query(options: LogFilterOptions = {}): {
    totalBuffered: number;
    matchedCount: number;
    entries: LogEntry[];
  } {
    let filtered = this.entries;

    if (options.startupOnly) {
      filtered = filtered.filter((e) => e.phase === "startup");
    }

    if (options.errorsOnly) {
      filtered = filtered.filter((e) => e.level === "ERROR" || e.stream === "stderr");
    } else if (options.level) {
      const target = options.level.toUpperCase() as LogLevel;
      filtered = filtered.filter((e) => e.level === target);
    }

    if (options.keyword && options.keyword.trim().length > 0) {
      const kw = options.keyword.trim();
      let matcher: (text: string) => boolean;
      try {
        const regex = new RegExp(kw, "i");
        matcher = (text) => regex.test(text);
      } catch {
        const lower = kw.toLowerCase();
        matcher = (text) => text.toLowerCase().includes(lower);
      }
      filtered = filtered.filter((e) => matcher(e.message));
    }

    const matchedCount = filtered.length;
    const limit = options.lines ?? 100;
    const sliced = limit > 0 ? filtered.slice(-limit) : filtered;

    return {
      totalBuffered: this.entries.length,
      matchedCount,
      entries: sliced,
    };
  }

  public getRecentErrorExcerpt(maxLines = 25): string[] {
    const errorEntries = this.entries.filter(
      (e) => e.level === "ERROR" || e.stream === "stderr"
    );
    if (errorEntries.length > 0) {
      return errorEntries.slice(-maxLines).map((e) => e.message);
    }
    return this.entries.slice(-maxLines).map((e) => e.message);
  }
}
