import fs from "node:fs";
import fsp from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { execFile, type spawn } from "node:child_process";
import { promisify } from "node:util";
import type {
  DetectedBuildTool,
  DetectedJdk,
  DetectedGo,
  DetectedNode,
  DetectedPackageManager,
  DetectedPython,
  DiscoveredService,
  EffectiveProjectConfigSummary,
  EnvConfigFile,
  EnvHealthStatus,
  EnvInstallJob,
  EnvInventory,
  EnvMirrorConfig,
  PackageManager,
  ProjectEnvDiagnostic,
  RuntimeOverride,
  RuntimeSource,
} from "../types.js";

const spawnCommand: typeof spawn = createRequire(import.meta.url)("cross-spawn");
const execFileAsync = promisify(execFile);

export const MIRROR_PRESETS: Record<"official" | "china", EnvMirrorConfig> = {
  official: {
    preset: "official",
    adoptiumBaseUrl: "https://api.adoptium.net/v3",
    mavenBaseUrl: "https://archive.apache.org/dist/maven/maven-3",
    nodeBaseUrl: "https://nodejs.org/dist",
    npmRegistry: "https://registry.npmjs.org",
  },
  china: {
    preset: "china",
    adoptiumBaseUrl: "https://mirrors.tuna.tsinghua.edu.cn/Adoptium",
    mavenBaseUrl: "https://mirrors.aliyun.com/apache/maven/maven-3",
    nodeBaseUrl: "https://npmmirror.com/mirrors/node",
    npmRegistry: "https://registry.npmmirror.com",
  },
};

function defaultEnvConfig(): EnvConfigFile {
  return {
    mirrors: { ...MIRROR_PRESETS.official },
    defaults: {},
    projects: {},
    services: {},
  };
}

function isWin(): boolean {
  return process.platform === "win32";
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

async function safeRealpath(p: string): Promise<string> {
  try {
    return await fsp.realpath(p);
  } catch {
    return path.resolve(p);
  }
}
/**
 * Resolve a custom dependency config path (settings.xml, init.gradle, .npmrc, local repo, etc.).
 * Supports absolute paths, ~/... home-relative paths, and paths relative to projectRoot.
 */
export function resolveConfigPath(rawPath: string | undefined, projectRoot: string): string | undefined {
  if (!rawPath) return undefined;
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;
  let expanded = trimmed;
  if (expanded === "~" || expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(os.homedir(), expanded.slice(1));
  }
  if (path.isAbsolute(expanded)) {
    return path.normalize(expanded);
  }
  return path.resolve(projectRoot, expanded);
}

function normalizeVer(v: string): string {
  return v.trim().replace(/^v/i, "");
}

export function matchJdkByVersion(jdks: DetectedJdk[], requested: string): DetectedJdk | undefined {
  const target = normalizeVer(requested);
  if (!target) return undefined;
  const exact = jdks.find((j) => normalizeVer(j.version) === target);
  if (exact) return exact;
  const prefix = jdks.find((j) => normalizeVer(j.version).startsWith(target + "."));
  if (prefix) return prefix;
  const reqMajor = parseMajorVersion(target);
  if (reqMajor) {
    return jdks.find((j) => j.major === reqMajor);
  }
  return undefined;
}

export function matchBuildToolByVersion(
  tools: DetectedBuildTool[],
  requested: string
): DetectedBuildTool | undefined {
  const target = normalizeVer(requested);
  if (!target) return undefined;
  const exact = tools.find((t) => normalizeVer(t.version) === target);
  if (exact) return exact;
  const prefix = tools.find((t) => normalizeVer(t.version).startsWith(target + "."));
  if (prefix) return prefix;
  const reqMajor = parseMajorVersion(target);
  if (reqMajor) {
    return tools.find((t) => parseMajorVersion(t.version) === reqMajor);
  }
  return undefined;
}

export function matchNodeByVersion(nodes: DetectedNode[], requested: string): DetectedNode | undefined {
  const target = normalizeVer(requested);
  if (!target) return undefined;
  const exact = nodes.find((n) => normalizeVer(n.version) === target);
  if (exact) return exact;
  const prefix = nodes.find((n) => normalizeVer(n.version).startsWith(target + "."));
  if (prefix) return prefix;
  const reqMajor = parseMajorVersion(target);
  if (reqMajor) {
    return nodes.find((n) => n.major === reqMajor);
  }
  return undefined;
}


async function execCapture(
  bin: string,
  args: string[],
  timeoutMs = 3500
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = spawnCommand(bin, args, { timeout: timeoutMs, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const output = { stdout: "", stderr: "" };
    for (const stream of ["stdout","stderr"] as const) {
      child[stream]!.setEncoding("utf8").on("data", chunk => {
        output[stream] = (output[stream] + chunk).slice(-512 * 1024);
      });
    }
    child.on("error", () => resolve({ ok: false, ...output }));
    child.on("close", code => resolve({ ok: code === 0, ...output }));
  });
}

async function findOnPath(names: string[]): Promise<string[]> {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const found: string[] = [];
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (await pathExists(full)) {
        found.push(full);
      }
    }
  }
  return found;
}

export function parseJavaVersionOutput(text: string): { version: string; major: number; vendor: string } | null {
  const verMatch = /version\s+"([^"]+)"/i.exec(text) ?? /openjdk\s+([0-9][0-9._+-]*)/i.exec(text);
  if (!verMatch) return null;
  const version = verMatch[1].trim();
  let major = 0;
  if (version.startsWith("1.")) {
    const m = /^1\.(\d+)/.exec(version);
    major = m ? Number.parseInt(m[1], 10) : 8;
  } else {
    const m = /^(\d+)/.exec(version);
    major = m ? Number.parseInt(m[1], 10) : 0;
  }
  if (!major) return null;

  let vendor = "OpenJDK";
  if (/temurin|adoptium/i.test(text)) vendor = "Eclipse Temurin";
  else if (/corretto/i.test(text)) vendor = "Amazon Corretto";
  else if (/zulu/i.test(text)) vendor = "Azul Zulu";
  else if (/microsoft/i.test(text)) vendor = "Microsoft Build of OpenJDK";
  else if (/graalvm/i.test(text)) vendor = "GraalVM";
  else if (/oracle|java\(tm\)/i.test(text)) vendor = "Oracle JDK";
  else if (/liberica|bellsoft/i.test(text)) vendor = "BellSoft Liberica";

  return { version, major, vendor };
}

export function parseMajorVersion(raw?: string): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/^v/i, "");
  if (/^1\.(\d+)/.test(cleaned)) {
    return Number.parseInt(/^1\.(\d+)/.exec(cleaned)![1], 10);
  }
  const m = /(\d+)/.exec(cleaned);
  return m ? Number.parseInt(m[1], 10) : undefined;
}

