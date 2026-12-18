import type { LogEntry, LogErrorGroup } from "../types.js";

const EXCEPTION_LINE_RE =
  /((?:[a-zA-Z0-9_$.]+(?:Exception|Error|Throwable))|(?:SyntaxError|TypeError|ReferenceError|RangeError|URIError|EvalError|AggregateError|ERR_[A-Z0-9_]+|EADDRINUSE|ECONNREFUSED|ENOENT))(?::\s*(.*))?$/;
const JS_FRONTEND_ERR_RE =
  /(\[vite\]\s*Internal server error|Failed to compile|Module not found:|Build failed with \d+ error|SyntaxError:|TypeError:|ReferenceError:|ERR_MODULE_NOT_FOUND|EADDRINUSE)/i;
const JS_STACK_FRAME_RE = /^\s+at\s+(?:.*\([^)]+:\d+:\d+\)|[^\s]+:\d+:\d+)/;
const CAUSED_BY_RE =
  /^\s*Caused by:\s*([a-zA-Z0-9_$.]+(?:Exception|Error|Throwable)?)(?::\s*(.*))?/;
const STACK_FRAME_RE = /^\s*(?:at\s+[a-zA-Z0-9_$.<>]+\(|\.\.\.\s+\d+\s+more|Suppressed:)/;

function isErrorStart(entry: LogEntry): boolean {
  if (STACK_FRAME_RE.test(entry.message) || JS_STACK_FRAME_RE.test(entry.message) || CAUSED_BY_RE.test(entry.message)) {
    return false;
  }
  if (entry.level === "ERROR") return true;
  if (JS_FRONTEND_ERR_RE.test(entry.message)) return true;
  if (EXCEPTION_LINE_RE.test(entry.message)) return true;
  return false;
}

function isContinuationLine(entry: LogEntry): boolean {
  const msg = entry.message;
  if (STACK_FRAME_RE.test(msg) || JS_STACK_FRAME_RE.test(msg)) return true;
  if (CAUSED_BY_RE.test(msg)) return true;
  // Indented continuation or nested exception line immediately following an ERROR header
  if (/^\s+/.test(msg) && entry.level !== "INFO" && entry.level !== "DEBUG") return true;
  return false;
}

function extractExceptionInfo(lines: string[]): {
  exceptionType: string;
  message: string;
  rootCause?: string;
} {
  let exceptionType = "ApplicationError";
  let message = lines[0] ?? "";
  let rootCause: string | undefined;

  for (const line of lines) {
    const caused = CAUSED_BY_RE.exec(line);
    if (caused) {
      const cls = caused[1]?.trim() || "Exception";
      const detail = caused[2]?.trim();
      rootCause = detail ? `${cls}: ${detail}` : cls;
      continue;
    }

    if (exceptionType === "ApplicationError") {
      const ex = EXCEPTION_LINE_RE.exec(line.trim());
      if (ex) {
        exceptionType = ex[1];
        message = ex[2]?.trim() || line.trim();
      }
    }
  }

  // Clean leading Spring log timestamp/level prefix from display message if still raw
  const cleanedMsg = message
    .replace(/^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}[.,\d]*\s+\w+\s+\d+\s+---\s+\[[^\]]+\]\s+[^:]+:\s*/, "")
    .trim();

  return {
    exceptionType,
    message: cleanedMsg || message,
    rootCause,
  };
}

function makeGroupKey(exceptionType: string, message: string, rootCause?: string): string {
  const norm = (s: string) =>
    s
      .replace(/\b\d{4,}\b/g, "<N>")
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<UUID>")
      .trim()
      .slice(0, 140);
  return `${exceptionType}||${norm(rootCause || message)}`;
}

/**
 * Aggregate Java / Spring Boot exceptions and multi-line stack traces from log entries
 * into deduplicated LogErrorGroup objects ordered by most recent occurrence first.
 */
export function parseLogErrorGroups(entries: LogEntry[]): LogErrorGroup[] {
  const rawBlocks: Array<{
    timestamp: string;
    lineIndex: number;
    lines: string[];
  }> = [];

  let i = 0;
  while (i < entries.length) {
    const entry = entries[i];
    if (!isErrorStart(entry)) {
      i++;
      continue;
    }

    const startIndex = i;
    const blockLines = [entry.message];
    i++;

    // Attach following exception line or stack frames
    while (i < entries.length) {
      const next = entries[i];
      if (isContinuationLine(next)) {
        blockLines.push(next.message);
        i++;
        continue;
      }
      // Spring often logs an ERROR header line, followed immediately on the next line by
      // "java.lang.IllegalStateException: ..." before the "\tat ..." frames.
      if (
        blockLines.length === 1 &&
        EXCEPTION_LINE_RE.test(next.message.trim()) &&
        !/^\d{4}-\d{2}-\d{2}/.test(next.message.trim())
      ) {
        blockLines.push(next.message);
        i++;
        continue;
      }
      break;
    }

    rawBlocks.push({
      timestamp: entry.timestamp,
      lineIndex: startIndex,
      lines: blockLines,
    });
  }

  const grouped = new Map<string, LogErrorGroup>();
  let seq = 1;

  for (const block of rawBlocks) {
    const info = extractExceptionInfo(block.lines);
    const key = makeGroupKey(info.exceptionType, info.message, info.rootCause);
    const existing = grouped.get(key);
    if (existing) {
      existing.count += 1;
      existing.lastSeen = block.timestamp;
      existing.timestamp = block.timestamp;
      existing.lineIndex = block.lineIndex;
      // Prefer longer stack trace if newer one has more detail
      if (block.lines.length >= existing.lines.length) {
        existing.lines = block.lines;
      }
    } else {
      grouped.set(key, {
        id: `err-${seq++}`,
        timestamp: block.timestamp,
        exceptionType: info.exceptionType,
        message: info.message,
        ...(info.rootCause ? { rootCause: info.rootCause } : {}),
        count: 1,
        firstSeen: block.timestamp,
        lastSeen: block.timestamp,
        lines: block.lines,
        lineIndex: block.lineIndex,
      });
    }
  }

  return Array.from(grouped.values()).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
}
