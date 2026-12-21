import net from "node:net";
import { execFile } from "node:child_process";
import type { ExternalProcessInfo } from "../types.js";

export interface JpsProcess {
  pid: number;
  mainClass: string;
}

/**
 * Check if a local TCP port is accepting connections.
 */
export function checkPortListening(
  port: number,
  host = "127.0.0.1",
  timeoutMs = 350
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));

    try {
      socket.connect(port, host);
    } catch {
      finish(false);
    }
  });
}

/**
 * Wait until a TCP port is no longer accepting connections.
 * Needed on Windows after taskkill: the PID can die before the listen socket is released,
 * so a restart would bind-fail or health-check the dying process.
 */
export async function waitForPortIdle(
  port: number,
  timeoutMs = process.platform === "win32" ? 8000 : 4000,
  intervalMs = 50
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await checkPortListening(port))) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return !(await checkPortListening(port));
}

/**
 * Run `jps -l` if JDK is available. Non-throwing fallback returns [].
 */
export function scanJpsProcesses(timeoutMs = 1500): Promise<JpsProcess[]> {
  return new Promise((resolve) => {
    try {
      execFile(
        "jps",
        ["-l"],
        { timeout: timeoutMs, windowsHide: true },
        (err, stdout) => {
          if (err || !stdout) {
            resolve([]);
            return;
          }
          const processes: JpsProcess[] = [];
          for (const rawLine of stdout.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line) continue;
            const spaceIdx = line.indexOf(" ");
            const pidStr = spaceIdx === -1 ? line : line.slice(0, spaceIdx);
            const mainClass = spaceIdx === -1 ? "" : line.slice(spaceIdx + 1).trim();
            const pid = Number.parseInt(pidStr, 10);
            if (!Number.isFinite(pid) || pid <= 0) continue;
            // Ignore jps itself
            if (mainClass.endsWith(".Jps") || mainClass === "Jps") continue;
            processes.push({ pid, mainClass });
          }
          resolve(processes);
        }
      );
    } catch {
      resolve([]);
    }
  });
}

/**
 * Detect whether a service's port is occupied by an unmanaged external process
 * (e.g. started from IntelliJ IDEA or a manual terminal).
 */
export async function detectExternalProcess(params: {
  port: number;
  mainClass?: string;
  managedPids: Set<number>;
  jpsCache?: JpsProcess[];
}): Promise<ExternalProcessInfo | undefined> {
  const { port, mainClass, managedPids } = params;
  const listening = await checkPortListening(port);
  if (!listening) return undefined;

  const jpsList = params.jpsCache ?? (await scanJpsProcesses());
  const unmatchedJps = jpsList.filter((p) => !managedPids.has(p.pid));

  if (mainClass) {
    const simpleName = mainClass.split(".").pop() ?? mainClass;
    const match = unmatchedJps.find(
      (p) =>
        p.mainClass === mainClass ||
        p.mainClass.endsWith(`.${simpleName}`) ||
        p.mainClass.includes(simpleName)
    );
    if (match) {
      return {
        pid: match.pid,
        port,
        mainClass: match.mainClass,
        source: "port+jps",
      };
    }
  }

  return {
    port,
    source: "port",
  };
}
