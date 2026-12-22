import { spawn, execFile, type ChildProcess, type SpawnOptions } from "node:child_process";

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

/**
 * Terminate a managed process and all its child processes.
 * Never kills by port — strictly operates on the managed PID / process group.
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

  // POSIX: try process group kill first (-pid), fallback to direct pid
  const sendSignal = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        process.kill(pid, signal);
      } catch {
        // already exited
      }
    }
  };

  sendSignal("SIGTERM");

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(100);
  }

  // Escalate to SIGKILL if still alive
  sendSignal("SIGKILL");
  const killDeadline = Date.now() + 1500;
  while (Date.now() < killDeadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(50);
  }

  return !isProcessAlive(pid);
}
