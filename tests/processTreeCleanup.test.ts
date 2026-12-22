import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonServer } from "../src/daemon/server.js";
import { collectDescendantPids, isProcessAlive, killProcessTree, spawnManagedProcess } from "../src/runtime/processTree.js";
import { checkPortListening, waitForPortIdle } from "../src/runtime/processScanner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const treeFixture = path.resolve(__dirname, "fixtures", "mock-process-tree.mjs");

const tempDirs: string[] = [];
const daemons: DaemonServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.stop();
  while (tempDirs.length) {
    await fs.rm(tempDirs.pop()!, {
      recursive: true,
      force: true,
      maxRetries: process.platform === "win32" ? 10 : 0,
      retryDelay: 100,
    });
  }
});

describe("process tree cleanup and port release", () => {
  it("kills a real parent/child tree and releases the listen port", async () => {
    const port = await getFreePort();
    const child = spawnManagedProcess(process.execPath, [treeFixture], {
      cwd: __dirname,
      env: { ...process.env, MOCK_PORT: String(port) },
    });
    const parentPid = child.pid!;
    expect(parentPid).toBeGreaterThan(0);
    child.stdout?.resume();
    child.stderr?.resume();

    let ready = false;
    for (let i = 0; i < 80 && !ready; i++) {
      if (await checkPortListening(port)) ready = true;
      else await new Promise((r) => setTimeout(r, 50));
    }
    expect(ready).toBe(true);

    const descendants = await collectDescendantPids(parentPid);
    expect(isProcessAlive(parentPid)).toBe(true);

    const killed = await killProcessTree(parentPid);
    expect(killed).toBe(true);
    expect(isProcessAlive(parentPid)).toBe(false);
    for (const d of descendants) {
      expect(isProcessAlive(d)).toBe(false);
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
    const idle = await waitForPortIdle(port);
    expect(idle).toBe(true);
  });

  it("Daemon stop_service clears a yaml-launched parent/child tree (Windows-safe paths)", async () => {
    const stateDir = await makeTempDir("asm-tree-state-");
    const projDir = await makeTempDir("asm-tree-proj-");
    const port = await getFreePort();
    await fs.writeFile(
      path.join(projDir, ".app-services-mcp.yaml"),
      `services:
  tree-app:
    modulePath: .
    port: ${port}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(treeFixture)}]
    env:
      MOCK_PORT: "${port}"
`,
      "utf8"
    );

    const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: true });
    daemons.push(daemon);
    const st = await daemon.start();
    const base = `http://127.0.0.1:${st.port}`;
    const imp = await fetch(base + "/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: projDir }),
    });
    expect(imp.ok).toBe(true);

    const start = await fetch(base + "/services/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectRoot: projDir, serviceName: "tree-app", waitForReady: true, timeoutMs: 15000 }),
    });
    const startJson = (await start.json()) as { service?: { pid?: number; status?: string }; ready?: boolean; message?: string };
    expect(start.ok).toBe(true);
    expect(startJson.ready || startJson.service?.status === "running").toBe(true);
    const pid = startJson.service?.pid;
    expect(pid).toBeGreaterThan(0);
    let listening = await checkPortListening(port);
    for (let i = 0; i < 40 && !listening; i++) {
      await new Promise((r) => setTimeout(r, 50));
      listening = await checkPortListening(port);
    }
    expect(listening).toBe(true);

    const stop = await fetch(base + "/services/stop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectRoot: projDir, serviceName: "tree-app" }),
    });
    expect(stop.ok).toBe(true);
    expect(pid && isProcessAlive(pid) ? isProcessAlive(pid) : false).toBe(false);
    expect(await waitForPortIdle(port)).toBe(true);
  });
});
