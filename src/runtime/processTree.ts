import { spawn, execFile, type ChildProcess, type SpawnOptions } from "node:child_process";
import fs from "node:fs/promises";

export function isWindows(): boolean {
  return process.platform === "win32";
}

export function isProcessAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means process exists but we lack permission
    return code === "EPERM";
  }
}

/** True only while this ChildProcess has not exited (not a reused OS pid). */
export function isLiveChildProcess(child: ChildProcess | undefined | null): boolean {
  if (!child) return false;
  return child.exitCode === null && child.signalCode === null;
}

/**
 * PID of the currently live managed child. Never returns a stale `lastPid`:
 * after the ChildProcess exits, the OS may reuse that pid for an unrelated tree.
 */
export function liveManagedPid(inst: {
  child?: ChildProcess;
  pid?: number;
}): number | undefined {
  if (!isLiveChildProcess(inst.child)) return undefined;
  const pid = inst.child?.pid ?? inst.pid;
  if (!pid || pid <= 0) return undefined;
  return pid;
}

/**
 * Spawn a managed child process with cross-platform process-group isolation.
 * On POSIX, detached: true gives the child its own process group (pgid === pid)
 * so we can cleanly terminate the entire process tree later.
 * On Windows, windowsHide: true avoids console window popups and we use taskkill /T.
 */
export function spawnManagedProcess(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    shell?: boolean;
  }
): ChildProcess {
  const spawnOpts: SpawnOptions = {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: !isWindows(),
    windowsHide: true,
    shell: options.shell ?? false,
  };

  return spawn(command, args, spawnOpts);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runTaskkill(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, (err) => {
      resolve(!err);
    });
  });
}

function pgrepChildren(pid: number): Promise<number[]> {
  return new Promise((resolve) => {
    execFile("pgrep", ["-P", String(pid)], { windowsHide: true, timeout: 1500 }, (err, stdout) => {
      if (err || !stdout) {
        resolve([]);
        return;
      }
      resolve(
        stdout
          .split(/\r?\n/)
          .map((s) => Number.parseInt(s.trim(), 10))
          .filter((n) => Number.isFinite(n) && n > 0)
      );
    });
  });
}

async function listDirectChildren(pid: number): Promise<number[]> {
  if (isWindows() || !pid || pid <= 0) return [];
  if (process.platform === "linux") {
    try {
      const raw = await fs.readFile(`/proc/${pid}/task/${pid}/children`, "utf8");
      const fromProc = raw
        .trim()
        .split(/\s+/)
        .map((s) => Number.parseInt(s, 10))
        .filter((n) => Number.isFinite(n) && n > 0);
      if (fromProc.length > 0) return fromProc;
    } catch {
      // fall through to pgrep
    }
  }
  return pgrepChildren(pid);
}

/** Snapshot of descendant PIDs (not including the root). Used as a POSIX fallback after group kill. */
export async function collectDescendantPids(rootPid: number, maxNodes = 64): Promise<number[]> {
  if (!rootPid || rootPid <= 0 || isWindows()) return [];
  const out: number[] = [];
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length && out.length < maxNodes) {
    const pid = queue.shift()!;
    const kids = await listDirectChildren(pid);
    for (const k of kids) {
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(k);
      queue.push(k);
      if (out.length >= maxNodes) break;
    }
  }
  return out;
}

function sendPidSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // already exited or no permission
  }
}

/**
 * Terminate a managed process and all its child processes.
 * Never kills by port — strictly operates on the managed PID / process group.
 * POSIX: process-group SIGTERM/SIGKILL, then remaining descendants.
 * Windows: `taskkill /PID <pid> /T /F`.
 */
export async function killProcessTree(pid: number, graceMs = 4000): Promise<boolean> {
  if (!isProcessAlive(pid)) return true;

  if (isWindows()) {
    await runTaskkill(pid);
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      await sleep(100);
    }
    return !isProcessAlive(pid);
  }

  const descendants = await collectDescendantPids(pid);

  // POSIX: try process group kill first (-pid), fallback to direct pid
  const sendSignal = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-pid, signal);
    } catch {
      sendPidSignal(pid, signal);
    }
    for (const childPid of descendants) sendPidSignal(childPid, signal);
  };

  sendSignal("SIGTERM");

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid) && descendants.every((p) => !isProcessAlive(p))) return true;
    await sleep(100);
  }

  sendSignal("SIGKILL");
  const killDeadline = Date.now() + 1500;
  while (Date.now() < killDeadline) {
    if (!isProcessAlive(pid) && descendants.every((p) => !isProcessAlive(p))) return true;
    await sleep(50);
  }

  return !isProcessAlive(pid) && descendants.every((p) => !isProcessAlive(p));
}
