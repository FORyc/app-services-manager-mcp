import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { LogEntry, LogFileStats } from "../types.js";

export interface LogStoreOptions {
  stateDir: string;
  enabled?: boolean;
  maxFileBytes?: number;
  maxRotatedFiles?: number;
}

export function sanitizeSegment(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || "default";
}

export class ServiceLogStore {
  private readonly logsRoot: string;
  private readonly enabled: boolean;
  private readonly maxFileBytes: number;
  private readonly maxRotatedFiles: number;

  private pendingPath = "";
  private pendingLines: string[] = [];
  private pendingBytes = 0;
  private flushTimer?: NodeJS.Immediate;

  constructor(options: LogStoreOptions) {
    this.logsRoot = path.join(options.stateDir, "logs");
    this.enabled = options.enabled ?? true;
    this.maxFileBytes = Math.max(1024, options.maxFileBytes ?? 5 * 1024 * 1024);
    this.maxRotatedFiles = Math.max(1, options.maxRotatedFiles ?? 3);
  }

  public getServiceLogDir(projectName: string, serviceName: string): string {
    return path.join(this.logsRoot, sanitizeSegment(projectName), sanitizeSegment(serviceName));
  }

  public getCurrentLogPath(projectName: string, serviceName: string): string {
    return path.join(this.getServiceLogDir(projectName, serviceName), "current.log");
  }

  private rotate(currentPath: string): void {
    const dir = path.dirname(currentPath);
    // Remove oldest rotated file
    const oldest = path.join(dir, `current.${this.maxRotatedFiles}.log`);
    try {
      fs.unlinkSync(oldest);
    } catch {
      // ignore
    }

    // Shift .2.log -> .3.log, .1.log -> .2.log
    for (let i = this.maxRotatedFiles - 1; i >= 1; i--) {
      const src = path.join(dir, `current.${i}.log`);
      const dst = path.join(dir, `current.${i + 1}.log`);
      try {
        if (fs.existsSync(src)) {
          fs.renameSync(src, dst);
        }
      } catch {
        // ignore
      }
    }

    // Rename current.log -> current.1.log
    try {
      fs.renameSync(currentPath, path.join(dir, "current.1.log"));
    } catch {
      // ignore
    }
  }

  public append(projectName: string, serviceName: string, entry: LogEntry): void {
    if (!this.enabled) return;
    const currentPath = this.getCurrentLogPath(projectName, serviceName);
    const line = `[${entry.timestamp}] [${entry.level}] [${entry.phase}] ${entry.message}\n`;
    if (this.pendingPath !== currentPath && this.pendingLines.length) this.flush();
    this.pendingPath = currentPath;
    this.pendingLines.push(line);
    this.pendingBytes += Buffer.byteLength(line);
    if (this.pendingBytes >= 64 * 1024) this.flush();
    else this.flushTimer ??= setImmediate(() => this.flush());
  }

  public flush(): void {
    if (!this.pendingLines.length) return;
    if (this.flushTimer) clearImmediate(this.flushTimer);
    this.flushTimer = undefined;
    const currentPath = this.pendingPath;
    const lines = this.pendingLines;
    this.pendingLines = [];
    this.pendingBytes = 0;
    try {
      fs.mkdirSync(path.dirname(currentPath), { recursive: true });
      let size = fs.statSync(currentPath, { throwIfNoEntry: false })?.size ?? 0;
      let block = "";
      for (const line of lines) {
        const bytes = Buffer.byteLength(line);
        if (size && size + bytes > this.maxFileBytes) {
          if (block) fs.appendFileSync(currentPath, block);
          this.rotate(currentPath);
          block = "";
          size = 0;
        }
        block += line;
        size += bytes;
      }
      fs.appendFileSync(currentPath, block);
    } catch {
      // Never crash daemon due to disk log IO failure
    }
  }

  public async getStats(projectName: string, serviceName: string): Promise<LogFileStats> {
    this.flush();
    const currentPath = this.getCurrentLogPath(projectName, serviceName);
    const dir = path.dirname(currentPath);
    let sizeBytes = 0;
    let exists = false;
    let rotatedFiles = 0;

    try {
      const st = await fsp.stat(currentPath);
      sizeBytes = st.size;
      exists = true;
    } catch {
      exists = false;
    }

    try {
      const files = await fsp.readdir(dir);
      rotatedFiles = files.filter((f) => /^current\.\d+\.log$/.test(f)).length;
    } catch {
      rotatedFiles = 0;
    }

    return {
      filePath: currentPath,
      sizeBytes,
      rotatedFiles,
      exists,
    };
  }

  public async readCurrentLog(projectName: string, serviceName: string): Promise<string> {
    this.flush();
    const currentPath = this.getCurrentLogPath(projectName, serviceName);
    try {
      return await fsp.readFile(currentPath, "utf8");
    } catch {
      return "";
    }
  }

  public async readAllLogs(projectName: string, serviceName: string): Promise<string> {
    this.flush();
    const dir = this.getServiceLogDir(projectName, serviceName);
    const parts: string[] = [];
    for (let i = this.maxRotatedFiles; i >= 1; i--) {
      const p = path.join(dir, `current.${i}.log`);
      try {
        parts.push(await fsp.readFile(p, "utf8"));
      } catch {
        // ignore
      }
    }
    const cur = await this.readCurrentLog(projectName, serviceName);
    if (cur) parts.push(cur);
    return parts.join("");
  }

  public async clear(projectName: string, serviceName: string): Promise<void> {
    this.flush();
    if (!this.enabled) return;
    const dir = this.getServiceLogDir(projectName, serviceName);
    try {
      const files = await fsp.readdir(dir);
      for (const f of files) {
        if (f === "current.log" || /^current\.\d+\.log$/.test(f)) {
          await fsp.unlink(path.join(dir, f)).catch(() => undefined);
        }
      }
    } catch {
      // ignore
    }
  }
}
