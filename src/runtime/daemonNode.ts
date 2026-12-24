import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getAppEnv, resolveStateDir } from "./appPaths.js";

function *installedNodes(): Generator<string> {
  const windows = process.platform === "win32";
  const exe = windows ? "node.exe" : "node";
  const suffix = windows ? exe : "bin/node";
  yield path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../asm-runtime", exe);
  yield process.execPath;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (path.isAbsolute(dir)) yield path.join(dir, exe);
  }
  if (process.env.NVM_SYMLINK) yield path.join(process.env.NVM_SYMLINK, exe);
  const home = os.homedir();
  const dirs: Array<[string | undefined, string]> = [
    [path.join(resolveStateDir(), "runtimes/node"), suffix],
    [process.env.NVM_HOME, suffix],
    [path.join(process.env.NVM_DIR || path.join(home, ".nvm"), "versions/node"), suffix],
    [process.env.APPDATA && path.join(process.env.APPDATA, "nvm"), suffix],
    [path.join(process.env.VOLTA_HOME || path.join(home, ".volta"), "tools/image/node"), suffix],
    [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Volta/tools/image/node"), suffix],
  ];
  for (const root of [process.env.FNM_DIR, path.join(home, ".fnm"), path.join(home, ".local/share/fnm"),
    process.env.APPDATA && path.join(process.env.APPDATA, "fnm")]) {
    if (root) dirs.push([path.join(root, "node-versions"), path.join("installation", suffix)]);
  }
  for (const [dir, tail] of dirs) {
    if (!dir || !path.isAbsolute(dir)) continue;
    let versions: string[];
    try { versions = fs.readdirSync(dir); } catch { continue; }
    for (const version of versions.sort().reverse()) yield path.join(dir, version, tail);
  }
}

export function resolveDaemonNode(): string {
  const custom = getAppEnv("NODE");
  const seen = new Set<string>();
  const deadline = Date.now() + 8000;
  let reason = "未找到可执行文件";
  for (const candidate of custom ? [custom] : installedNodes()) {
    if (!path.isAbsolute(candidate) || Date.now() >= deadline) continue;
    let real: string;
    try { real = fs.realpathSync.native(candidate); } catch { continue; }
    const key = process.platform === "win32" ? real.toLowerCase() : real;
    if (seen.has(key)) continue;
    seen.add(key);
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    const probe = spawnSync(real, ["-p", "JSON.stringify([process.version,process.execPath])"], {
      encoding: "utf8", timeout: Math.max(1, Math.min(2000, deadline - Date.now())), windowsHide: true, env, maxBuffer: 8192,
    });
    if (probe.status !== 0) {
      reason = (probe.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" ? "版本探测超时" : "无法执行版本探测";
      continue;
    }
    try {
      const [version, actual] = JSON.parse(probe.stdout);
      const match = /^v(\d+)\.\d+\.\d+$/.exec(version);
      if (match && Number(match[1]) >= 20 && path.isAbsolute(actual)) return fs.realpathSync.native(actual);
      reason = match ? `检测到 ${version}，需要 Node.js 20 或更高版本` : "无法识别版本";
    } catch { reason = "无法读取实际版本或路径"; }
  }
  throw new Error(`${custom ? "指定的后台 Node.js 无效" : "未找到兼容的后台 Node.js"}（${reason}）。请将 APP_SERVICES_MCP_NODE 指向 Node.js 20 或更高版本的绝对路径，或清除该变量和 SPRING_MCP_NODE 后重新启动以恢复自动选择。`);
}
