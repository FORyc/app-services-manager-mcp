import { spawn, execFile, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs/promises";

const spawnCommand: typeof spawn = createRequire(import.meta.url)("cross-spawn");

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

  return spawnCommand(command, args, spawnOpts);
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

function parsePidsFromChildrenFile(raw: string): number[] {
  return raw
    .trim()
    .split(/\s+/)
    .map((s) => Number.parseInt(s, 10))
    .filter((n) => Number.isFinite(n) && n > 0);
}

async function listLinuxChildrenFromProc(pid: number): Promise<number[]> {
  const taskDir = `/proc/${pid}/task`;
  let tasks: string[] = [];
  try {
    tasks = await fs.readdir(taskDir);
  } catch {
    return [];
  }
  const ids = new Set<number>();
  await Promise.all(
    tasks.map(async (tid) => {
      try {
        const raw = await fs.readFile(`${taskDir}/${tid}/children`, "utf8");
        for (const n of parsePidsFromChildrenFile(raw)) ids.add(n);
      } catch {
        // thread exited
      }
    })
  );
  return Array.from(ids);
}

async function listDirectChildren(pid: number): Promise<number[]> {
  if (isWindows() || !pid || pid <= 0) return [];
  if (process.platform === "linux") {
    const fromProc = await listLinuxChildrenFromProc(pid);
    if (fromProc.length > 0) return fromProc;
  }
  return pgrepChildren(pid);
}

interface PidIdentity {
  pid: number;
  pgid: number;
  starttime: string;
}

function parseLinuxStat(raw: string): { pgid: number; starttime: string } | null {
  const close = raw.lastIndexOf(")");
  if (close < 0) return null;
  const rest = raw.slice(close + 1).trim().split(/\s+/);
  const pgid = Number.parseInt(rest[2], 10);
  const starttime = rest[19] ?? "";
  if (!Number.isFinite(pgid) || !starttime) return null;
  return { pgid, starttime };
}

function readPidIdentityPs(pid: number): Promise<{ pgid: number; starttime: string } | null> {
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-o", "pgid=", "-o", "lstart=", "-p", String(pid)],
      { timeout: 1500, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout.trim()) {
          resolve(null);
          return;
        }
        const line = stdout.trim();
        const m = /^(\d+)\s+(.*)$/.exec(line);
        if (!m) {
          resolve(null);
          return;
        }
        const pgid = Number.parseInt(m[1], 10);
        if (!Number.isFinite(pgid)) {
          resolve(null);
          return;
        }
        resolve({ pgid, starttime: m[2].trim() });
      }
    );
  });
}

async function readPidIdentity(pid: number): Promise<PidIdentity | null> {
  if (!pid || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const parsed = parseLinuxStat(await fs.readFile(`/proc/${pid}/stat`, "utf8"));
      if (!parsed) return null;
      return { pid, ...parsed };
    } catch {
      return null;
    }
  }
  const fromPs = await readPidIdentityPs(pid);
  return fromPs ? { pid, ...fromPs } : null;
}

async function stillOwnedDescendant(snap: PidIdentity, targetPgid: number): Promise<boolean> {
  const now = await readPidIdentity(snap.pid);
  if (!now) return false;
  return now.pgid === targetPgid || now.starttime === snap.starttime;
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
  const rootIdentity = await readPidIdentity(pid);
  const targetPgid = rootIdentity?.pgid ?? pid;
  const descendantSnaps = (
    await Promise.all(descendants.map((childPid) => readPidIdentity(childPid)))
  ).filter((s): s is PidIdentity => Boolean(s));

  const sendGroupSignal = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-pid, signal);
    } catch {
      sendPidSignal(pid, signal);
    }
  };

  sendGroupSignal("SIGTERM");
  for (const snap of descendantSnaps) sendPidSignal(snap.pid, "SIGTERM");

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid) && descendantSnaps.every((s) => !isProcessAlive(s.pid))) return true;
    await sleep(100);
  }

  sendGroupSignal("SIGKILL");
  for (const snap of descendantSnaps) {
    if (await stillOwnedDescendant(snap, targetPgid)) sendPidSignal(snap.pid, "SIGKILL");
  }
  const killDeadline = Date.now() + 1500;
  while (Date.now() < killDeadline) {
    if (!isProcessAlive(pid) && descendantSnaps.every((s) => !isProcessAlive(s.pid))) return true;
    await sleep(50);
  }

  return !isProcessAlive(pid) && descendantSnaps.every((s) => !isProcessAlive(s.pid));
}
