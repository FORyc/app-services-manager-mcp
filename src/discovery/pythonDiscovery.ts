import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BuildTool, DiscoveredService, PythonFramework, PythonRuntime } from "../types.js";
import { SCAN_MAX_FILES } from "./scanLimits.js";

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".idea",
  ".vscode",
  ".venv",
  "venv",
  "env",
  ".env",
  "__pycache__",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".uv",
  "site-packages",
  "node_modules",
  "dist",
  "build",
  "target",
  "__pypackages__",
  ".eggs",
]);

const DEFAULT_PORTS: Record<PythonFramework, number> = {
  fastapi: 8000,
  flask: 5000,
  django: 8000,
  python: 8000,
};

export interface ResolvedPythonRuntime {
  kind: PythonRuntime;
  command: string;
  prefixArgs: string[];
  pythonBin?: string;
  shell: boolean;
}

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

function isWin(): boolean {
  return process.platform === "win32";
}

async function walkPythonRoots(projectRoot: string, maxDepth = 4): Promise<string[]> {
  const roots: string[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: projectRoot, depth: 0 }];
  const seen = new Set<string>();

  while (queue.length) {
    if (seen.size >= SCAN_MAX_FILES) break;
    const { dir, depth } = queue.shift()!;
    const real = path.resolve(dir);
    if (seen.has(real)) continue;
    seen.add(real);
    if (await isPythonProjectDir(real)) roots.push(real);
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
  return roots;
}

export async function isPythonProjectDir(dir: string): Promise<boolean> {
  const markers = ["pyproject.toml", "requirements.txt", "requirements-dev.txt", "manage.py", "Pipfile"];
  for (const m of markers) {
    if (await fileExists(path.join(dir, m))) return true;
  }
  return false;
}

function parsePyprojectName(toml: string): string | undefined {
  const m =
    /\[project\][\s\S]*?^name\s*=\s*["']([^"']+)["']/m.exec(toml) ??
    /\[tool\.poetry\][\s\S]*?^name\s*=\s*["']([^"']+)["']/m.exec(toml);
  return m?.[1]?.trim();
}

function detectFramework(depsText: string, hasManagePy: boolean): PythonFramework {
  const t = depsText.toLowerCase();
  if (hasManagePy || /\bdjango\b/.test(t)) return "django";
  if (/\bfastapi\b/.test(t) || /\buvicorn\b/.test(t)) return "fastapi";
  if (/\bflask\b/.test(t)) return "flask";
  return "python";
}

function extractPort(text: string, fallback: number): number {
  const m =
    /(?:--port(?:=|\s+)|-p\s+|PORT\s*=\s*['"]?|0\.0\.0\.0:|127\.0\.0\.1:|localhost:)(\d{2,5})/i.exec(
      text
    );
  if (m) {
    const p = Number.parseInt(m[1], 10);
    if (p > 0 && p <= 65535) return p;
  }
  return fallback;
}

async function gatherDepText(dir: string): Promise<string> {
  const parts: string[] = [];
  for (const f of ["pyproject.toml", "requirements.txt", "requirements-dev.txt", "Pipfile"]) {
    const t = await readText(path.join(dir, f));
    if (t) parts.push(t);
  }
  return parts.join("\n");
}

async function detectFastApiApp(dir: string): Promise<string> {
  const candidates = ["app.main:app", "main:app", "app:app", "api.main:app"];
  for (const rel of ["app/main.py", "main.py", "app.py", "api/main.py"]) {
    const full = path.join(dir, rel);
    if (!(await fileExists(full))) continue;
    const text = await readText(full);
    if (/FastAPI\s*\(/.test(text) || /\bapp\s*=\s*FastAPI/.test(text)) {
      const mod = rel.replace(/\.py$/, "").split(/[/\\]/).join(".");
      if (/\bapp\s*=/.test(text)) return `${mod}:app`;
    }
  }
  return candidates[0];
}

async function detectFlaskApp(dir: string): Promise<string> {
  for (const rel of ["app.py", "wsgi.py", "application.py", "main.py"]) {
    if (await fileExists(path.join(dir, rel))) return rel;
  }
  return "app.py";
}

async function which(names: string[]): Promise<string | undefined> {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (await fileExists(full)) return full;
    }
  }
  return undefined;
}

async function venvPython(moduleDir: string): Promise<string | undefined> {
  const candidates = isWin()
    ? [
        path.join(moduleDir, ".venv", "Scripts", "python.exe"),
        path.join(moduleDir, "venv", "Scripts", "python.exe"),
      ]
    : [
        path.join(moduleDir, ".venv", "bin", "python"),
        path.join(moduleDir, "venv", "bin", "python"),
        path.join(moduleDir, ".venv", "bin", "python3"),
        path.join(moduleDir, "venv", "bin", "python3"),
      ];
  for (const c of candidates) {
    if (await fileExists(c)) return c;
  }
  return undefined;
}