export async function extractJavaRequirement(
  projectRoot: string,
  moduleDir?: string
): Promise<{ requiredJavaVersion?: string; buildTool?: "maven" | "gradle"; hasWrapper: boolean }> {
  const dirsToCheck = moduleDir && path.resolve(moduleDir) !== path.resolve(projectRoot)
    ? [moduleDir, projectRoot]
    : [projectRoot];

  let requiredJavaVersion: string | undefined;
  let buildTool: "maven" | "gradle" | undefined;

  for (const dir of dirsToCheck) {
    const pomPath = path.join(dir, "pom.xml");
    if (await pathExists(pomPath)) {
      buildTool = buildTool ?? "maven";
      if (!requiredJavaVersion) {
        try {
          const xml = await fsp.readFile(pomPath, "utf8");
          const m =
            /<java\.version>\s*([^<\s]+)\s*<\/java\.version>/i.exec(xml) ??
            /<maven\.compiler\.release>\s*([^<\s]+)\s*<\/maven\.compiler\.release>/i.exec(xml) ??
            /<maven\.compiler\.source>\s*([^<\s]+)\s*<\/maven\.compiler\.source>/i.exec(xml);
          if (m && !m[1].includes("${")) {
            requiredJavaVersion = m[1].trim();
          }
        } catch {
          // ignore
        }
      }
    }

    for (const gf of ["build.gradle", "build.gradle.kts"]) {
      const gp = path.join(dir, gf);
      if (await pathExists(gp)) {
        buildTool = buildTool ?? "gradle";
        if (!requiredJavaVersion) {
          try {
            const text = await fsp.readFile(gp, "utf8");
            const m =
              /JavaLanguageVersion\.of\(\s*(\d+)\s*\)/i.exec(text) ??
              /sourceCompatibility\s*=\s*(?:JavaVersion\.VERSION_)?['"]?(\d+(?:_\d+|\.\d+)?)['"]?/i.exec(text) ??
              /jvmToolchain\(\s*(\d+)\s*\)/i.exec(text);
            if (m) {
              requiredJavaVersion = m[1].replace("_", ".");
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }

  const wrapperFile =
    buildTool === "gradle"
      ? isWin() ? "gradlew.bat" : "gradlew"
      : isWin() ? "mvnw.cmd" : "mvnw";
  const hasWrapper =
    (await pathExists(path.join(projectRoot, wrapperFile))) ||
    (moduleDir ? await pathExists(path.join(moduleDir, wrapperFile)) : false);

  return { requiredJavaVersion, buildTool, hasWrapper };
}

export async function extractFrontendRequirement(
  projectRoot: string,
  moduleDir?: string
): Promise<{
  requiredNodeVersion?: string;
  packageManager: PackageManager;
  hasNodeModules: boolean;
}> {
  const targetDir = moduleDir ?? projectRoot;
  const dirs = path.resolve(targetDir) !== path.resolve(projectRoot)
    ? [targetDir, projectRoot]
    : [projectRoot];

  let requiredNodeVersion: string | undefined;
  let packageManager: PackageManager | undefined;

  for (const dir of dirs) {
    if (!requiredNodeVersion) {
      for (const vf of [".nvmrc", ".node-version"]) {
        const vp = path.join(dir, vf);
        if (await pathExists(vp)) {
          try {
            const txt = (await fsp.readFile(vp, "utf8")).trim().split(/\r?\n/)[0]?.trim();
            if (txt) {
              requiredNodeVersion = txt;
              break;
            }
          } catch {
            // ignore
          }
        }
      }
    }

    const pkgPath = path.join(dir, "package.json");
    if (await pathExists(pkgPath)) {
      try {
        const pkg = JSON.parse(await fsp.readFile(pkgPath, "utf8")) as {
          packageManager?: string;
          engines?: { node?: string };
        };
        if (!requiredNodeVersion && pkg.engines?.node) {
          requiredNodeVersion = String(pkg.engines.node).trim();
        }
        if (!packageManager && typeof pkg.packageManager === "string") {
          const pmName = pkg.packageManager.split("@")[0]?.trim().toLowerCase();
          if (pmName === "pnpm" || pmName === "yarn" || pmName === "npm" || pmName === "bun") {
            packageManager = pmName;
          }
        }
      } catch {
        // ignore
      }
    }

    if (!packageManager) {
      if (await pathExists(path.join(dir, "pnpm-lock.yaml"))) packageManager = "pnpm";
      else if (await pathExists(path.join(dir, "yarn.lock"))) packageManager = "yarn";
      else if (
        (await pathExists(path.join(dir, "bun.lockb"))) ||
        (await pathExists(path.join(dir, "bun.lock")))
      ) {
        packageManager = "bun";
      } else if (await pathExists(path.join(dir, "package-lock.json"))) {
        packageManager = "npm";
      }
    }
  }

  const hasNodeModules =
    (await pathExists(path.join(targetDir, "node_modules"))) ||
    (await pathExists(path.join(projectRoot, "node_modules")));

  return {
    requiredNodeVersion,
    packageManager: packageManager ?? "npm",
    hasNodeModules,
  };
}

export interface EnvManagerOptions {
  stateDir: string;
  persistConfig?: boolean;
  onInstallJobUpdate?: (job: EnvInstallJob) => void;
  fetchImpl?: typeof fetch;
}

export interface EffectiveServiceEnv {
  env: NodeJS.ProcessEnv;
  javaHome?: string;
  javaBin?: string;
  mavenBin?: string;
  gradleBin?: string;
  nodeHome?: string;
  nodeBin?: string;
  packageManager?: PackageManager;
  packageManagerBin?: string;
  mavenSettingsPath?: string;
  mavenLocalRepo?: string;
  gradleInitScript?: string;
  gradleUserHome?: string;
  npmrcPath?: string;
  pythonBin?: string;
  uvBin?: string;
  poetryBin?: string;
  goBin?: string;
  preflightErrors: string[];
  warnings: string[];
}

export class EnvManager {
  public readonly stateDir: string;
  public readonly runtimesDir: string;
  private readonly configPath: string;
  private readonly persistConfig: boolean;
  private readonly onInstallJobUpdate?: (job: EnvInstallJob) => void;
  private readonly fetchImpl: typeof fetch;
  private config: EnvConfigFile = defaultEnvConfig();
  private configLoaded = false;
  private cachedDetection?: {
    detectedAt: string;
    jdks: DetectedJdk[];
    mavens: DetectedBuildTool[];
    gradles: DetectedBuildTool[];
    nodes: DetectedNode[];
    packageManagers: DetectedPackageManager[];
    pythons: DetectedPython[];
    gos: DetectedGo[];
  };
  private readonly installJobs = new Map<string, EnvInstallJob>();

  constructor(options: EnvManagerOptions) {
    this.stateDir = options.stateDir;
    this.runtimesDir = path.join(options.stateDir, "runtimes");
    this.configPath = path.join(options.stateDir, "env-config.json");
    this.persistConfig = options.persistConfig ?? true;
    this.onInstallJobUpdate = options.onInstallJobUpdate;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public async loadConfig(): Promise<EnvConfigFile> {
    if (this.configLoaded) return this.config;
    this.configLoaded = true;
    if (!this.persistConfig) return this.config;
    try {
      const raw = await fsp.readFile(this.configPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<EnvConfigFile>;
      this.config = {
        mirrors: { ...MIRROR_PRESETS.official, ...(parsed.mirrors ?? {}) },
        defaults: { ...(parsed.defaults ?? {}) },
        projects: { ...(parsed.projects ?? {}) },
        services: { ...(parsed.services ?? {}) },
      };
    } catch {
      this.config = defaultEnvConfig();
    }
    return this.config;
  }

  public async saveConfig(patch: {
    mirrors?: EnvMirrorConfig;
    defaults?: RuntimeOverride;
    project?: { projectRoot: string; override: RuntimeOverride | null };
    service?: { projectRoot: string; serviceName: string; override: RuntimeOverride | null };
  }): Promise<EnvConfigFile> {
    await this.loadConfig();

    if (patch.mirrors) {
      if (patch.mirrors.preset === "official") {
        this.config.mirrors = { ...MIRROR_PRESETS.official, ...patch.mirrors };
      } else if (patch.mirrors.preset === "china") {
        this.config.mirrors = { ...MIRROR_PRESETS.china, ...patch.mirrors };
      } else {
        this.config.mirrors = { ...this.config.mirrors, ...patch.mirrors };
      }
    }

    if (patch.defaults) {
      this.config.defaults = this.cleanOverride({ ...this.config.defaults, ...patch.defaults });
    }

    if (patch.project) {
      const key = path.resolve(patch.project.projectRoot);
      if (patch.project.override === null) {
        delete this.config.projects[key];
      } else {
        const cleaned = this.cleanOverride({
          ...(this.config.projects[key] ?? {}),
          ...patch.project.override,
        });
        if (Object.keys(cleaned).length === 0) delete this.config.projects[key];
        else this.config.projects[key] = cleaned;
      }
    }

    if (patch.service) {
      const key = `${path.resolve(patch.service.projectRoot)}::${patch.service.serviceName}`;
      if (patch.service.override === null) {
        delete this.config.services[key];
      } else {
        const cleaned = this.cleanOverride({
          ...(this.config.services[key] ?? {}),
          ...patch.service.override,
        });
        if (Object.keys(cleaned).length === 0) delete this.config.services[key];
        else this.config.services[key] = cleaned;
      }
    }

    if (this.persistConfig) {
      await fsp.mkdir(path.dirname(this.configPath), { recursive: true });
      await fsp.writeFile(this.configPath, JSON.stringify(this.config, null, 2), "utf8");
    }
    return this.config;
  }

  private cleanOverride(o: RuntimeOverride): RuntimeOverride {
    const out: RuntimeOverride = {};
    if (o.javaHome?.trim()) out.javaHome = o.javaHome.trim();
    if (o.mavenBin?.trim()) out.mavenBin = o.mavenBin.trim();
    if (o.gradleBin?.trim()) out.gradleBin = o.gradleBin.trim();
    if (o.nodeHome?.trim()) out.nodeHome = o.nodeHome.trim();
    if (o.packageManager && ["npm", "pnpm", "yarn", "bun"].includes(o.packageManager)) {
      out.packageManager = o.packageManager;
    }
    if (o.packageManagerBin?.trim()) out.packageManagerBin = o.packageManagerBin.trim();
    if (o.jdkVersion?.trim()) out.jdkVersion = o.jdkVersion.trim();
    if (o.mavenVersion?.trim()) out.mavenVersion = o.mavenVersion.trim();
    if (o.gradleVersion?.trim()) out.gradleVersion = o.gradleVersion.trim();
    if (o.nodeVersion?.trim()) out.nodeVersion = o.nodeVersion.trim();
    if (o.packageManagerVersion?.trim()) out.packageManagerVersion = o.packageManagerVersion.trim();
    if (o.mavenSettingsPath?.trim()) out.mavenSettingsPath = o.mavenSettingsPath.trim();
    if (o.mavenLocalRepo?.trim()) out.mavenLocalRepo = o.mavenLocalRepo.trim();
    if (o.gradleInitScript?.trim()) out.gradleInitScript = o.gradleInitScript.trim();
    if (o.gradleUserHome?.trim()) out.gradleUserHome = o.gradleUserHome.trim();
    if (o.npmrcPath?.trim()) out.npmrcPath = o.npmrcPath.trim();
    return out;
  }

  public async detectJdks(): Promise<DetectedJdk[]> {
    const javaExe = isWin() ? "java.exe" : "java";
    const candidates: Array<{ javaHome: string; source: RuntimeSource }> = [];

    const managedDir = path.join(this.runtimesDir, "jdk");
    if (await pathExists(managedDir)) {
      const entries = await fsp.readdir(managedDir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const base = path.join(managedDir, e.name);
        const macHome = path.join(base, "Contents", "Home");
        candidates.push({
          javaHome: (await pathExists(path.join(macHome, "bin", javaExe))) ? macHome : base,
          source: "managed",
        });
      }
    }

    if (process.env.JAVA_HOME) {
      candidates.push({ javaHome: process.env.JAVA_HOME, source: "env" });
    }

    for (const bin of await findOnPath([javaExe])) {
      const real = await safeRealpath(bin);
      const binDir = path.dirname(real);
      if (path.basename(binDir).toLowerCase() === "bin") {
        candidates.push({ javaHome: path.dirname(binDir), source: "system" });
      }
    }

    const sdkmanDir = path.join(os.homedir(), ".sdkman", "candidates", "java");
    if (await pathExists(sdkmanDir)) {
      const entries = await fsp.readdir(sdkmanDir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (e.name === "current") continue;
        candidates.push({ javaHome: path.join(sdkmanDir, e.name), source: "sdkman" });
      }
    }

    const osRoots: string[] = [];
    if (process.platform === "darwin") {
      osRoots.push("/Library/Java/JavaVirtualMachines", path.join(os.homedir(), "Library/Java/JavaVirtualMachines"));
    } else if (process.platform === "linux") {
      osRoots.push("/usr/lib/jvm");
    } else if (isWin()) {
      osRoots.push(
        "C:\\Program Files\\Java",
        "C:\\Program Files\\Eclipse Adoptium",
        "C:\\Program Files\\Microsoft",
        "C:\\Program Files\\Amazon Corretto",
        "C:\\Program Files\\Zulu",
        "C:\\Program Files\\BellSoft"
      );
    }

    for (const root of osRoots) {
      if (!(await pathExists(root))) continue;
      const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (!e.isDirectory() && !e.isSymbolicLink()) continue;
        const full = path.join(root, e.name);
        const macHome = path.join(full, "Contents", "Home");
        candidates.push({
          javaHome: (await pathExists(path.join(macHome, "bin", javaExe))) ? macHome : full,
          source: "system",
        });
      }
    }

    const seen = new Set<string>();
    const results: DetectedJdk[] = [];

    for (const c of candidates) {
      const javaBin = path.join(c.javaHome, "bin", javaExe);
      if (!(await pathExists(javaBin))) continue;
      const realHome = await safeRealpath(c.javaHome);
      if (seen.has(realHome)) continue;
      seen.add(realHome);

      const res = await execCapture(javaBin, ["-version"]);
      const parsed = parseJavaVersionOutput(`${res.stderr}\n${res.stdout}`);
      if (!parsed) continue;
      results.push({
        version: parsed.version,
        major: parsed.major,
        vendor: parsed.vendor,
        javaHome: realHome,
        javaBin: path.join(realHome, "bin", javaExe),
        source: c.source,
      });
    }

    return results.sort((a, b) => b.major - a.major || a.javaHome.localeCompare(b.javaHome));
  }

  public async detectBuildTools(): Promise<{ mavens: DetectedBuildTool[]; gradles: DetectedBuildTool[] }> {
    const mavens: DetectedBuildTool[] = [];
    const gradles: DetectedBuildTool[] = [];
    const seenMvn = new Set<string>();
    const seenGradle = new Set<string>();

    const mvnExe = isWin() ? "mvn.cmd" : "mvn";

    const managedMvnDir = path.join(this.runtimesDir, "maven");
    if (await pathExists(managedMvnDir)) {
      const entries = await fsp.readdir(managedMvnDir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const home = path.join(managedMvnDir, e.name);
        const bin = path.join(home, "bin", mvnExe);
        if (await pathExists(bin)) {
          const real = await safeRealpath(bin);
          if (!seenMvn.has(real)) {
            seenMvn.add(real);
            const r = await execCapture(real, ["-v"]);
            const m = /Apache Maven\s+([0-9][0-9.\w-]*)/i.exec(r.stdout + r.stderr);
            mavens.push({ kind: "maven", version: m?.[1] ?? e.name, bin: real, home, source: "managed" });
          }
        }
      }
    }

    for (const bin of await findOnPath(isWin() ? ["mvn.cmd", "mvn.bat", "mvn"] : ["mvn"])) {
      const real = await safeRealpath(bin);
      if (seenMvn.has(real)) continue;
      seenMvn.add(real);
      const r = await execCapture(real, ["-v"]);
      const m = /Apache Maven\s+([0-9][0-9.\w-]*)/i.exec(r.stdout + r.stderr);
      if (m || r.ok) {
        mavens.push({
          kind: "maven",
          version: m?.[1] ?? "unknown",
          bin: real,
          home: path.dirname(path.dirname(real)),
          source: "system",
        });
      }
    }

    for (const bin of await findOnPath(isWin() ? ["gradle.bat", "gradle"] : ["gradle"])) {
      const real = await safeRealpath(bin);
      if (seenGradle.has(real)) continue;
      seenGradle.add(real);
      const r = await execCapture(real, ["-v"]);
      const m = /Gradle\s+([0-9][0-9.\w-]*)/i.exec(r.stdout + r.stderr);
      if (m || r.ok) {
        gradles.push({
          kind: "gradle",
          version: m?.[1] ?? "unknown",
          bin: real,
          home: path.dirname(path.dirname(real)),
          source: "system",
        });
      }
    }

    return { mavens, gradles };
  }

  public async detectNodes(): Promise<DetectedNode[]> {
    const nodeExe = isWin() ? "node.exe" : "node";
    const candidates: Array<{ nodeBin: string; nodeHome: string; source: RuntimeSource }> = [];

    const managedNodeDir = path.join(this.runtimesDir, "node");
    if (await pathExists(managedNodeDir)) {
      const entries = await fsp.readdir(managedNodeDir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const home = path.join(managedNodeDir, e.name);
        const bin = isWin() ? path.join(home, nodeExe) : path.join(home, "bin", nodeExe);
        if (await pathExists(bin)) {
          candidates.push({ nodeBin: bin, nodeHome: home, source: "managed" });
        }
      }
    }

    for (const bin of await findOnPath([nodeExe])) {
      const binDir = path.dirname(bin);
      const home = path.basename(binDir).toLowerCase() === "bin" ? path.dirname(binDir) : binDir;
      candidates.push({ nodeBin: bin, nodeHome: home, source: "system" });
    }
    const nvmDirs: string[] = [path.join(os.homedir(), ".nvm", "versions", "node")];
    if (process.env.NVM_HOME) nvmDirs.push(process.env.NVM_HOME);
    if (isWin()) {
      nvmDirs.push("D:\\nvm4w");
      if (process.env.APPDATA) nvmDirs.push(path.join(process.env.APPDATA, "nvm"));
    }
    for (const dir of nvmDirs) {
      if (!(await pathExists(dir))) continue;
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const home = path.join(dir, e.name);
        const bin = isWin() ? path.join(home, nodeExe) : path.join(home, "bin", nodeExe);
        if (await pathExists(bin)) {
          candidates.push({ nodeBin: bin, nodeHome: home, source: "nvm" });
        }
      }
    }

    const fnmDir = path.join(os.homedir(), ".fnm", "node-versions");
    if (await pathExists(fnmDir)) {
      const entries = await fsp.readdir(fnmDir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const home = path.join(fnmDir, e.name, "installation");
        const bin = isWin() ? path.join(home, nodeExe) : path.join(home, "bin", nodeExe);
        if (await pathExists(bin)) candidates.push({ nodeBin: bin, nodeHome: home, source: "fnm" });
      }
    }
    const voltaDir = path.join(os.homedir(), ".volta", "tools", "image", "node");
    if (await pathExists(voltaDir)) {
      const entries = await fsp.readdir(voltaDir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const home = path.join(voltaDir, e.name);
        const bin = isWin() ? path.join(home, nodeExe) : path.join(home, "bin", nodeExe);
        if (await pathExists(bin)) candidates.push({ nodeBin: bin, nodeHome: home, source: "volta" });
      }
    }

    const seen = new Set<string>();
    const results: DetectedNode[] = [];

    for (const c of candidates) {
      const realBin = await safeRealpath(c.nodeBin);
      if (seen.has(realBin)) continue;
      seen.add(realBin);

      // Query both version and canonical process.execPath so wrapper scripts (e.g. /usr/local/bin/node -> /usr/local/lib/nodejs/node)
      // and symlinks resolve to the same underlying binary and deduplicate cleanly.
      let ver = "";
      let canonicalBin = realBin;
      const probe = await execCapture(realBin, ["-p", "process.version + '\\n' + process.execPath"]);
      if (probe.ok && probe.stdout.trim()) {
        const lines = probe.stdout.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        ver = (lines[0] ?? "").replace(/^v/i, "");
        if (lines[1]) {
          canonicalBin = await safeRealpath(lines[1]);
        }
      } else {
        const r = await execCapture(realBin, ["-v"]);
        ver = (r.stdout || r.stderr).trim().replace(/^v/i, "");
      }

      if (canonicalBin !== realBin) {
        if (seen.has(canonicalBin)) continue;
        seen.add(canonicalBin);
      }

      const major = parseMajorVersion(ver);
      if (!major) continue;
      results.push({
        version: ver,
        major,
        nodeHome: await safeRealpath(c.nodeHome),
        nodeBin: realBin,
        source: c.source,
      });
    }

    return results.sort((a, b) => b.major - a.major || a.nodeHome.localeCompare(b.nodeHome));
  }

  public async detectPackageManagers(): Promise<DetectedPackageManager[]> {
    const names: PackageManager[] = ["npm", "pnpm", "yarn", "bun"];
    const results = await Promise.all(
      names.map(async (name): Promise<DetectedPackageManager> => {
        const exes = isWin() ? [`${name}.cmd`, `${name}.exe`, name] : [name];
        const found = await findOnPath(exes);
        if (found.length === 0) {
          return { name, version: "", bin: "", available: false };
        }
        const bin = found[0];
        const r = await execCapture(bin, ["-v"]);
        const version = (r.stdout || r.stderr).trim().split(/\r?\n/)[0]?.trim() ?? "";
        return { name, version, bin, available: r.ok || Boolean(version) };
      })
    );
    return results;
  }

  public async detectPythons(): Promise<DetectedPython[]> {
    const results: DetectedPython[] = [];
    const seen = new Set<string>();

    const push = async (
      bin: string,
      kind: DetectedPython["kind"],
      source: DetectedPython["source"],
      verArgs: string[]
    ) => {
      const real = await safeRealpath(bin);
      if (seen.has(real)) return;
      const probe = await execCapture(bin, verArgs);
      const text = (probe.stdout || probe.stderr).trim();
      const verMatch = /(\d+\.\d+(?:\.\d+)?)/.exec(text);
      if (!verMatch && kind !== "uv" && kind !== "poetry") return;
      seen.add(real);
      results.push({
        version: verMatch?.[1] ?? text.split(/\s+/)[1] ?? "",
        bin: real,
        kind,
        source,
      });
    };

    const uvBins = await findOnPath(isWin() ? ["uv.exe", "uv.cmd", "uv"] : ["uv"]);
    for (const b of uvBins.slice(0, 3)) await push(b, "uv", "uv", ["--version"]);

    const poetryBins = await findOnPath(isWin() ? ["poetry.exe", "poetry.cmd", "poetry"] : ["poetry"]);
    for (const b of poetryBins.slice(0, 3)) await push(b, "poetry", "poetry", ["--version"]);

    const pyBins = await findOnPath(isWin() ? ["python.exe", "python"] : ["python3", "python"]);
    for (const b of pyBins.slice(0, 6)) await push(b, "system", "system", ["--version"]);

    return results;
  }

  public async detectGos(): Promise<DetectedGo[]> {
    const results: DetectedGo[] = [];
    const seen = new Set<string>();
    const bins = await findOnPath(isWin() ? ["go.exe", "go"] : ["go"]);
    for (const bin of bins.slice(0, 4)) {
      const real = await safeRealpath(bin);
      if (seen.has(real)) continue;
      const probe = await execCapture(bin, ["version"]);
      const text = (probe.stdout || probe.stderr).trim();
      const ver = /go(\d+\.\d+(?:\.\d+)?)/i.exec(text)?.[1] ?? "";
      if (!ver && !probe.ok) continue;
      seen.add(real);
      results.push({ version: ver, bin: real, source: "system" });
    }
    return results;
  }

  public async ensureDetected(forceRefresh = false): Promise<NonNullable<EnvManager["cachedDetection"]>> {
    if (this.cachedDetection && !forceRefresh) return this.cachedDetection;
    const [jdks, { mavens, gradles }, nodes, packageManagers, pythons, gos] = await Promise.all([
      this.detectJdks(),
      this.detectBuildTools(),
      this.detectNodes(),
      this.detectPackageManagers(),
      this.detectPythons(),
      this.detectGos(),
    ]);
    this.cachedDetection = {
      detectedAt: new Date().toISOString(),
      jdks,
      mavens,
      gradles,
      nodes,
      packageManagers,
      pythons,
      gos,
    };
    return this.cachedDetection;
  }

  public async diagnoseProject(
    projectRoot: string,
    projectName: string,
    services: DiscoveredService[]
  ): Promise<ProjectEnvDiagnostic> {
    await this.loadConfig();
    const detected = await this.ensureDetected(false);
    const resolvedRoot = path.resolve(projectRoot);
    const projOverride = this.config.projects[resolvedRoot] ?? {};

    const javaServices = services.filter((s) => (s.kind ?? "spring-boot") === "spring-boot");
    const feServices = services.filter((s) => s.kind === "frontend");
    const pyServices = services.filter((s) => s.kind === "python");
    const goServices = services.filter((s) => s.kind === "go");
    const hasJavaServices = javaServices.length > 0;
    const hasFrontendServices = feServices.length > 0;
    const hasPythonServices = pyServices.length > 0;
    const hasGoServices = goServices.length > 0;

    const issues: ProjectEnvDiagnostic["issues"] = [];
    let requiredJavaVersion: string | undefined;
    let requiredBuildTool: "maven" | "gradle" | undefined;
    let hasWrapper: boolean | undefined;
    let requiredNodeVersion: string | undefined;
    let requiredPackageManager: PackageManager | undefined;
    let hasNodeModules: boolean | undefined;

    if (hasJavaServices) {
      const javaReq = await extractJavaRequirement(resolvedRoot, javaServices[0]?.moduleDir);
      requiredJavaVersion = javaReq.requiredJavaVersion ?? javaServices.find((s) => s.requiredJavaVersion)?.requiredJavaVersion;
      requiredBuildTool = javaReq.buildTool ?? (javaServices.some((s) => s.buildTool === "gradle") ? "gradle" : "maven");
      hasWrapper = javaReq.hasWrapper;

      const reqMajor = parseMajorVersion(requiredJavaVersion);
      if (detected.jdks.length === 0) {
        issues.push({
          severity: "missing",
          kind: "jdk",
          message: "未检测到本地 JDK，无法启动 Spring Boot 服务",
          hint: `可点击一键安装 Adoptium Temurin JDK ${reqMajor ?? 17}，或配置 JAVA_HOME`,
          installable: { kind: "jdk", version: String(reqMajor ?? 17) },
        });
      } else if (reqMajor && !projOverride.javaHome) {
        const exact = detected.jdks.find((j) => j.major === reqMajor);
        if (!exact) {
          const available = detected.jdks.map((j) => `JDK ${j.major}`).join(" / ");
          issues.push({
            severity: "warning",
            kind: "jdk",
            message: `项目声明需要 Java ${reqMajor}，但本机已安装 ${available}`,
            hint: `建议一键安装 Temurin JDK ${reqMajor} 或为该项目手动指定 JDK`,
            installable: { kind: "jdk", version: String(reqMajor) },
          });
        }
      }

      const usesCustomOnly = javaServices.every((s) => Boolean(s.command));
      if (!usesCustomOnly && !hasWrapper) {
        if (requiredBuildTool === "maven" && detected.mavens.length === 0 && !projOverride.mavenBin && !this.config.defaults.mavenBin) {
          issues.push({
            severity: "missing",
            kind: "maven",
            message: "未检测到全局 Maven，且项目无 mvnw 包装器",
            hint: "可一键安装托管版 Apache Maven 3.9.9，或在项目中添加 mvnw",
            installable: { kind: "maven", version: "3.9.9" },
          });
        }
        if (requiredBuildTool === "gradle" && detected.gradles.length === 0 && !projOverride.gradleBin && !this.config.defaults.gradleBin) {
          issues.push({
            severity: "missing",
            kind: "gradle",
            message: "未检测到全局 Gradle，且项目无 gradlew 包装器",
            hint: "请安装 Gradle 或在项目根目录生成 gradlew",
          });
        }
      }
    }

    if (hasFrontendServices) {
      const feReq = await extractFrontendRequirement(resolvedRoot, feServices[0]?.moduleDir);
      requiredNodeVersion = feServices.find((s) => s.requiredNodeVersion)?.requiredNodeVersion ?? feReq.requiredNodeVersion;
      requiredPackageManager = feServices[0]?.packageManager ?? feReq.packageManager;
      hasNodeModules = feServices.every((s) => s.hasNodeModules !== false) && feReq.hasNodeModules;

      const reqNodeMajor = parseMajorVersion(requiredNodeVersion);
      if (detected.nodes.length === 0) {
        issues.push({
          severity: "missing",
          kind: "node",
          message: "未检测到本地 Node.js，无法启动前端服务",
          hint: `可点击一键安装 Node.js ${reqNodeMajor ?? 20} LTS`,
          installable: { kind: "node", version: String(reqNodeMajor ?? 20) },
        });
      } else if (reqNodeMajor && !projOverride.nodeHome) {
        const compatible = detected.nodes.find((n) => n.major >= reqNodeMajor);
        if (!compatible) {
          issues.push({
            severity: "warning",
            kind: "node",
            message: `前端项目要求 Node.js ${requiredNodeVersion}，当前最高为 v${detected.nodes[0].version}`,
            hint: `可一键安装 Node.js ${reqNodeMajor} 或切换项目 Node 版本`,
            installable: { kind: "node", version: String(reqNodeMajor) },
          });
        }
      }

      const pmInfo = detected.packageManagers.find((p) => p.name === requiredPackageManager);
      if (requiredPackageManager && (!pmInfo || !pmInfo.available)) {
        issues.push({
          severity: "missing",
          kind: "packageManager",
          message: `缺少包管理器 ${requiredPackageManager}`,
          hint: `可执行 npm install -g ${requiredPackageManager} 或 corepack enable`,
        });
      }

      if (!hasNodeModules) {
        issues.push({
          severity: "warning",
          kind: "node_modules",
          message: "未找到 node_modules，前端依赖可能尚未安装",
          hint: `请在项目目录运行 ${requiredPackageManager ?? "npm"} install`,
        });
      }
    }

    if (hasPythonServices) {
      const wantsUv = pyServices.some((s) => s.pythonRuntime === "uv" || s.buildTool === "uv");
      const hasUv = detected.pythons.some((p) => p.kind === "uv");
      const hasPy = detected.pythons.some((p) => p.kind === "system" || p.kind === "venv");
      if (wantsUv && !hasUv && !hasPy) {
        issues.push({
          severity: "missing",
          kind: "uv",
          message: "未检测到 uv 或 Python，无法启动 Python 服务",
          hint: "请安装 uv（https://docs.astral.sh/uv/）或 Python 3，并确保已在 PATH 中",
        });
      } else if (!hasUv && !hasPy && detected.pythons.length === 0) {
        issues.push({
          severity: "missing",
          kind: "python",
          message: "未检测到 Python / uv / poetry，无法启动 Python 服务",
          hint: "请安装 Python 3，或使用 uv / poetry / 项目内 .venv",
        });
      }
    }

    if (hasGoServices && detected.gos.length === 0) {
      issues.push({
        severity: "missing",
        kind: "go",
        message: "未检测到 Go 工具链，无法启动 Go 服务",
        hint: "请安装 Go（https://go.dev/dl/）并确保 go 在 PATH 中",
      });
    }

    // Validate per-project version overrides & custom dependency configuration files
    const defaults = this.config.defaults;
    const effJdkVersion = projOverride.jdkVersion ?? defaults.jdkVersion;
    const effMavenVersion = projOverride.mavenVersion ?? defaults.mavenVersion;
    const effGradleVersion = projOverride.gradleVersion ?? defaults.gradleVersion;
    const effNodeVersion = projOverride.nodeVersion ?? defaults.nodeVersion;
    const effPm = projOverride.packageManager ?? defaults.packageManager;
    const effPmVersion = projOverride.packageManagerVersion ?? defaults.packageManagerVersion;

    if (hasJavaServices && !projOverride.javaHome && effJdkVersion) {
      const matched = matchJdkByVersion(detected.jdks, effJdkVersion);
      if (!matched) {
        const major = parseMajorVersion(effJdkVersion);
        issues.push({
          severity: "missing",
          kind: "jdk",
          message: `项目已指定 JDK 版本 ${effJdkVersion}，但本机未找到匹配 JDK`,
          hint: `可一键安装 Adoptium Temurin JDK ${major ?? effJdkVersion} 或修改项目 JDK 配置`,
          installable: { kind: "jdk", version: String(major ?? effJdkVersion) },
        });
      }
    }

    if (hasJavaServices && !projOverride.mavenBin && effMavenVersion) {
      const matched = matchBuildToolByVersion(detected.mavens, effMavenVersion);
      if (!matched) {
        issues.push({
          severity: "missing",
          kind: "maven",
          message: `项目已指定 Maven 版本 ${effMavenVersion}，但本机未安装该版本`,
          hint: `可点击一键安装托管版 Apache Maven ${effMavenVersion} 或更换版本`,
          installable: { kind: "maven", version: effMavenVersion },
        });
      }
    }

    if (hasJavaServices && !projOverride.gradleBin && effGradleVersion) {
      const matched = matchBuildToolByVersion(detected.gradles, effGradleVersion);
      if (!matched) {
        issues.push({
          severity: "missing",
          kind: "gradle",
          message: `项目已指定 Gradle 版本 ${effGradleVersion}，但本机未安装该版本`,
          hint: `请安装 Gradle ${effGradleVersion} 或使用项目 gradlew 包装器`,
        });
      }
    }

    if (hasFrontendServices && !projOverride.nodeHome && effNodeVersion) {
      const matched = matchNodeByVersion(detected.nodes, effNodeVersion);
      if (!matched) {
        const major = parseMajorVersion(effNodeVersion);
        issues.push({
          severity: "missing",
          kind: "node",
          message: `项目已指定 Node.js 版本 ${effNodeVersion}，但本机未安装该版本`,
          hint: `可点击一键安装托管版 Node.js ${major ?? effNodeVersion}`,
          installable: { kind: "node", version: String(major ?? effNodeVersion) },
        });
      }
    }

    if (hasFrontendServices && effPm && !projOverride.packageManagerBin) {
      const pmInfo = detected.packageManagers.find((p) => p.name === effPm);
      if (!pmInfo || !pmInfo.available) {
        issues.push({
          severity: "missing",
          kind: "packageManager",
          message: `项目已指定前端包管理器 ${effPm}，但本机未检测到`,
          hint: `请安装 ${effPm}（例如 npm install -g ${effPm}）或手动指定可执行路径`,
        });
      }
    }

    const mavenSettingsPath = resolveConfigPath(
      projOverride.mavenSettingsPath ?? defaults.mavenSettingsPath,
      resolvedRoot
    );
    const mavenLocalRepo = resolveConfigPath(
      projOverride.mavenLocalRepo ?? defaults.mavenLocalRepo,
      resolvedRoot
    );
    const gradleInitScript = resolveConfigPath(
      projOverride.gradleInitScript ?? defaults.gradleInitScript,
      resolvedRoot
    );
    const gradleUserHome = resolveConfigPath(
      projOverride.gradleUserHome ?? defaults.gradleUserHome,
      resolvedRoot
    );
    const npmrcPath = resolveConfigPath(
      projOverride.npmrcPath ?? defaults.npmrcPath,
      resolvedRoot
    );

    const mavenSettingsExists = mavenSettingsPath ? await pathExists(mavenSettingsPath) : undefined;
    const mavenLocalRepoExists = mavenLocalRepo ? await pathExists(mavenLocalRepo) : undefined;
    const gradleInitScriptExists = gradleInitScript ? await pathExists(gradleInitScript) : undefined;
    const gradleUserHomeExists = gradleUserHome ? await pathExists(gradleUserHome) : undefined;
    const npmrcExists = npmrcPath ? await pathExists(npmrcPath) : undefined;

    if (mavenSettingsPath && !mavenSettingsExists) {
      issues.push({
        severity: "missing",
        kind: "config",
        message: `配置的 Maven settings.xml 不存在: ${mavenSettingsPath}`,
        hint: "请在「运行环境」重新选择有效的 settings.xml 文件或清空该项",
      });
    }
    if (mavenLocalRepo && !mavenLocalRepoExists) {
      issues.push({
        severity: "warning",
        kind: "config",
        message: `配置的 Maven 本地仓库目录尚不存在: ${mavenLocalRepo}`,
        hint: "首次 Maven 编译时将自动创建该目录；如路径有误请修改",
      });
    }
    if (gradleInitScript && !gradleInitScriptExists) {
      issues.push({
        severity: "missing",
        kind: "config",
        message: `配置的 Gradle init script 不存在: ${gradleInitScript}`,
        hint: "请在「运行环境」重新选择有效的 init.gradle / init.gradle.kts 或清空该项",
      });
    }
    if (gradleUserHome && !gradleUserHomeExists) {
      issues.push({
        severity: "warning",
        kind: "config",
        message: `配置的 GRADLE_USER_HOME 目录尚不存在: ${gradleUserHome}`,
        hint: "首次 Gradle 构建时将自动创建该目录；如路径有误请修改",
      });
    }
    if (npmrcPath && !npmrcExists) {
      issues.push({
        severity: "missing",
        kind: "config",
        message: `配置的前端 .npmrc 文件不存在: ${npmrcPath}`,
        hint: "请在「运行环境」重新选择有效的 .npmrc 文件或清空该项",
      });
    }

    const effectiveConfig: EffectiveProjectConfigSummary = {
      ...(effJdkVersion ? { jdkVersion: effJdkVersion } : {}),
      ...(effMavenVersion ? { mavenVersion: effMavenVersion } : {}),
      ...(effGradleVersion ? { gradleVersion: effGradleVersion } : {}),
      ...(effNodeVersion ? { nodeVersion: effNodeVersion } : {}),
      ...(effPm ? { packageManager: effPm } : {}),
      ...(effPmVersion ? { packageManagerVersion: effPmVersion } : {}),
      ...(mavenSettingsPath ? { mavenSettingsPath, mavenSettingsExists } : {}),
      ...(mavenLocalRepo ? { mavenLocalRepo, mavenLocalRepoExists } : {}),
      ...(gradleInitScript ? { gradleInitScript, gradleInitScriptExists } : {}),
      ...(gradleUserHome ? { gradleUserHome, gradleUserHomeExists } : {}),
      ...(npmrcPath ? { npmrcPath, npmrcExists } : {}),
    };

    const status: EnvHealthStatus = issues.some((i) => i.severity === "missing")
      ? "missing"
      : issues.some((i) => i.severity === "warning")
        ? "warning"
        : "ok";

    return {
      projectRoot: resolvedRoot,
      projectName,
      status,
      hasJavaServices,
      hasFrontendServices,
      hasPythonServices,
      hasGoServices,
      requiredJavaVersion,
      requiredNodeVersion,
      requiredBuildTool,
      hasWrapper,
      requiredPackageManager: effPm ?? requiredPackageManager,
      hasNodeModules,
      selectedJavaHome: projOverride.javaHome ?? defaults.javaHome,
      selectedMavenBin: projOverride.mavenBin ?? defaults.mavenBin,
      selectedGradleBin: projOverride.gradleBin ?? defaults.gradleBin,
      selectedNodeHome: projOverride.nodeHome ?? defaults.nodeHome,
      selectedPackageManager: effPm,
      override: Object.keys(projOverride).length > 0 ? { ...projOverride } : undefined,
      effectiveConfig: Object.keys(effectiveConfig).length > 0 ? effectiveConfig : undefined,
      issues,
    };
  }

  public async resolveEffectiveEnv(service: DiscoveredService): Promise<EffectiveServiceEnv> {
    await this.loadConfig();
    const detected = await this.ensureDetected(false);
    const resolvedRoot = path.resolve(service.projectRoot);
    const svcKey = `${resolvedRoot}::${service.name}`;
    const svcOverride = this.config.services[svcKey] ?? {};
    const projOverride = this.config.projects[resolvedRoot] ?? {};
    const defaults = this.config.defaults;

    const env: NodeJS.ProcessEnv = { ...process.env };
    const prependBins: string[] = [];
    const preflightErrors: string[] = [];
    const warnings: string[] = [];

    let javaHome: string | undefined;
    let javaBin: string | undefined;
    let mavenBin: string | undefined;
    let gradleBin: string | undefined;
    let nodeHome: string | undefined;
    let nodeBin: string | undefined;
    let packageManager: PackageManager | undefined;
    let packageManagerBin: string | undefined;
    let pythonBin: string | undefined;
    let uvBin: string | undefined;
    let poetryBin: string | undefined;
    let goBin: string | undefined;

    const mavenSettingsPath = resolveConfigPath(
      svcOverride.mavenSettingsPath ?? projOverride.mavenSettingsPath ?? defaults.mavenSettingsPath,
      resolvedRoot
    );
    let mavenLocalRepo = resolveConfigPath(
      svcOverride.mavenLocalRepo ?? projOverride.mavenLocalRepo ?? defaults.mavenLocalRepo,
      resolvedRoot
    );
    if (service.buildTool === "maven" && (await fsp.stat(path.join(resolvedRoot, ".git")).catch(() => null))?.isFile()) {
      const root = await fsp.realpath(resolvedRoot);
      const key = createHash("sha256").update(root).digest("hex").slice(0, 24);
      mavenLocalRepo = path.join(mavenLocalRepo || this.stateDir, "asm-worktrees", key);
    }
    const gradleInitScript = resolveConfigPath(
      svcOverride.gradleInitScript ?? projOverride.gradleInitScript ?? defaults.gradleInitScript,
      resolvedRoot
    );
    const gradleUserHome = resolveConfigPath(
      svcOverride.gradleUserHome ?? projOverride.gradleUserHome ?? defaults.gradleUserHome,
      resolvedRoot
    );
    const npmrcPath = resolveConfigPath(
      svcOverride.npmrcPath ?? projOverride.npmrcPath ?? defaults.npmrcPath,
      resolvedRoot
    );

    const kind = service.kind ?? "spring-boot";

    if (kind === "spring-boot") {
      // JDK: explicit path > version override > service.javaHome > defaults > auto-match
      const reqJavaMajor = parseMajorVersion(service.requiredJavaVersion);
      const autoMatchedJdk = reqJavaMajor
        ? detected.jdks.find((j) => j.major === reqJavaMajor) ?? detected.jdks[0]
        : detected.jdks[0];

      const configuredJdkVer =
        !svcOverride.javaHome && svcOverride.jdkVersion
          ? svcOverride.jdkVersion
          : !svcOverride.javaHome && !projOverride.javaHome && projOverride.jdkVersion
            ? projOverride.jdkVersion
            : !svcOverride.javaHome && !projOverride.javaHome && !defaults.javaHome && defaults.jdkVersion
              ? defaults.jdkVersion
              : undefined;

      let versionMatchedJdk: DetectedJdk | undefined;
      if (configuredJdkVer) {
        versionMatchedJdk = matchJdkByVersion(detected.jdks, configuredJdkVer);
        if (!versionMatchedJdk && !service.command) {
          preflightErrors.push(
            `项目/服务指定了 JDK 版本 ${configuredJdkVer}，但本机未安装匹配版本。请在「运行环境」一键安装 Temurin JDK ${parseMajorVersion(configuredJdkVer) ?? configuredJdkVer}。`,
          );
        }
      }

      javaHome =
        svcOverride.javaHome ??
        (svcOverride.jdkVersion ? versionMatchedJdk?.javaHome : undefined) ??
        projOverride.javaHome ??
        (projOverride.jdkVersion ? versionMatchedJdk?.javaHome : undefined) ??
        service.javaHome ??
        defaults.javaHome ??
        (defaults.jdkVersion ? versionMatchedJdk?.javaHome : undefined) ??
        autoMatchedJdk?.javaHome;

      if (javaHome) {
        const javaExe = isWin() ? "java.exe" : "java";
        javaBin = path.join(javaHome, "bin", javaExe);
        if (await pathExists(javaBin)) {
          env.JAVA_HOME = javaHome;
          prependBins.push(path.join(javaHome, "bin"));
        } else {
          preflightErrors.push(
            `指定的 JAVA_HOME 无效 (${javaHome})：找不到 ${javaBin}。请在「运行环境」中重新选择 JDK。`,
          );
        }
      } else if (!service.command && !configuredJdkVer) {
        preflightErrors.push(
          `未检测到可用 JDK，无法启动 ${service.name}。请打开「运行环境」一键安装 Adoptium JDK ${reqJavaMajor ?? 17} 或配置 JAVA_HOME。`,
        );
      }

      // Maven: explicit bin > version override > detected
      const configuredMavenVer =
        !svcOverride.mavenBin && svcOverride.mavenVersion
          ? svcOverride.mavenVersion
          : !svcOverride.mavenBin && !projOverride.mavenBin && projOverride.mavenVersion
            ? projOverride.mavenVersion
            : !svcOverride.mavenBin && !projOverride.mavenBin && !defaults.mavenBin && defaults.mavenVersion
              ? defaults.mavenVersion
              : undefined;
      let versionMatchedMaven: DetectedBuildTool | undefined;
      if (configuredMavenVer) {
        versionMatchedMaven = matchBuildToolByVersion(detected.mavens, configuredMavenVer);
        if (!versionMatchedMaven && service.buildTool === "maven" && !service.command) {
          preflightErrors.push(
            `项目/服务指定了 Maven 版本 ${configuredMavenVer}，但本机未安装。请在「运行环境」一键安装托管版 Maven ${configuredMavenVer}。`,
          );
        }
      }
      mavenBin =
        svcOverride.mavenBin ??
        (svcOverride.mavenVersion ? versionMatchedMaven?.bin : undefined) ??
        projOverride.mavenBin ??
        (projOverride.mavenVersion ? versionMatchedMaven?.bin : undefined) ??
        defaults.mavenBin ??
        (defaults.mavenVersion ? versionMatchedMaven?.bin : undefined) ??
        detected.mavens[0]?.bin;

      // Gradle: explicit bin > version override > detected
      const configuredGradleVer =
        !svcOverride.gradleBin && svcOverride.gradleVersion
          ? svcOverride.gradleVersion
          : !svcOverride.gradleBin && !projOverride.gradleBin && projOverride.gradleVersion
            ? projOverride.gradleVersion
            : !svcOverride.gradleBin && !projOverride.gradleBin && !defaults.gradleBin && defaults.gradleVersion
              ? defaults.gradleVersion
              : undefined;
      let versionMatchedGradle: DetectedBuildTool | undefined;
      if (configuredGradleVer) {
        versionMatchedGradle = matchBuildToolByVersion(detected.gradles, configuredGradleVer);
        if (!versionMatchedGradle && service.buildTool === "gradle" && !service.command) {
          preflightErrors.push(
            `项目/服务指定了 Gradle 版本 ${configuredGradleVer}，但本机未安装该版本。请安装 Gradle ${configuredGradleVer} 或改用 gradlew。`,
          );
        }
      }
      gradleBin =
        svcOverride.gradleBin ??
        (svcOverride.gradleVersion ? versionMatchedGradle?.bin : undefined) ??
        projOverride.gradleBin ??
        (projOverride.gradleVersion ? versionMatchedGradle?.bin : undefined) ??
        defaults.gradleBin ??
        (defaults.gradleVersion ? versionMatchedGradle?.bin : undefined) ??
        detected.gradles[0]?.bin;

      if (!service.command && service.buildTool === "maven") {
        const wrapper = isWin() ? "mvnw.cmd" : "mvnw";
        const hasWrap =
          (await pathExists(path.join(resolvedRoot, wrapper))) ||
          (await pathExists(path.join(service.moduleDir, wrapper)));
        if (!hasWrap && !mavenBin && !configuredMavenVer) {
          preflightErrors.push(
            `未检测到 Maven 且项目无 ${wrapper}，无法启动 ${service.name}。请在「运行环境」一键安装托管版 Maven 3.9.9。`,
          );
        } else if (mavenBin) {
          prependBins.push(path.dirname(mavenBin));
        }

        if (mavenSettingsPath && !(await pathExists(mavenSettingsPath))) {
          preflightErrors.push(
            `指定的 Maven settings.xml 不存在 (${mavenSettingsPath})。请在「运行环境」检查或重新选择。`,
          );
        }
        if (mavenLocalRepo && !(await pathExists(mavenLocalRepo))) {
          warnings.push(`Maven 本地仓库目录尚不存在 (${mavenLocalRepo})，将在首次构建时自动创建`);
        }
      }

      if (!service.command && service.buildTool === "gradle") {
        const wrapper = isWin() ? "gradlew.bat" : "gradlew";
        const hasWrap =
          (await pathExists(path.join(resolvedRoot, wrapper))) ||
          (await pathExists(path.join(service.moduleDir, wrapper)));
        if (!hasWrap && !gradleBin && !configuredGradleVer) {
          preflightErrors.push(
            `未检测到 Gradle 且项目无 ${wrapper}，无法启动 ${service.name}。请安装 Gradle 或生成 gradlew。`,
          );
        } else if (gradleBin) {
          prependBins.push(path.dirname(gradleBin));
        }

        if (gradleInitScript && !(await pathExists(gradleInitScript))) {
          preflightErrors.push(
            `指定的 Gradle init script 不存在 (${gradleInitScript})。请在「运行环境」检查或重新选择。`,
          );
        }
        if (gradleUserHome) {
          env.GRADLE_USER_HOME = gradleUserHome;
          if (!(await pathExists(gradleUserHome))) {
            warnings.push(`GRADLE_USER_HOME 目录尚不存在 (${gradleUserHome})，将在首次构建时自动创建`);
          }
        }
      }
    } else {
      // Frontend service: Node.js + package manager + .npmrc
      const reqNodeMajor = parseMajorVersion(service.requiredNodeVersion);
      const pinnedVersion = /^v?(\d+(?:\.\d+){0,2})$/.exec(service.requiredNodeVersion?.trim() ?? "")?.[1];
      const autoMatchedNode = pinnedVersion
        ? detected.nodes.find((n) => n.version === pinnedVersion || n.version.startsWith(pinnedVersion + "."))
        : reqNodeMajor
        ? detected.nodes.find((n) => n.major === reqNodeMajor) ??
          detected.nodes.find((n) => n.major >= reqNodeMajor) ??
          detected.nodes[0]
        : detected.nodes[0];

      const configuredNodeVer =
        !svcOverride.nodeHome && svcOverride.nodeVersion
          ? svcOverride.nodeVersion
          : !svcOverride.nodeHome && !projOverride.nodeHome && projOverride.nodeVersion
            ? projOverride.nodeVersion
            : !svcOverride.nodeHome && !projOverride.nodeHome && !defaults.nodeHome && defaults.nodeVersion
              ? defaults.nodeVersion
              : undefined;
      let versionMatchedNode: DetectedNode | undefined;
      if (configuredNodeVer) {
        versionMatchedNode = matchNodeByVersion(detected.nodes, configuredNodeVer);
        if (!versionMatchedNode && !service.command) {
          preflightErrors.push(
            `项目/服务指定了 Node.js 版本 ${configuredNodeVer}，但本机未安装。请在「运行环境」一键安装 Node.js ${parseMajorVersion(configuredNodeVer) ?? configuredNodeVer}。`,
          );
        }
      }

      nodeHome =
        svcOverride.nodeHome ??
        (svcOverride.nodeVersion ? versionMatchedNode?.nodeHome : undefined) ??
        projOverride.nodeHome ??
        (projOverride.nodeVersion ? versionMatchedNode?.nodeHome : undefined) ??
        service.nodeHome ??
        defaults.nodeHome ??
        (defaults.nodeVersion ? versionMatchedNode?.nodeHome : undefined) ??
        autoMatchedNode?.nodeHome;

      if (nodeHome) {
        const nodeExe = isWin() ? "node.exe" : "node";
        const binDir = isWin() ? nodeHome : path.join(nodeHome, "bin");
        nodeBin = path.join(binDir, nodeExe);
        if (await pathExists(nodeBin)) {
          prependBins.push(binDir);
        } else if (autoMatchedNode?.nodeHome === nodeHome && autoMatchedNode?.nodeBin && (await pathExists(autoMatchedNode.nodeBin))) {
          // nodeHome may be a flat layout (nvm-windows or wrapper dirs) without bin/
          nodeBin = autoMatchedNode.nodeBin;
          prependBins.push(path.dirname(nodeBin));
        } else if (!service.command) {
          preflightErrors.push(
            `指定的 Node.js 路径无效 (${nodeHome})：找不到 ${nodeBin}。请在「运行环境」重新选择 Node 版本。`,
          );
        }
      } else if (!service.command && !configuredNodeVer) {
        preflightErrors.push(
          `未检测到可用 Node.js，无法启动前端服务 ${service.name}。请在「运行环境」一键安装 Node.js ${reqNodeMajor ?? 20} LTS。`,
        );
      }

      const pm: PackageManager =
        svcOverride.packageManager ??
        projOverride.packageManager ??
        defaults.packageManager ??
        service.packageManager ??
        "npm";
      packageManager = pm;

      const explicitPmBin =
        svcOverride.packageManagerBin ?? projOverride.packageManagerBin ?? defaults.packageManagerBin;

      if (!service.command) {
        if (explicitPmBin) {
          if (await pathExists(explicitPmBin)) {
            packageManagerBin = explicitPmBin;
          } else {
            preflightErrors.push(
              `指定的包管理器路径无效 (${explicitPmBin})。请在「运行环境」检查配置。`,
            );
          }
        } else {
          const localNpm = nodeHome && pm === "npm" ? path.join(nodeHome, isWin() ? "npm.cmd" : "bin/npm") : undefined;
          if (localNpm && await pathExists(localNpm)) {
            packageManagerBin = localNpm;
          } else {
            const pmInfo = detected.packageManagers.find((p) => p.name === pm);
            if (pmInfo?.available) packageManagerBin = pmInfo.bin;
          }
          if (!packageManagerBin) {
            preflightErrors.push(
              `未检测到前端包管理器 "${pm}"，无法启动 ${service.name}。请先安装 ${pm}（例如 npm install -g ${pm}）。`,
            );
          }
        }
      }

      if (service.hasNodeModules === false) {
        warnings.push(`未检测到 node_modules，如启动失败请先运行 ${pm} install`);
      }
      if (this.config.mirrors.npmRegistry) {
        env.npm_config_registry = this.config.mirrors.npmRegistry;
      }
      if (npmrcPath) {
        if (await pathExists(npmrcPath)) {
          env.NPM_CONFIG_USERCONFIG = npmrcPath;
          env.npm_config_userconfig = npmrcPath;
        } else {
          preflightErrors.push(
            `指定的前端 .npmrc 文件不存在 (${npmrcPath})。请在「运行环境」检查或重新选择。`,
          );
        }
      }
    }

    if (kind === "python") {
      uvBin = detected.pythons.find((p) => p.kind === "uv")?.bin;
      poetryBin = detected.pythons.find((p) => p.kind === "poetry")?.bin;
      pythonBin = detected.pythons.find((p) => p.kind === "venv" || p.kind === "system")?.bin;
      for (const bin of [uvBin, poetryBin, pythonBin]) {
        if (bin) prependBins.push(path.dirname(bin));
      }
      if (service.pythonRuntime === "uv" && !uvBin && !pythonBin) {
        preflightErrors.push(
          `未检测到 uv 或 Python，无法启动 ${service.name}。请安装 uv 或 Python 3。`,
        );
      } else if (!uvBin && !poetryBin && !pythonBin) {
        preflightErrors.push(
          `未检测到 Python / uv / poetry，无法启动 ${service.name}。`,
        );
      }
    }

    if (kind === "go") {
      goBin = detected.gos[0]?.bin;
      if (!goBin && !service.command) {
        preflightErrors.push(`未检测到 Go 工具链，无法启动 ${service.name}。请安装 Go 并加入 PATH。`);
      }
      if (goBin) {
        prependBins.push(path.dirname(goBin));
      }
    }

    if (prependBins.length > 0) {
      const pathKey = isWin() ? (env.Path !== undefined ? "Path" : "PATH") : "PATH";
      const existingPath = env[pathKey] ?? "";
      env[pathKey] = [...prependBins, existingPath].filter(Boolean).join(path.delimiter);
    }

    return {
      env,
      javaHome,
      javaBin,
      mavenBin,
      gradleBin,
      nodeHome,
      nodeBin,
      packageManager,
      packageManagerBin,
      mavenSettingsPath,
      mavenLocalRepo,
      gradleInitScript,
      gradleUserHome,
      npmrcPath,
      pythonBin,
      uvBin,
      poetryBin,
      goBin,
      preflightErrors,
      warnings,
    };
  }

  public async getInventory(
    projectsInput: Array<{ projectRoot: string; projectName: string; services: DiscoveredService[] }>,
    forceRefresh = false
  ): Promise<EnvInventory> {
    await this.loadConfig();
    const detected = await this.ensureDetected(forceRefresh);
    const projects = await Promise.all(
      projectsInput.map((p) => this.diagnoseProject(p.projectRoot, p.projectName, p.services))
    );
    return {
      detectedAt: detected.detectedAt,
      platform: process.platform,
      arch: process.arch,
      jdks: detected.jdks,
      mavens: detected.mavens,
      gradles: detected.gradles,
      nodes: detected.nodes,
      packageManagers: detected.packageManagers,
      pythons: detected.pythons,
      gos: detected.gos,
      config: this.config,
      projects,
      installJobs: this.getInstallJobs(),
    };
  }

  public getInstallJobs(): EnvInstallJob[] {
    return Array.from(this.installJobs.values()).sort((a, b) =>
      b.startedAt.localeCompare(a.startedAt)
    );
  }

  private updateJob(job: EnvInstallJob): void {
    this.installJobs.set(job.id, { ...job });
    this.onInstallJobUpdate?.({ ...job });
  }

  public resolveDownloadUrl(kind: "jdk" | "maven" | "node", version: string): { url: string; ext: "tar.gz" | "zip" } {
    const m = this.config.mirrors;
    const plat = process.platform;
    const arch = process.arch;

    if (kind === "maven") {
      const ver = version.trim() || "3.9.9";
      const base = (m.mavenBaseUrl || MIRROR_PRESETS.official.mavenBaseUrl!).replace(/\/+$/, "");
      return {
        url: `${base}/${ver}/binaries/apache-maven-${ver}-bin.tar.gz`,
        ext: "tar.gz",
      };
    }

    if (kind === "node") {
      const rawVer = version.trim() || "20.18.1";
      const withV = rawVer.startsWith("v") ? rawVer : `v${rawVer}`;
      const fullVer = /^v\d+$/.test(withV)
        ? withV === "v22" ? "v22.14.0" : withV === "v18" ? "v18.20.5" : "v20.18.1"
        : withV;
      const base = (m.nodeBaseUrl || MIRROR_PRESETS.official.nodeBaseUrl!).replace(/\/+$/, "");
      const nodeOs = plat === "win32" ? "win" : plat === "darwin" ? "darwin" : "linux";
      const nodeArch = arch === "arm64" ? "arm64" : "x64";
      const ext: "tar.gz" | "zip" = plat === "win32" ? "zip" : "tar.gz";
      return {
        url: `${base}/${fullVer}/node-${fullVer}-${nodeOs}-${nodeArch}.${ext}`,
        ext,
      };
    }

    const major = parseMajorVersion(version) ?? 17;
    const osName = plat === "win32" ? "windows" : plat === "darwin" ? "mac" : "linux";
    const archName = arch === "arm64" ? "aarch64" : "x64";
    const base = (m.adoptiumBaseUrl || MIRROR_PRESETS.official.adoptiumBaseUrl!).replace(/\/+$/, "");
    const ext: "tar.gz" | "zip" = plat === "win32" ? "zip" : "tar.gz";
    return {
      url: `${base}/binary/latest/${major}/ga/${osName}/${archName}/jdk/hotspot/normal/eclipse`,
      ext,
    };
  }

  public startInstall(input: {
    kind: "jdk" | "maven" | "node";
    version: string;
    downloadUrl?: string;
  }): EnvInstallJob {
    const id = `env-${input.kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const job: EnvInstallJob = {
      id,
      kind: input.kind,
      version: input.version,
      status: "downloading",
      progress: 5,
      message: `正在准备下载 ${input.kind.toUpperCase()} ${input.version}...`,
      startedAt: new Date().toISOString(),
    };
    this.updateJob(job);

    void this.runInstallJob(job, input.downloadUrl);
    return job;
  }

  private async runInstallJob(job: EnvInstallJob, overrideUrl?: string): Promise<void> {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), `spring-mcp-install-${job.kind}-`));
    try {
      await this.loadConfig();
      const resolved = overrideUrl
        ? { url: overrideUrl, ext: (overrideUrl.endsWith(".zip") ? "zip" : "tar.gz") as "tar.gz" | "zip" }
        : this.resolveDownloadUrl(job.kind, job.version);

      job.message = `正在从 ${resolved.url} 下载...`;
      job.progress = 15;
      this.updateJob(job);

      const res = await this.fetchImpl(resolved.url, { redirect: "follow" });
      if (!res.ok) {
        throw new Error(`下载失败: HTTP ${res.status} (${resolved.url})`);
      }

      const archivePath = path.join(tmpDir, `runtime.${resolved.ext}`);
      const arrayBuf = await res.arrayBuffer();
      await fsp.writeFile(archivePath, Buffer.from(arrayBuf));

      job.status = "extracting";
      job.progress = 65;
      job.message = `下载完成 (${Math.round(arrayBuf.byteLength / 1024)} KB)，正在解压...`;
      this.updateJob(job);

      const extractDir = path.join(tmpDir, "extracted");
      await fsp.mkdir(extractDir, { recursive: true });

      if (resolved.ext === "tar.gz") {
        await execFileAsync("tar", ["-xzf", archivePath, "-C", extractDir], {
          timeout: 120_000,
          windowsHide: true,
        });
      } else if (isWin()) {
        await execFileAsync(
          "powershell",
          [
            "-NoProfile",
            "-Command",
            `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
          ],
          { timeout: 120_000, windowsHide: true }
        );
      } else {
        await execFileAsync("unzip", ["-q", archivePath, "-d", extractDir], {
          timeout: 120_000,
          windowsHide: true,
        });
      }

      const topEntries = await fsp.readdir(extractDir, { withFileTypes: true });
      const visible = topEntries.filter((e) => !e.name.startsWith("."));
      const sourceDir =
        visible.length === 1 && visible[0].isDirectory()
          ? path.join(extractDir, visible[0].name)
          : extractDir;

      const safeVer = job.version.replace(/[^a-zA-Z0-9._-]+/g, "_");
      const targetDir = path.join(this.runtimesDir, job.kind, safeVer);
      await fsp.mkdir(path.dirname(targetDir), { recursive: true });
      await fsp.rm(targetDir, { recursive: true, force: true });
      await fsp.cp(sourceDir, targetDir, { recursive: true });

      await this.ensureDetected(true);

      job.status = "done";
      job.progress = 100;
      job.installedPath = targetDir;
      job.finishedAt = new Date().toISOString();
      job.message = `已安装 ${job.kind.toUpperCase()} ${job.version} 到 ${targetDir}`;
      this.updateJob(job);
    } catch (err) {
      job.status = "failed";
      job.error = err instanceof Error ? err.message : String(err);
      job.finishedAt = new Date().toISOString();
      job.message = `安装失败: ${job.error}`;
      this.updateJob(job);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export function isFsAvailable(): boolean {
  return typeof fs.existsSync === "function";
}
