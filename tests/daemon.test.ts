import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { DaemonServer } from "../src/daemon/server.js";
import { DaemonClient, daemonNodeHeapArgs, DAEMON_MAX_OLD_SPACE_SIZE_MB } from "../src/daemon/client.js";
import { checkPortListening, waitForPortIdle } from "../src/runtime/processScanner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mockScriptPath = path.resolve(__dirname, "fixtures", "mock-spring-app.mjs");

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

async function rmDir(dir: string): Promise<void> {
  await fs.rm(dir, {
    recursive: true,
    force: true,
    maxRetries: process.platform === "win32" ? 10 : 0,
    retryDelay: 100,
  });
}

describe("Daemon HTTP API & Real Subprocess Lifecycle", () => {
  let daemon: DaemonServer;
  let client: DaemonClient;
  let projectDir: string;
  let stateDir: string;
  let demoPort: number;
  let crashPort: number;

  beforeAll(async () => {
    demoPort = await getFreePort();
    crashPort = await getFreePort();
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "spring-mcp-daemon-test-"));
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "spring-mcp-daemon-state-"));

    const configYaml = `services:
  demo-service:
    modulePath: .
    port: ${demoPort}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]
    env:
      MOCK_PORT: "${demoPort}"
      MOCK_APP_NAME: "DemoApplication"
  crash-service:
    modulePath: .
    port: ${crashPort}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]
    env:
      MOCK_PORT: "${crashPort}"
      MOCK_APP_NAME: "CrashApplication"
      FAIL_ON_START: "1"
`;
    await fs.writeFile(path.join(projectDir, ".spring-mcp.yaml"), configYaml, "utf8");

    daemon = new DaemonServer({
      port: 0,
      stateDir,
      writeStateFile: false,
      persistProjects: false,
      initialProjects: [projectDir],
    });
    const state = await daemon.start();
    client = new DaemonClient({
      port: state.port,
      autoStart: false,
      stateDir,
    });
  });

  afterAll(async () => {
    await daemon.stop();
    await rmDir(projectDir);
    await rmDir(stateDir);
  });

  it("manages full start -> health -> logs -> restart -> stop lifecycle", async () => {
    const initial = await client.listServices(projectDir);
    expect(initial.map((s) => s.name)).toEqual(["crash-service", "demo-service"]);
    expect(initial.find((s) => s.name === "demo-service")?.status).toBe("stopped");

    // Start demo-service with profile and debug flag
    const started = await client.startService({
      projectRoot: projectDir,
      serviceName: "demo-service",
      profile: "dev",
      debug: true,
      timeoutMs: 10000,
    });
    expect(started.ready).toBe(true);
    expect(started.service.status).toBe("running");
    expect(started.service.pid).toBeGreaterThan(0);
    expect(started.service.debugPort).toBeGreaterThanOrEqual(5005);
    expect(started.service.activeProfile).toBe("dev");

    const firstPid = started.service.pid!;

    // Health check
    const health = await client.checkHealth(projectDir, "demo-service");
    expect(health.processAlive).toBe(true);
    expect(health.portListening).toBe(true);
    expect(health.actuatorReachable).toBe(true);
    expect(health.actuatorStatus).toBe("UP");

    // Trigger a runtime error log
    await fetch(`http://127.0.0.1:${demoPort}/log-error`);
    await new Promise((r) => setTimeout(r, 100));

    // Query startup logs vs runtime error logs
    const startupLogs = await client.getLogs({
      projectRoot: projectDir,
      serviceName: "demo-service",
      startupOnly: true,
    });
    expect(startupLogs.entries.some((e) => e.message.includes("Starting DemoApplication"))).toBe(true);
    expect(startupLogs.entries.some((e) => e.message.includes("database timeout"))).toBe(false);

    const errorLogs = await client.getLogs({
      projectRoot: projectDir,
      serviceName: "demo-service",
      level: "ERROR",
      keyword: "database timeout",
    });
    expect(errorLogs.matchedCount).toBeGreaterThanOrEqual(1);

    // Restart service -> should get new PID
    const restarted = await client.restartService({
      projectRoot: projectDir,
      serviceName: "demo-service",
      timeoutMs: 10000,
    });
    expect(
      restarted.ready,
      `restart failed: ${restarted.message}\n${(restarted.recentErrorLogs ?? []).join("\n")}`
    ).toBe(true);
    expect(restarted.service.pid).toBeGreaterThan(0);
    expect(restarted.service.pid).not.toBe(firstPid);

    // Stop service cleanly
    const stopped = await client.stopService(projectDir, "demo-service");
    expect(stopped.stopped).toBe(true);
    expect(await waitForPortIdle(demoPort)).toBe(true);
    expect(await checkPortListening(demoPort)).toBe(false);
  });

  it("reports startup failure immediately with recent error logs", async () => {
    const res = await client.startService({
      projectRoot: projectDir,
      serviceName: "crash-service",
      timeoutMs: 5000,
    });
    expect(res.ready).toBe(false);
    expect(res.service.status).toBe("failed");
    expect(res.recentErrorLogs?.some((l) => l.includes("Simulated bean creation failure"))).toBe(
      true
    );
  });

  it("detects external_running process and refuses to start or kill it", async () => {
    await waitForPortIdle(demoPort);
    const externalProc = spawn(process.execPath, [mockScriptPath], {
      env: {
        ...process.env,
        MOCK_PORT: String(demoPort),
        MOCK_APP_NAME: "ExternalDemo",
      },
      stdio: "ignore",
      windowsHide: true,
    });

    try {
      // Wait for external port to listen
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !(await checkPortListening(demoPort))) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(await checkPortListening(demoPort)).toBe(true);

      const list = await client.listServices(projectDir);
      const demo = list.find((s) => s.name === "demo-service")!;
      expect(demo.status).toBe("external_running");
      expect(demo.externalProcess?.port).toBe(demoPort);

      // Start must be refused
      const startRes = await client.startService({
        projectRoot: projectDir,
        serviceName: "demo-service",
      });
      expect(startRes.ready).toBe(false);
      expect(startRes.message).toContain("external process");

      // Stop must be refused
      const stopRes = await client.stopService(projectDir, "demo-service");
      expect(stopRes.stopped).toBe(false);
      expect(stopRes.previousStatus).toBe("external_running");
      expect(await checkPortListening(demoPort)).toBe(true);
    } finally {
      externalProc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 200));
    }
  });

  it("caps the Daemon Node old-space at 128 MB", async () => {
    expect(DAEMON_MAX_OLD_SPACE_SIZE_MB).toBe(128);
    expect(daemonNodeHeapArgs()).toEqual(["--max-old-space-size=128"]);
    const repoRoot = path.resolve(__dirname, "..");
    const rust = await fs.readFile(
      path.join(repoRoot, "desktop", "src-tauri", "src", "main.rs"),
      "utf8"
    );
    expect(rust).toContain("--max-old-space-size=128");
    const clientSrc = await fs.readFile(
      path.join(repoRoot, "src", "daemon", "client.ts"),
      "utf8"
    );
    expect(clientSrc).toContain("daemonNodeHeapArgs()");
  });
});
