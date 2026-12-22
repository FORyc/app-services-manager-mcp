import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it, expect, afterEach } from "vitest";
import { DaemonServer } from "../src/daemon/server.js";
import { isProcessAlive, liveManagedPid } from "../src/runtime/processTree.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mockScriptPath = path.resolve(__dirname, "fixtures", "mock-spring-app.mjs");

const tempDirs: string[] = [];
const daemons: DaemonServer[] = [];
const stray: ChildProcess[] = [];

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

type InstPeek = {
  lastPid?: number;
  pid?: number;
  child?: ChildProcess;
  status: string;
  service: { name: string };
};

function instancesOf(manager: DaemonServer["manager"]): Map<string, InstPeek> {
  return (manager as unknown as { instances: Map<string, InstPeek> }).instances;
}

function findInst(manager: DaemonServer["manager"], serviceName: string): InstPeek {
  for (const inst of instancesOf(manager).values()) {
    if (inst.service.name === serviceName) return inst;
  }
  throw new Error(`instance not found: ${serviceName}`);
}

afterEach(async () => {
  while (stray.length) {
    const p = stray.pop()!;
    try {
      p.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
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

describe("lastPid must never be a kill target", () => {
  it("liveManagedPid is unset once the ChildProcess has exited", () => {
    expect(liveManagedPid({})).toBeUndefined();
    expect(liveManagedPid({ pid: 1234 })).toBeUndefined();
    expect(
      liveManagedPid({
        pid: 1234,
        child: { pid: 1234, exitCode: 0, signalCode: null } as ChildProcess,
      })
    ).toBeUndefined();
    expect(
      liveManagedPid({
        pid: 1234,
        child: { pid: 1234, exitCode: null, signalCode: "SIGTERM" } as ChildProcess,
      })
    ).toBeUndefined();
    expect(
      liveManagedPid({
        pid: 1234,
        child: { pid: 1234, exitCode: null, signalCode: null } as ChildProcess,
      })
    ).toBe(1234);
  });

  it("after a normal stop, stopService/shutdownAll do not kill a reused lastPid", async () => {
    const stateDir = await makeTempDir("asm-lastpid-state-");
    const projectDir = await makeTempDir("asm-lastpid-proj-");
    const port = await getFreePort();
    await fs.writeFile(
      path.join(projectDir, ".app-services-mcp.yaml"),
      `services:
  demo-service:
    modulePath: .
    port: ${port}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]
    env:
      MOCK_PORT: "${port}"
      MOCK_APP_NAME: "LastPidApp"
`,
      "utf8"
    );

    const daemon = new DaemonServer({
      port: 0,
      stateDir,
      writeStateFile: false,
      persistProjects: true,
      initialProjects: [projectDir],
    });
    daemons.push(daemon);
    await daemon.start();

    const started = await daemon.manager.startService({
      projectRoot: projectDir,
      serviceName: "demo-service",
      timeoutMs: 10000,
    });
    expect(started.ready).toBe(true);

    const stopped = await daemon.manager.stopService(projectDir, "demo-service");
    expect(stopped.stopped).toBe(true);

    const dummy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    stray.push(dummy);
    expect(dummy.pid).toBeGreaterThan(0);
    expect(isProcessAlive(dummy.pid)).toBe(true);

    const inst = findInst(daemon.manager, "demo-service");
    inst.pid = undefined;
    inst.child = undefined;
    inst.status = "stopped";
    inst.lastPid = dummy.pid;

    const stopAgain = await daemon.manager.stopService(projectDir, "demo-service");
    expect(stopAgain.stopped).toBe(true);
    expect(isProcessAlive(dummy.pid)).toBe(true);
    expect(dummy.exitCode).toBeNull();
    expect(dummy.signalCode).toBeNull();

    await daemon.manager.shutdownAll();
    expect(isProcessAlive(dummy.pid)).toBe(true);
    expect(dummy.exitCode).toBeNull();
    expect(dummy.signalCode).toBeNull();
  });
});
