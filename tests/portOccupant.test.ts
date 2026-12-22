import net from "node:net";
import { describe, it, expect, afterEach } from "vitest";
import { DaemonServer } from "../src/daemon/server.js";
import {
  diagnosePort,
  evaluateKillPolicy,
  parseNetstatPid,
  parseSsPid,
} from "../src/runtime/portOccupant.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mockScriptPath = path.resolve(__dirname, "fixtures", "mock-spring-app.mjs");

const daemons: DaemonServer[] = [];
const tempDirs: string[] = [];
const servers: net.Server[] = [];

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.stop();
  while (servers.length) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

function listen(): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ server, port });
    });
    server.on("error", reject);
  });
}

describe("Port occupant diagnosis & whitelist", () => {
  it("denies killing daemon, parent, PID 0/1/4, critical names and other users", () => {
    expect(evaluateKillPolicy({ pid: process.pid }, { daemonPid: process.pid }).canKill).toBe(false);
    expect(evaluateKillPolicy({ pid: 1 }, { daemonPid: 999 }).denyReason).toMatch(/系统关键/);
    expect(evaluateKillPolicy({ pid: 4 }, { daemonPid: 999 }).canKill).toBe(false);
    expect(
      evaluateKillPolicy({ pid: 222, processName: "csrss.exe" }, { daemonPid: 1 }).canKill
    ).toBe(false);
    expect(
      evaluateKillPolicy({ pid: 333, processName: "systemd" }, { daemonPid: 1 }).canKill
    ).toBe(false);
    expect(
      evaluateKillPolicy(
        { pid: 444, user: "someone-else" },
        { daemonPid: 1, currentUser: os.userInfo().username }
      ).canKill
    ).toBe(false);
    expect(
      evaluateKillPolicy(
        { pid: 555, processName: "node", user: os.userInfo().username },
        { daemonPid: 1, parentPid: 2, currentUser: os.userInfo().username }
      ).canKill
    ).toBe(true);
    expect(parseSsPid('LISTEN 0 128 127.0.0.1:8080 0.0.0.0:* users:(("node",pid=4242,fd=23))')).toBe(
      4242
    );
    expect(
      parseNetstatPid("TCP    127.0.0.1:9090    0.0.0.0:0    LISTENING    7777", 9090)
    ).toBe(7777);
  });

  it("diagnoses a local listener and MCP start returns structured conflict without killing", async () => {
    const { server, port } = await listen();
    servers.push(server);
    const occupant = await diagnosePort(port, {
      daemonPid: process.pid,
      currentUser: os.userInfo().username,
    });
    expect(occupant?.pid).toBe(process.pid);
    expect(occupant?.canKill).toBe(false);
    expect(occupant?.denyReason).toMatch(/Daemon/);

    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "asm-port-"));
    tempDirs.push(stateDir);
    const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "asm-port-proj-"));
    tempDirs.push(projectDir);
    await fs.writeFile(
      path.join(projectDir, ".app-services-mcp.yaml"),
      `services:
  occupied:
    modulePath: .
    port: ${port}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]
    env:
      MOCK_PORT: "${port}"
      MOCK_APP_NAME: "Occupied"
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
    const st = await daemon.start();
    const base = `http://127.0.0.1:${st.port}`;
    const startRes = await fetch(`${base}/services/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectRoot: projectDir, serviceName: "occupied", timeoutMs: 4000 }),
    });
    const body = (await startRes.json()) as {
      ready: boolean;
      portConflict?: { port: number; occupant?: { pid?: number; canKill?: boolean } };
    };
    expect(body.ready).toBe(false);
    expect(body.portConflict?.port).toBe(port);
    expect(body.portConflict?.occupant?.pid).toBeTruthy();

    const silentKill = await fetch(`${base}/api/ports/release`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ port, pid: occupant?.pid, confirm: false }),
    });
    expect(silentKill.status).toBe(400);
    expect(await checkStillListening(port)).toBe(true);
  });
});

function checkStillListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
    socket.setTimeout(300, () => {
      socket.destroy();
      resolve(false);
    });
  });
}
