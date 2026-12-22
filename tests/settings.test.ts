import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it, expect, afterEach, vi } from "vitest";
import { DaemonServer } from "../src/daemon/server.js";
import { VersionManager } from "../src/runtime/versionManager.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const tempDirs: string[] = [];
const daemons: DaemonServer[] = [];
const children: ChildProcess[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startDaemon(stateDir: string): Promise<string> {
  const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: true });
  daemons.push(daemon);
  const st = await daemon.start();
  return "http://127.0.0.1:" + st.port;
}

async function readSettings(stateDir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(path.join(stateDir, "settings.json"), "utf8")) as Record<string, unknown>;
}

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.stop();
  while (children.length) {
    const c = children.pop()!;
    if (c.exitCode === null) c.kill("SIGKILL");
  }
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("UI close / stop Daemon setting", () => {
  it("GET /api/settings defaults stopDaemonOnUiClose to false", async () => {
    const stateDir = await makeTempDir("spring-mcp-settings-");
    const base = await startDaemon(stateDir);
    const res = await fetch(base + "/api/settings");
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      stopDaemonOnUiClose: boolean;
      queueConcurrency: number;
      queueMaxSize: number;
    };
    expect(json.stopDaemonOnUiClose).toBe(false);
    expect(json.queueConcurrency).toBe(2);
    expect(json.queueMaxSize).toBe(32);
  });

  it("POST /api/settings persists stopDaemonOnUiClose without clobbering updateRepo", async () => {
    const stateDir = await makeTempDir("spring-mcp-settings-");
    await fs.writeFile(
      path.join(stateDir, "settings.json"),
      JSON.stringify({ updateRepo: "owner/repo", customField: 42 }, null, 2)
    );
    const base = await startDaemon(stateDir);

    const before = (await (await fetch(base + "/api/settings")).json()) as Record<string, unknown>;
    expect(before).toEqual({
      stopDaemonOnUiClose: false,
      updateRepo: "owner/repo",
      queueConcurrency: 2,
      queueMaxSize: 32,
    });

    const res = await fetch(base + "/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stopDaemonOnUiClose: true }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      stopDaemonOnUiClose: true,
      updateRepo: "owner/repo",
      queueConcurrency: 2,
      queueMaxSize: 32,
    });

    const onDisk = await readSettings(stateDir);
    expect(onDisk.stopDaemonOnUiClose).toBe(true);
    expect(onDisk.updateRepo).toBe("owner/repo");
    expect(onDisk.customField).toBe(42);

    // Saving the update repo must not reset stopDaemonOnUiClose
    const repoRes = await fetch(base + "/api/version/repo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "other/repo" }),
    });
    expect(repoRes.status).toBe(200);
    const afterRepo = await readSettings(stateDir);
    expect(afterRepo.stopDaemonOnUiClose).toBe(true);
    expect(afterRepo.updateRepo).toBe("other/repo");

    const bad = await fetch(base + "/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stopDaemonOnUiClose: "yes" }),
    });
    expect(bad.status).toBe(400);

    const logs = await fs.readFile(path.join(stateDir, "system-logs", "system.jsonl"), "utf8");
    expect(logs).toContain("settings.update");
  });

  it("reloading (new Daemon instance) reads back the persisted value", async () => {
    const stateDir = await makeTempDir("spring-mcp-settings-");
    const base = await startDaemon(stateDir);
    await fetch(base + "/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stopDaemonOnUiClose: true }),
    });
    await daemons.pop()!.stop();

    const base2 = await startDaemon(stateDir);
    const json = (await (await fetch(base2 + "/api/settings")).json()) as { stopDaemonOnUiClose: boolean };
    expect(json.stopDaemonOnUiClose).toBe(true);

    const vm = new VersionManager({ stateDir });
    expect(vm.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("GET /api/health and /ping return 503 immediately after shutdown is requested", async () => {
    const stateDir = await makeTempDir("spring-mcp-health-503-");
    const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: false });
    daemons.push(daemon);
    const st = await daemon.start();
    const base = "http://127.0.0.1:" + st.port;

    const stop = vi.spyOn(daemon, "stop").mockResolvedValue(undefined);
    const shutdownP = fetch(base + "/api/shutdown", { method: "POST" });
    let healthStatus = 0;
    let healthBody: { ok?: boolean; shuttingDown?: boolean; pid?: number; version?: string } = {};
    let pingStatus = 0;
    for (let i = 0; i < 40; i++) {
      try {
        const healthRes = await fetch(base + "/api/health");
        healthStatus = healthRes.status;
        healthBody = (await healthRes.json()) as typeof healthBody;
        const pingRes = await fetch(base + "/ping");
        pingStatus = pingRes.status;
        if (healthStatus === 503) break;
      } catch {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(healthStatus).toBe(503);
    expect(healthBody.ok).toBe(false);
    expect(healthBody.shuttingDown).toBe(true);
    expect(healthBody.pid).toBe(process.pid);
    expect(healthBody.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(pingStatus).toBe(503);
    const shutRes = await shutdownP;
    stop.mockRestore();
    expect(shutRes.status).toBe(200);
  });

  it("POST /api/shutdown accepts text/plain (sendBeacon) and exits the Daemon process", async () => {
    const stateDir = await makeTempDir("spring-mcp-settings-");
    const cli = path.join(repoRoot, "dist", "cli.js");
    try {
      await fs.access(cli);
    } catch {
      return; // requires built dist
    }
    const port = 47950 + Math.floor(Math.random() * 40);
    const child = spawn(process.execPath, [cli, "daemon", "--port", String(port)], {
      env: { ...process.env, SPRING_MCP_STATE_DIR: stateDir },
      stdio: "ignore",
    });
    children.push(child);
    const base = "http://127.0.0.1:" + port;
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try {
        up = (await fetch(base + "/api/health")).ok;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    expect(up).toBe(true);

    const res = await fetch(base + "/api/shutdown", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    expect(res.status).toBe(200);

    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 5000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    expect(exited).toBe(true);
  });
});
