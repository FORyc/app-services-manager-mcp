import fs from "node:fs/promises";
import path from "node:path";
import type { DiscoveredService } from "../types.js";
import { SCAN_MAX_FILES } from "./scanLimits.js";

const SKIP_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".idea",
  ".vscode",
  "vendor",
  "node_modules",
  "dist",
  "build",
  "target",
  ".venv",
  "venv",
]);

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readText(p: string): Promise<string> {
  try {
    return await fs.readFile(p, "utf8");
  } catch {
    return "";
  }
}

function toPosixRelative(from: string, to: string): string {
  const rel = path.relative(from, to);
  if (!rel || rel === "") return ".";
  return rel.split(path.sep).join("/");
}

function parseModuleName(goMod: string): string | undefined {
  const m = /^module\s+(\S+)/m.exec(goMod);
  return m?.[1]?.trim();
}

function lastPathSeg(mod: string | undefined, fallback: string): string {
  if (!mod) return fallback;
  const segs = mod.replace(/\\/g, "/").split("/").filter(Boolean);
  return segs[segs.length - 1] || fallback;
}

function extractPort(text: string, fallback: number): number {
  const patterns = [
    /ListenAndServe(?:TLS)?\s*\(\s*"(?:[^"]*:)?(\d{2,5})"/i,
    /(?:--port(?:=|\s+)|PORT\s*=\s*['"]?)(\d{2,5})/i,
    /(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const p = Number.parseInt(m[1], 10);
    if (p > 0 && p <= 65535) return p;
  }
  return fallback;
}

async function walkGoModDirs(projectRoot: string, maxDepth = 4): Promise<string[]> {
  const found: string[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: projectRoot, depth: 0 }];
  const seen = new Set<string>();
  while (queue.length) {
    if (seen.size >= SCAN_MAX_FILES) break;
    const { dir, depth } = queue.shift()!;
    const real = path.resolve(dir);
    if (seen.has(real)) continue;
    seen.add(real);
    if (await fileExists(path.join(real, "go.mod"))) found.push(real);
    if (depth >= maxDepth) continue;
    let entries: import("node:fs").Dirent[] = [];
    try {
      entries = await fs.readdir(real, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
      queue.push({ dir: path.join(real, e.name), depth: depth + 1 });
    }
  }
  return found;
}

async function listCmdServices(modDir: string): Promise<string[]> {
  const cmdRoot = path.join(modDir, "cmd");
  if (!(await fileExists(cmdRoot))) return [];
  let entries: import("node:fs").Dirent[] = [];
  try {
    entries = await fs.readdir(cmdRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (await fileExists(path.join(cmdRoot, e.name, "main.go"))) names.push(e.name);
  }
  return names;
}

function uniqueServiceName(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let i = 2;
  while (used.has(`${base}-${i}`)) i += 1;
  const name = `${base}-${i}`;
  used.add(name);
  return name;
}

export async function discoverGoServices(projectRoot: string): Promise<DiscoveredService[]> {
  const root = path.resolve(projectRoot);
  const modDirs = await walkGoModDirs(root);
  const used = new Set<string>();
  const services: DiscoveredService[] = [];

  for (const modDir of modDirs) {
    const goMod = await readText(path.join(modDir, "go.mod"));
    const modName = parseModuleName(goMod);
    const cmdNames = await listCmdServices(modDir);

    if (cmdNames.length > 0) {
      for (const cmd of cmdNames) {
        const mainFile = path.join(modDir, "cmd", cmd, "main.go");
        const mainText = await readText(mainFile);
        const port = extractPort(mainText, 8080);
        const name = uniqueServiceName(cmd, used);
        services.push({
          name,
          kind: "go",
          projectRoot: root,
          modulePath: toPosixRelative(root, path.join(modDir, "cmd", cmd)),
          moduleDir: path.join(modDir, "cmd", cmd),
          workingDirectory: modDir,
          buildTool: "go",
          port,
          actuatorBasePath: "/",
          profiles: [],
          configSource: "scan",
          env: { PORT: String(port) },
        });
      }
      continue;
    }

    if (await fileExists(path.join(modDir, "main.go"))) {
      const mainText = await readText(path.join(modDir, "main.go"));
      const port = extractPort(mainText, 8080);
      const name = uniqueServiceName(lastPathSeg(modName, path.basename(modDir)), used);
      services.push({
        name,
        kind: "go",
        projectRoot: root,
        modulePath: toPosixRelative(root, modDir),
        moduleDir: modDir,
        workingDirectory: modDir,
        buildTool: "go",
        port,
        actuatorBasePath: "/",
        profiles: [],
        configSource: "scan",
        env: { PORT: String(port) },
      });
    }
  }

  return services;
}

export function buildGoLaunchArgs(service: DiscoveredService): {
  command: string;
  args: string[];
  cwd: string;
  shell: boolean;
} {
  const isWin = process.platform === "win32";
  const cwd = service.workingDirectory ?? service.moduleDir;
  if (Array.isArray(service.command) && service.command.length > 0) {
    const [cmd, ...args] = service.command;
    return { command: cmd, args, cwd, shell: isWin };
  }
  if (typeof service.command === "string" && service.command.trim()) {
    return { command: service.command, args: [], cwd, shell: true };
  }
  const relFromCwd = path.relative(cwd, service.moduleDir).split(path.sep).join("/");
  const rel = !relFromCwd || relFromCwd === "." ? "." : `./${relFromCwd}`;
  return {
    command: "go",
    args: ["run", rel],
    cwd,
    shell: isWin,
  };
}
