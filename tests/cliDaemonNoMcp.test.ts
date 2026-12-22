import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DaemonServer } from "../src/daemon/server.js";
import { readLastLinesFromTail, sanitizeForLog } from "../src/runtime/systemLogger.js";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

describe("Daemon CLI does not load MCP SDK / zod", () => {
  it("cli.ts only dynamically imports the MCP server", async () => {
    const src = await fs.readFile(path.join(repoRoot, "src/cli.ts"), "utf8");
    expect(src).not.toMatch(/^import\s+.*from\s+["']\.\/mcp\/server/m);
    expect(src).toContain('await import("./mcp/server.js")');
    expect(src).toContain('await import("./daemon/server.js")');
  });

  it("daemon/server.ts does not import MCP SDK or zod", async () => {
    const src = await fs.readFile(path.join(repoRoot, "src/daemon/server.ts"), "utf8");
    expect(src).not.toContain("@modelcontextprotocol/sdk");
    expect(src).not.toMatch(/from\s+["']zod["']/);
  });

  it("loading DaemonServer does not register MCP SDK in the CJS module cache", async () => {
    const req = createRequire(import.meta.url);
    const Module = req("module") as { _cache?: Record<string, unknown> };
    const keys = Object.keys(Module._cache ?? {});
    expect(keys.some((k) => k.includes("@modelcontextprotocol"))).toBe(false);
    const daemon = new DaemonServer({ port: 0, writeStateFile: false, persistProjects: false });
    const st = await daemon.start();
    expect(st.port).toBeGreaterThan(0);
    const after = Object.keys(Module._cache ?? {});
    expect(after.some((k) => k.includes("@modelcontextprotocol"))).toBe(false);
    await daemon.stop();
  });
});

describe("GET /api/snapshot", () => {
  it("returns projects, services, stats, launchGroups and queue in one call", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "asm-snap-"));
    const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: false });
    try {
      const st = await daemon.start();
      const res = await fetch(`http://127.0.0.1:${st.port}/api/snapshot`);
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        projects: unknown[];
        services: unknown[];
        stats: { pid: number };
        launchGroups: unknown[];
        queue: { config?: { concurrency: number } };
      };
      expect(Array.isArray(json.projects)).toBe(true);
      expect(Array.isArray(json.services)).toBe(true);
      expect(json.stats.pid).toBe(process.pid);
      expect(Array.isArray(json.launchGroups)).toBe(true);
      expect(json.queue.config?.concurrency).toBeGreaterThan(0);
    } finally {
      await daemon.stop();
      await fs.rm(stateDir, { recursive: true, force: true, maxRetries: process.platform === "win32" ? 10 : 0 });
    }
  });
});

describe("SystemLogger tail hydrate", () => {
  it("reads only the last N lines from the end of a file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "asm-tail-"));
    const file = path.join(dir, "big.jsonl");
    const lines: string[] = [];
    for (let i = 0; i < 200; i++) lines.push(JSON.stringify({ id: "e" + i, n: i }));
    await fs.writeFile(file, lines.join("\n") + "\n", "utf8");
    const last = readLastLinesFromTail(file, 5);
    expect(last).toHaveLength(5);
    expect(JSON.parse(last[4]).n).toBe(199);
    expect(JSON.parse(last[0]).n).toBe(195);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("decodes utf8 after concatenating tail chunks", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "asm-tail-utf8-"));
    const file = path.join(dir, "utf8.jsonl");
    const pad = "x".repeat(80 * 1024);
    await fs.writeFile(file, pad + "\n" + JSON.stringify({ msg: "你好世界" }) + "\n", "utf8");
    const last = readLastLinesFromTail(file, 1);
    expect(last).toHaveLength(1);
    expect(JSON.parse(last[0]).msg).toBe("你好世界");
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("sanitizeForLog recursively redacts single-quoted credential dicts", () => {
    const out = sanitizeForLog({
      summary: "{'password': 'hunter2', 'credentials': 'abc'}",
    }) as Record<string, unknown>;
    const text = JSON.stringify(out);
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("abc");
    expect(text).toMatch(/\*\*\*/);
  });
});

describe("cli daemon spawn (optional maps check)", () => {
  it("forks a short-lived scan worker that exits", async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "asm-scanw-"));
    await fs.writeFile(path.join(project, "go.mod"), "module example.com/w\n", "utf8");
    await fs.writeFile(path.join(project, "main.go"), "package main\nfunc main() {}\n", "utf8");
    const workerTs = path.join(repoRoot, "src/discovery/scanWorker.ts");
    const child = spawn(process.execPath, ["--import", "tsx", workerTs, project], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ASM_MCP_SCAN_WORKER: "1" },
    });
    const chunks: Buffer[] = [];
    child.stdout?.on("data", (b) => chunks.push(b as Buffer));
    const code: number = await new Promise((resolve) => {
      child.on("exit", (c) => resolve(c ?? 1));
    });
    expect(code).toBe(0);
    const text = Buffer.concat(chunks).toString("utf8");
    const parsed = JSON.parse(text) as { ok: boolean; services: Array<{ name: string }> };
    expect(parsed.ok).toBe(true);
    expect(parsed.services.length).toBeGreaterThan(0);
    await fs.rm(project, { recursive: true, force: true, maxRetries: process.platform === "win32" ? 10 : 0 });
  });
});
