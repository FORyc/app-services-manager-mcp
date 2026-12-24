import { readPom } from "../java/mavenReactorClasspath.js";
import { SCAN_MAX_MODULES } from "../discovery/scanLimits.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { RingLogBuffer } from "./logBuffer.js";
import type { BuildProgress } from "../types.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { limitProcessLines, readProcessLines } from "./processLines.js";
import type { spawn } from "node:child_process";
import type { DiscoveredService, ServiceRuntimeInfo, TargetSelector } from "../types.js";
import type { EffectiveServiceEnv } from "./envManager.js";
import { killProcessTree } from "./processTree.js";

const spawnCommand: typeof spawn = createRequire(import.meta.url)("cross-spawn");
export type BuildAction = "install" | "full_build" | "incremental_build";
export interface BuildRequest extends TargetSelector {
  requestId?: string;
  projectName?: string;
  mode?: "full" | "incremental";
  clean?: boolean;
  skipTests?: boolean;
}
export const buildLabels = { install: "安装", full_build: "全量编译", incremental_build: "增量编译" };

async function exists(file: string, directory = false) {
  const stat = await fs.stat(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
    return undefined;
  });
  return directory ? !!stat?.isDirectory() : !!stat?.isFile();
}

async function manifest(dir: string) {
  const file = path.join(dir, "package.json");
  return await exists(file) ? JSON.parse(await fs.readFile(file, "utf8")) : {};
}

async function nodeWorkspace(service: DiscoveredService) {
  for (const dir of ancestors(service)) {
    if (await exists(path.join(dir, "pnpm-workspace.yaml")) || (await manifest(dir)).workspaces) return dir;
  }
  return service.moduleDir;
}

function* ancestors(service: DiscoveredService) {
  let dir = service.moduleDir;
  while (true) {
    yield dir;
    if (dir === service.projectRoot || path.dirname(dir) === dir || path.relative(service.projectRoot, dir).startsWith("..")) return;
    dir = path.dirname(dir);
  }
}

export async function inspectReadiness(service: DiscoveredService) {
  const local = (name: string, directory = false) => exists(path.join(service.moduleDir, name), directory);
  let missingDependencies = false;
  let needsBuild = false;
  let hasNodeModules: boolean | undefined;
  if (service.kind === "frontend") {
    const pkg = await manifest(service.moduleDir);
    hasNodeModules = await local("node_modules", true)
      || await exists(path.join(await nodeWorkspace(service), "node_modules"), true);
    missingDependencies = !hasNodeModules && !!(Object.keys(pkg.dependencies ?? {}).length || Object.keys(pkg.devDependencies ?? {}).length);
  } else if (service.kind === "go") {
    missingDependencies = await local("go.mod") && !await local("go.sum");
  } else if (service.kind === "python") {
    missingDependencies = service.pythonRuntime !== "system" && service.pythonRuntime !== "poetry"
      && (await local("requirements.txt") || await local("pyproject.toml"))
      && !await local(".venv", true) && !await local("venv", true);
  } else if (service.buildTool === "maven" || service.buildTool === "gradle") {
    const maven = service.buildTool === "maven";
    const classes = maven ? "target/classes" : "build/classes";
    needsBuild = !await local(classes, true);
    if (!needsBuild && service.mainClass) {
      const file = service.mainClass.replaceAll(".", "/") + ".class";
      const dirs = maven ? [classes] : ["java", "kotlin", "groovy", "scala"].map(lang => classes + "/" + lang + "/main");
      needsBuild = !(await Promise.all(dirs.map(dir => local(path.join(dir, file))))).some(Boolean);
    }
  }
  const readinessIssues: NonNullable<ServiceRuntimeInfo["readinessIssues"]> = [];
  if (missingDependencies) readinessIssues.push({ code: "missing_dependencies", label: "缺少依赖", action: "install" });
  if (needsBuild) readinessIssues.push({ code: "needs_build", label: "未编译", action: "full_build" });
  return { missingDependencies, needsBuild, readinessIssues, hasNodeModules };
}

export function readinessCounts(services: Array<{ missingDependencies?: boolean; needsBuild?: boolean }>) {
  return {
    unreadyCount: services.filter(s => s.missingDependencies || s.needsBuild).length,
    missingDepsCount: services.filter(s => s.missingDependencies).length,
    unbuiltCount: services.filter(s => s.needsBuild).length,
  };
}