export async function resolvePythonRuntime(moduleDir: string): Promise<ResolvedPythonRuntime> {
  const uvLock = await fileExists(path.join(moduleDir, "uv.lock"));
  const uvBin = await which(isWin() ? ["uv.exe", "uv.cmd", "uv"] : ["uv"]);
  if (uvLock && uvBin) {
    return { kind: "uv", command: uvBin, prefixArgs: ["run"], shell: isWin() };
  }

  const venv = await venvPython(moduleDir);
  if (venv) {
    return { kind: "venv", command: venv, prefixArgs: [], pythonBin: venv, shell: false };
  }

  const poetryLock = await fileExists(path.join(moduleDir, "poetry.lock"));
  const pyproject = await readText(path.join(moduleDir, "pyproject.toml"));
  const hasPoetry = poetryLock || /\[tool\.poetry\]/.test(pyproject);
  const poetryBin = await which(isWin() ? ["poetry.exe", "poetry.cmd", "poetry"] : ["poetry"]);
  if (hasPoetry && poetryBin) {
    return { kind: "poetry", command: poetryBin, prefixArgs: ["run"], shell: isWin() };
  }

  const py =
    (await which(isWin() ? ["python.exe", "python"] : ["python3", "python"])) ||
    (isWin() ? "python" : "python3");
  return { kind: "system", command: py, prefixArgs: [], pythonBin: py, shell: isWin() };
}

async function probeBin(bin: string, args: string[]): Promise<string> {
  try {
    const r = await execFileAsync(bin, args, { timeout: 2500, windowsHide: true, maxBuffer: 64 * 1024 });
    return String(r.stdout || r.stderr || "").trim();
  } catch {
    return "";
  }
}

export async function pythonBinAvailable(): Promise<boolean> {
  const rt = await resolvePythonRuntime(process.cwd());
  const out = await probeBin(rt.command, rt.kind === "uv" ? ["--version"] : ["--version"]);
  return Boolean(out);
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

export async function discoverPythonServices(projectRoot: string): Promise<DiscoveredService[]> {
  const root = path.resolve(projectRoot);
  const dirs = await walkPythonRoots(root);
  const used = new Set<string>();
  const services: DiscoveredService[] = [];

  for (const dir of dirs) {
    const pyproject = await readText(path.join(dir, "pyproject.toml"));
    const deps = await gatherDepText(dir);
    const hasManage = await fileExists(path.join(dir, "manage.py"));
    const framework = detectFramework(deps + "\n" + pyproject, hasManage);
    const envText = (await readText(path.join(dir, ".env"))) + "\n" + (await readText(path.join(dir, ".flaskenv")));
    const port = extractPort(deps + "\n" + envText + "\n" + pyproject, DEFAULT_PORTS[framework]);
    const runtime = await resolvePythonRuntime(dir);
    const pkgName = parsePyprojectName(pyproject);
    const folder = path.basename(dir);
    const name = uniqueServiceName(pkgName || folder || "python-app", used);
    const buildTool: BuildTool =
      runtime.kind === "uv" ? "uv" : runtime.kind === "poetry" ? "poetry" : "pip";

    services.push({
      name,
      kind: "python",
      projectRoot: root,
      modulePath: toPosixRelative(root, dir),
      moduleDir: dir,
      buildTool,
      port,
      actuatorBasePath: "/",
      profiles: [],
      configSource: "scan",
      pythonFramework: framework,
      pythonRuntime: runtime.kind,
      env: { PORT: String(port) },
    });
  }

  return services;
}

function withPythonRunner(runtime: ResolvedPythonRuntime, pythonArgs: string[]): string[] {
  if (runtime.kind === "uv" || runtime.kind === "poetry") {
    return [...runtime.prefixArgs, "python", ...pythonArgs];
  }
  return [...runtime.prefixArgs, ...pythonArgs];
}

export async function buildPythonLaunchArgs(
  service: DiscoveredService
): Promise<{
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  shell: boolean;
  runtimeKind: PythonRuntime;
}> {
  const dir = service.moduleDir;
  const runtime = await resolvePythonRuntime(dir);
  const port = service.port;
  const framework = service.pythonFramework ?? "python";
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(service.env ?? {}),
    PORT: String(port),
  };

  if (framework === "django" || (await fileExists(path.join(dir, "manage.py")))) {
    return {
      command: runtime.command,
      args: withPythonRunner(runtime, ["manage.py", "runserver", `127.0.0.1:${port}`]),
      cwd: dir,
      env,
      shell: runtime.shell,
      runtimeKind: runtime.kind,
    };
  }

  if (framework === "fastapi") {
    const app = await detectFastApiApp(dir);
    return {
      command: runtime.command,
      args: withPythonRunner(runtime, ["-m", "uvicorn", app, "--host", "127.0.0.1", "--port", String(port)]),
      cwd: dir,
      env,
      shell: runtime.shell,
      runtimeKind: runtime.kind,
    };
  }

  if (framework === "flask") {
    const flaskApp = await detectFlaskApp(dir);
    env.FLASK_APP = flaskApp;
    env.FLASK_RUN_PORT = String(port);
    env.FLASK_RUN_HOST = "127.0.0.1";
    return {
      command: runtime.command,
      args: withPythonRunner(runtime, ["-m", "flask", "run", "--host", "127.0.0.1", "--port", String(port)]),
      cwd: dir,
      env,
      shell: runtime.shell,
      runtimeKind: runtime.kind,
    };
  }

  const script = (await fileExists(path.join(dir, "main.py")))
    ? "main.py"
    : (await fileExists(path.join(dir, "app.py")))
      ? "app.py"
      : "main.py";
  return {
    command: runtime.command,
    args: withPythonRunner(runtime, [script]),
    cwd: dir,
    env,
    shell: runtime.shell,
    runtimeKind: runtime.kind,
  };
}
