import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import type { PortOccupant } from "../types.js";
import { killProcessTree } from "./processTree.js";
import { checkPortListening, waitForPortIdle } from "./processScanner.js";

const CRITICAL_PIDS = new Set([0, 1, 4]);
const CRITICAL_NAMES = new Set(
  [
    "systemd",
    "init",
    "launchd",
    "system",
    "kernel_task",
    "csrss.exe",
    "wininit.exe",
    "services.exe",
    "lsass.exe",
    "smss.exe",
    "winlogon.exe",
    "csrss",
    "wininit",
    "services",
    "lsass",
    "smss",
    "winlogon",
  ].map((n) => n.toLowerCase())
);

const DESKTOP_SHELL_RE = /app-services-manager-mcp-desktop|spring-boot-mcp-desktop/i;

export interface KillPolicyContext {
  daemonPid: number;
  parentPid?: number;
  currentUser?: string;
  currentUid?: number;
}

export function defaultKillPolicyContext(): KillPolicyContext {
  let currentUser: string | undefined;
  let currentUid: number | undefined;
  try {
    const info = os.userInfo();
    currentUser = info.username;
    currentUid = typeof info.uid === "number" ? info.uid : undefined;
  } catch {
    currentUser = os.userInfo?.()?.username;
  }
  return {
    daemonPid: process.pid,
    parentPid: process.ppid,
    currentUser,
    currentUid,
  };
}

export function evaluateKillPolicy(
  occupant: Pick<PortOccupant, "pid" | "processName" | "commandLine" | "user">,
  ctx: KillPolicyContext = defaultKillPolicyContext()
): { canKill: boolean; denyReason?: string } {
  const pid = occupant.pid;
  if (!pid || pid <= 0) {
    return { canKill: false, denyReason: "无法确定占用进程 PID" };
  }
  if (CRITICAL_PIDS.has(pid)) {
    return { canKill: false, denyReason: `PID ${pid} 是系统关键进程` };
  }
  if (pid === ctx.daemonPid) {
    return { canKill: false, denyReason: "拒绝终止 Daemon 自身" };
  }
  if (ctx.parentPid && pid === ctx.parentPid) {
    return { canKill: false, denyReason: "拒绝终止桌面壳父进程" };
  }
  const name = (occupant.processName ?? "").trim().toLowerCase();
  if (name && CRITICAL_NAMES.has(name)) {
    return { canKill: false, denyReason: `${occupant.processName} 是系统关键进程` };
  }
  const cmd = occupant.commandLine ?? "";
  if (DESKTOP_SHELL_RE.test(name) || DESKTOP_SHELL_RE.test(cmd)) {
    return { canKill: false, denyReason: "拒绝终止桌面壳进程" };
  }
  if (occupant.user && ctx.currentUser) {
    const occUser = occupant.user.toLowerCase();
    const me = ctx.currentUser.toLowerCase();
    if (occUser && occUser !== me && occUser !== `${me.toLowerCase()}`) {
      const occBare = occUser.includes("\\") ? occUser.split("\\").pop() : occUser;
      const meBare = me.includes("\\") ? me.split("\\").pop() : me;
      if (occBare && meBare && occBare !== meBare) {
        return { canKill: false, denyReason: `占用进程属于其他用户（${occupant.user}）` };
      }
    }
  }
  return { canKill: true };
}

function execFileText(
  command: string,
  args: string[],
  timeoutMs = 2500,
  shell = false
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    try {
      execFile(
        command,
        args,
        { timeout: timeoutMs, windowsHide: true, encoding: "utf8", shell, maxBuffer: 2 * 1024 * 1024 },
        (err, stdout, stderr) => {
          const code = err ? 1 : 0;
          resolve({
            stdout: typeof stdout === "string" ? stdout : "",
            stderr: typeof stderr === "string" ? stderr : "",
            code,
          });
        }
      );
    } catch {
      resolve({ stdout: "", stderr: "", code: 1 });
    }
  });
}

async function readProcCmdline(pid: number): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(`/proc/${pid}/cmdline`, "utf8");
    return raw.replace(/\0/g, " ").trim() || undefined;
  } catch {
    return undefined;
  }
}

async function readProcStatus(pid: number): Promise<{ name?: string; uid?: number; userHint?: string }> {
  try {
    const raw = await fs.readFile(`/proc/${pid}/status`, "utf8");
    const name = /^Name:\s*(.+)$/m.exec(raw)?.[1]?.trim();
    const uidLine = /^Uid:\s+(\d+)/m.exec(raw);
    const uid = uidLine ? Number.parseInt(uidLine[1], 10) : undefined;
    return { name, uid };
  } catch {
    return {};
  }
}

function parseSsPid(stdout: string): number | undefined {
  const m = /pid=(\d+)/.exec(stdout);
  if (!m) return undefined;
  const pid = Number.parseInt(m[1], 10);
  return Number.isFinite(pid) && pid > 0 ? pid : undefined;
}