async function packageManager(service: DiscoveredService) {
  for (const dir of ancestors(service)) {
    const declared = (await manifest(dir)).packageManager?.split("@")[0];
    if (["pnpm", "yarn", "bun", "npm"].includes(declared)) return declared as string;
    for (const [file, pm] of [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lockb", "bun"], ["bun.lock", "bun"], ["package-lock.json", "npm"]]) {
      if (await exists(path.join(dir, file))) return pm;
    }
  }
  return "npm";
}

export interface BuildCommand { bin: string; args: string[]; cwd: string }

export async function resolveBuildCommands(service: DiscoveredService, action: BuildAction, project: boolean,
  options: BuildRequest = {}, effective?: EffectiveServiceEnv): Promise<BuildCommand[]> {
  let cwd = service.moduleDir;
  const cmd = (bin: string, ...args: string[]) => ({ bin, args, cwd });
  const local = (name: string) => exists(path.join(cwd, name));
  const install = action === "install";
  const incremental = action === "incremental_build";
  const win = process.platform === "win32";
  if (service.kind === "frontend") {
    if (incremental) return [];
    if (project) {
      const workspace = await nodeWorkspace(service);
      if (install || (await manifest(workspace)).scripts?.build) cwd = workspace;
    }
    if (!install && !(await manifest(cwd)).scripts?.build) return [];
    if (effective?.preflightErrors.length) throw new Error(effective.preflightErrors.join("；"));
    const manager = await packageManager(service);
    const pm = effective?.packageManager === manager ? effective.packageManagerBin ?? manager : manager;
    return [install ? cmd(pm, "install") : cmd(pm, "run", "build")];
  }
  if (service.kind === "go") {
    if (incremental) return [];
    return [install ? cmd(effective?.goBin ?? "go", "mod", "download") : cmd(effective?.goBin ?? "go", "build", "./...")];
  }
  if (service.kind === "python") {
    if (!install) return [];
    if (await local("uv.lock")) return [cmd(effective?.uvBin ?? "uv", "sync")];
    if (await local("poetry.lock")) return [cmd(effective?.poetryBin ?? "poetry", "install")];
    const env = effective?.env ?? process.env;
    if (await local("pyproject.toml") && (effective?.uvBin || (await Promise.all((env.PATH ?? "").split(path.delimiter).filter(Boolean)
      .map(dir => exists(path.join(dir, win ? "uv.exe" : "uv"))))).some(Boolean))) return [cmd(effective?.uvBin ?? "uv", "sync")];
    const pipArgs = await local("requirements.txt") ? ["-r", "requirements.txt"] : ["-e", "."];
    const python = effective?.pythonBin ?? (win ? "python" : "python3");
    for (const dir of [".venv", "venv"]) {
      const bin = path.join(cwd, dir, win ? "Scripts/python.exe" : "bin/python");
      if (await exists(bin)) return [cmd(bin, "-m", "pip", "install", ...pipArgs)];
    }
    if (service.pythonRuntime === "venv") {
      return [cmd(python, "-m", "venv", ".venv"), cmd(path.join(cwd, ".venv", win ? "Scripts/python.exe" : "bin/python"), "-m", "pip", "install", ...pipArgs)];
    }
    return [cmd(python, "-m", "pip", "install", ...pipArgs)];
  }
  const maven = service.buildTool === "maven";
  if (!maven && service.buildTool !== "gradle") return [];
  const args: string[] = [];
  if (maven) {
    const root = await fs.realpath(service.projectRoot);
    for (const candidate of [...ancestors(service)].reverse()) {
      if (candidate === service.moduleDir) break;
      const pending = [candidate];
      const seen = new Set<string>();
      while (pending.length) {
        const dir = pending.pop()!;
        const real = await fs.realpath(dir).catch(() => undefined);
        if (!real || seen.has(real)) continue;
        const inside = path.relative(root, real);
        if (inside.split(path.sep)[0] === ".." || path.isAbsolute(inside)) continue;
        if (seen.size >= SCAN_MAX_MODULES) throw new Error("Maven 模块数量超出扫描范围");
        seen.add(real);
        const pom = path.join(dir, "pom.xml");
        const document = await readPom(pom);
        const modules = document && Array.from(document.children).find(node => node.localName === "modules");
        for (const module of Array.from(modules?.children ?? [])) {
          if (module.localName !== "module" || !module.textContent?.trim()) continue;
          const child = path.resolve(dir, module.textContent.trim());
          const relative = path.relative(service.projectRoot, child);
          if (relative.split(path.sep)[0] === ".." || path.isAbsolute(relative)) continue;
          pending.push(child);
          if (child === service.moduleDir) cwd = candidate;
        }
        if (cwd === candidate) break;
      }
      if (cwd === candidate) break;
    }
    if (!project && cwd !== service.moduleDir) {
      args.push("-pl", path.relative(cwd, service.moduleDir).split(path.sep).join("/"));
      if (!incremental) args.push("-am");
    }
    if (effective?.mavenSettingsPath) args.push("-s", effective.mavenSettingsPath);
    if (effective?.mavenLocalRepo) args.push("-Dmaven.repo.local=" + effective.mavenLocalRepo);
  } else {
    for (const parent of ancestors(service)) {
      if (await exists(path.join(parent, "settings.gradle")) || await exists(path.join(parent, "settings.gradle.kts"))) {
        if (project) cwd = parent;
        break;
      }
    }
  }
  if (!incremental && options.clean !== false) args.push("clean");
  args.push(maven ? incremental ? "compile" : "install" : incremental ? "classes" : "build");
  if (options.skipTests !== false) args.push(...(maven ? ["-DskipTests"] : ["-x", "test"]));
  const override = maven ? effective?.mavenBin : effective?.gradleBin;
  const wrapper = maven ? win ? "mvnw.cmd" : "mvnw" : win ? "gradlew.bat" : "gradlew";
  for (const dir of ancestors(service)) {
    const file = path.join(dir, wrapper);
    if (await exists(file)) return [cmd(maven ? override ?? file : file, ...args)];
  }
  return [cmd(override ?? (maven ? "mvn" : "gradle"), ...args)];
}

type BuildLog = (line: string, stream: "stdout" | "stderr") => void;
export const buildExecution = new AsyncLocalStorage<{
  kind?: string;
  signal?: AbortSignal;
  setCancellable?: (enabled: boolean) => void;
  progress?: (value: BuildProgress | undefined) => void;
  log?: BuildLog;
}>();

export async function runBuildProcess(command: BuildCommand, env: NodeJS.ProcessEnv, signal?: AbortSignal,
  log?: BuildLog, setCancellable?: (enabled: boolean) => void, timeoutMs?: number) {
  const scope = buildExecution.getStore();
  signal ??= scope?.signal;
  const deadline = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  signal?.throwIfAborted();
  setCancellable ??= scope?.setCancellable;
  log ??= scope?.log;
  const child = spawnCommand(command.bin, command.args, { cwd: command.cwd, env, windowsHide: true,
    detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  const completed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  let killing: Promise<boolean> | undefined;
  const cancel = () => { if (!killing && child.pid && child.exitCode === null && child.signalCode === null) killing = killProcessTree(child.pid); };
  signal?.addEventListener("abort", cancel, { once: true });
  deadline?.addEventListener("abort", cancel, { once: true });
  if (child.pid) setCancellable?.(true);
  const progress: BuildProgress = { phase: "compiling", startedAt: Date.now() };
  const compiling = timeoutMs === undefined && scope?.kind !== "install";
  const report = compiling ? scope?.progress : undefined;
  report?.(progress);
  const safeLines = new RingLogBuffer(1);
  const tail = { stdout: "", stderr: "" };
  let notifiedAt = 0;
  let deferred: NodeJS.Timeout | undefined;
  const notify = () => {
    clearTimeout(deferred);
    deferred = undefined;
    notifiedAt = Date.now();
    report?.(progress);
  };
  const quiet = compiling ? setTimeout(() => {
    progress.quiet = true;
    log?.("编译仍在运行，暂时没有新输出", "stdout");
    report?.(progress);
  }, 180_000).unref() : undefined;
  try {
    for (const stream of ["stdout", "stderr"] as const) {
      const pipe = child[stream]!;
      pipe.on("data", () => {
        const resumed = progress.quiet;
        progress.lastOutputAt = Date.now();
        progress.quiet = false;
        quiet?.refresh();
        if (resumed) notify();
        if (report && !deferred) deferred = setTimeout(notify, Math.max(0, 1000 - (Date.now() - notifiedAt))).unref();
      });
      readProcessLines(limitProcessLines(pipe, 16384), line => {
        const safe = safeLines.push(line, stream).message.slice(0, 8192);
        tail[stream] = (tail[stream] + safe + "\n").slice(-32768);
        log?.(safe, stream);
        progress.lastOutput = safe.slice(-256);
      });
    }
    const exitCode = await completed;
    await killing;
    signal?.throwIfAborted();
    deadline?.throwIfAborted();
    return { exitCode, ...tail };
  } finally {
    clearTimeout(quiet);
    clearTimeout(deferred);
    signal?.removeEventListener("abort", cancel);
    deadline?.removeEventListener("abort", cancel);
    setCancellable?.(false);
    report?.(undefined);
  }
}

export async function executeBuildCommand(command: BuildCommand, env: NodeJS.ProcessEnv, signal: AbortSignal,
  log: BuildLog, setCancellable?: (enabled: boolean) => void) {
  const { exitCode } = await runBuildProcess(command, env, signal, log, setCancellable);
  if (exitCode !== 0) throw Object.assign(new Error(command.bin + " 退出码 " + exitCode), { exitCode });
}