function parseLsofPid(stdout: string): { pid?: number; processName?: string; user?: string } {
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("COMMAND")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const processName = parts[0];
    const pid = Number.parseInt(parts[1], 10);
    const user = parts[2];
    if (Number.isFinite(pid) && pid > 0) return { pid, processName, user };
  }
  return {};
}

function parseNetstatPid(stdout: string, port: number): number | undefined {
  const needle = `:${port}`;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (!/LISTEN/i.test(line)) continue;
    if (!line.includes(needle)) continue;
    // Avoid matching :80 when looking for :8080 by checking token boundaries.
    const local = line.split(/\s+/).find((t) => t.includes(needle));
    if (!local) continue;
    const hostPort = local.split(":").pop();
    if (hostPort !== String(port) && !local.endsWith(`:${port}`)) continue;
    const pidToken = line.split(/\s+/).pop();
    const pid = Number.parseInt(pidToken ?? "", 10);
    if (Number.isFinite(pid) && pid > 0) return pid;
  }
  return undefined;
}

async function windowsProcessInfo(pid: number): Promise<{ processName?: string; commandLine?: string; user?: string }> {
  const ps = await execFileText(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object Name,CommandLine | ConvertTo-Json -Compress`,
    ],
    4000
  );
  if (ps.stdout.trim()) {
    try {
      const parsed = JSON.parse(ps.stdout.trim()) as { Name?: string; CommandLine?: string };
      const owner = await execFileText(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").GetOwner() | ConvertTo-Json -Compress`,
        ],
        4000
      );
      let user: string | undefined;
      try {
        const ow = JSON.parse(owner.stdout.trim() || "{}") as { User?: string; Domain?: string };
        if (ow.User) user = ow.Domain ? `${ow.Domain}\\${ow.User}` : ow.User;
      } catch {
        // ignore
      }
      return { processName: parsed.Name, commandLine: parsed.CommandLine, user };
    } catch {
      // fall through
    }
  }
  const tl = await execFileText("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
  const first = tl.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  if (first) {
    const cols = first.split(",").map((c) => c.replace(/^"|"$/g, ""));
    return { processName: cols[0] };
  }
  return {};
}

async function posixPs(pid: number): Promise<{ processName?: string; commandLine?: string; user?: string }> {
  const res = await execFileText("ps", ["-p", String(pid), "-o", "user=,comm=,args="]);
  const line = res.stdout.trim();
  if (!line) return {};
  const parts = line.split(/\s+/);
  const user = parts[0];
  const processName = parts[1];
  const commandLine = parts.slice(2).join(" ") || undefined;
  return { user, processName, commandLine };
}

async function diagnoseLinux(port: number): Promise<Partial<PortOccupant>> {
  const ss = await execFileText("ss", ["-lptn", `sport = :${port}`]);
  let pid = parseSsPid(ss.stdout);
  let processName: string | undefined;
  let user: string | undefined;
  let commandLine: string | undefined;
  if (!pid) {
    const lsof = await execFileText("lsof", ["-iTCP:" + String(port), "-sTCP:LISTEN", "-n", "-P"]);
    const parsed = parseLsofPid(lsof.stdout);
    pid = parsed.pid;
    processName = parsed.processName;
    user = parsed.user;
  }
  if (pid) {
    const status = await readProcStatus(pid);
    const cmd = await readProcCmdline(pid);
    processName = processName ?? status.name;
    commandLine = cmd;
    if (status.uid != null) {
      try {
        const info = os.userInfo();
        if (info.uid === status.uid) user = user ?? info.username;
        else user = user ?? `uid:${status.uid}`;
      } catch {
        user = user ?? `uid:${status.uid}`;
      }
    }
    if (!commandLine || !user || !processName) {
      const ps = await posixPs(pid);
      processName = processName ?? ps.processName;
      commandLine = commandLine ?? ps.commandLine;
      user = user ?? ps.user;
    }
  }
  return { pid, processName, commandLine, user };
}

async function diagnoseDarwin(port: number): Promise<Partial<PortOccupant>> {
  const lsof = await execFileText("lsof", ["-iTCP:" + String(port), "-sTCP:LISTEN", "-n", "-P"]);
  const parsed = parseLsofPid(lsof.stdout);
  if (!parsed.pid) return {};
  const ps = await posixPs(parsed.pid);
  return {
    pid: parsed.pid,
    processName: ps.processName ?? parsed.processName,
    commandLine: ps.commandLine,
    user: ps.user ?? parsed.user,
  };
}

async function diagnoseWindows(port: number): Promise<Partial<PortOccupant>> {
  const psConn = await execFileText(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess`,
    ],
    4000
  );
  let pid = Number.parseInt(psConn.stdout.trim().split(/\s+/)[0] ?? "", 10);
  if (!Number.isFinite(pid) || pid <= 0) {
    const ns = await execFileText("netstat", ["-ano", "-p", "TCP"]);
    pid = parseNetstatPid(ns.stdout, port) ?? 0;
  }
  if (!pid) return {};
  const info = await windowsProcessInfo(pid);
  return { pid, ...info };
}

export async function listeningProcess(port: number, host = "127.0.0.1"): Promise<{ pid?: number } | undefined> {
  if (!await checkPortListening(port, host)) return undefined;
  let candidates: Array<number | undefined>;
  if (process.platform === "win32") {
    const table = await execFileText("netstat", ["-ano"]);
    candidates = table.stdout.split(/\r?\n/)
      .filter(line => /LISTEN/i.test(line) && line.trim().split(/\s+/)[1]?.endsWith(":" + port))
      .map(line => parseNetstatPid(line, port));
  } else {
    const table = process.platform === "linux" ? await execFileText("ss", ["-H", "-ltnp", `sport = :${port}`]) : undefined;
    if (table?.code === 0 && table.stdout.trim()) {
      candidates = table.stdout.trim().split(/\r?\n/).flatMap(line => {
        const matches = [...line.matchAll(/pid=(\d+)/g)];
        return matches.length ? matches.map(match => Number(match[1])) : [undefined];
      });
    } else {
      const table = await execFileText("lsof", ["-t", "-nP", "-iTCP:" + port, "-sTCP:LISTEN"]);
      candidates = table.stdout.trim().split(/\s+/).map(Number);
    }
  }
  const pid = candidates[0];
  return { pid: pid && candidates.every(candidate => candidate === pid) ? pid : undefined };
}

export async function diagnosePort(
  port: number,
  ctx: KillPolicyContext = defaultKillPolicyContext()
): Promise<PortOccupant | undefined> {
  if (!Number.isFinite(port) || port <= 0) return undefined;
  const listening = await checkPortListening(port);
  if (!listening) return undefined;

  let partial: Partial<PortOccupant> = {};
  if (process.platform === "win32") partial = await diagnoseWindows(port);
  else if (process.platform === "darwin") partial = await diagnoseDarwin(port);
  else partial = await diagnoseLinux(port);

  const occupant: PortOccupant = {
    port,
    pid: partial.pid,
    processName: partial.processName,
    commandLine: partial.commandLine ? partial.commandLine.slice(0, 400) : undefined,
    user: partial.user,
    canKill: false,
  };
  const policy = evaluateKillPolicy(occupant, ctx);
  occupant.canKill = policy.canKill;
  occupant.denyReason = policy.denyReason;
  return occupant;
}

export async function releasePort(options: {
  port: number;
  pid: number;
  confirm: boolean;
  ctx?: KillPolicyContext;
}): Promise<{ ok: boolean; message: string; occupant?: PortOccupant }> {
  const ctx = options.ctx ?? defaultKillPolicyContext();
  const occupant = await diagnosePort(options.port, ctx);
  if (!occupant) {
    return { ok: true, message: `端口 ${options.port} 已空闲` };
  }
  if (!options.confirm) {
    return { ok: false, message: "释放端口需要显式确认（confirm=true）", occupant };
  }
  if (!occupant.pid || occupant.pid !== options.pid) {
    return {
      ok: false,
      message: `确认 PID ${options.pid} 与当前占用 PID ${occupant.pid ?? "未知"} 不一致`,
      occupant,
    };
  }
  if (!occupant.canKill) {
    return {
      ok: false,
      message: occupant.denyReason ?? "该进程受白名单保护，禁止终止",
      occupant,
    };
  }
  await killProcessTree(occupant.pid);
  const idle = await waitForPortIdle(options.port);
  if (!idle) {
    return {
      ok: false,
      message: `已向 PID ${occupant.pid} 发送终止信号，但端口 ${options.port} 仍被占用`,
      occupant: (await diagnosePort(options.port, ctx)) ?? occupant,
    };
  }
  return { ok: true, message: `已终止 PID ${occupant.pid}，端口 ${options.port} 已释放`, occupant };
}

export { parseSsPid, parseLsofPid, parseNetstatPid };

export async function listenerBelongsTo(managed: number, listener: number): Promise<boolean | undefined> {
  if (managed === listener) return true;
  const win = process.platform === "win32";
  const table = win
    ? await execFileText("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId | ForEach-Object { Write-Output ('{0} {1}' -f $_.ProcessId, $_.ParentProcessId) }"], 10000)
    : await execFileText("ps", ["-eo", "pid=,ppid="]);
  if (table.code !== 0) return undefined;
  return belongsToProcessTree(managed, listener, table.stdout);
}

export function belongsToProcessTree(managed: number, listener: number, processTable: string): boolean | undefined {
  if (managed === listener) return true;
  const parents = new Map<number, number>();
  for (const line of processTable.split(/\r?\n/)) {
    const pair = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (pair) parents.set(Number(pair[1]), Number(pair[2]));
  }
  const seen = new Set<number>();
  let pid = listener;
  while (pid > 1 && !seen.has(pid)) {
    seen.add(pid);
    const parent = parents.get(pid);
    if (parent === undefined) return undefined;
    if (parent === managed) return true;
    pid = parent;
  }
  return pid <= 1 ? false : undefined;
}
