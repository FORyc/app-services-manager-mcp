import { stripVTControlCharacters } from "node:util";
import { redactSecrets } from "../runtime/redactSecrets.js";
import { redactSecretsInText } from "../runtime/systemLogger.js";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { buildExecution, runBuildProcess } from "../runtime/projectBuilder.js";
import type { EnvManager } from "../runtime/envManager.js";
import { sanitizeRuntimeClasspath, splitClasspath } from "./directJavaLaunch.js";
import { preferReactorClasses } from "./mavenReactorClasspath.js";
import type {
  CompiledClassInfo,
  CompileServiceOptions,
  CompileServiceResult,
  CompilerDiagnostic,
  DiscoveredService,
} from "../types.js";

const MAX_FAST_JAVAC_FILES = 5;

export interface CommandRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function mavenFailureLine(line: string): string | undefined {
  const text = stripVTControlCharacters(line).trim();
  const match = /^\[(?:ERROR|FATAL)\]\s*(.*)$/i.exec(text);
  if (!match && (/^\[/.test(text) || !/could not|failed|exception|error|unable to/i.test(text))) return;
  const detail = (match?.[1] ?? text).trim();
  if (!detail || /^(?:BUILD FAILURE|->\s*\[Help|\[Help|Re-run Maven|To see the full stack trace|For more information about)/i.test(detail)) return;
  return redactSecretsInText(redactSecrets(detail)).slice(0, 300);
}

export type CommandRunner = (
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; onLine?: (line: string) => void }
) => Promise<CommandRunResult>;

interface ClasspathCacheEntry {
  pomPath: string;
  pomMtimeMs: number;
  pomHash: string;
  classpath: string;
  generatedAt: string;
}

const defaultCommandRunner: CommandRunner = (command, args, options) => {
  return runBuildProcess({ bin: command, args, cwd: options.cwd }, options.env ?? process.env,
    undefined, options.onLine, undefined, options.timeoutMs);
};

function findExecutableOnPath(names: string[], env?: NodeJS.ProcessEnv): string | null {
  const pathVal = env?.PATH || env?.Path || process.env.PATH || process.env.Path || "";
  const dirs = pathVal.split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext);
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
        } catch {
          // ignore
        }
      }
    }
  }
  return null;
}

/**
 * Parse javac, Maven, and Gradle compiler output into structured diagnostics.
 */
export function parseCompilerDiagnostics(output: string): CompilerDiagnostic[] {
  const diagnostics: CompilerDiagnostic[] = [];
  const seen = new Set<string>();
  const lines = output.split(/\r?\n/);

  const add = (diag: CompilerDiagnostic): void => {
    const key = `${diag.file}:${diag.line}:${diag.column ?? ""}:${diag.severity}:${diag.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push(diag);
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // 1. Maven format: [ERROR] /path/Foo.java:[42,15] cannot find symbol ...
    //    or [WARNING] /path/Foo.java:[42,15] ...
    const mavenMatch = /^\[(ERROR|WARNING)\]\s+(.+?\.java):\[(\d+)(?:,(\d+))?\]\s+(.+)$/.exec(line);
    if (mavenMatch) {
      add({
        file: mavenMatch[2].trim(),
        line: Number.parseInt(mavenMatch[3], 10),
        column: mavenMatch[4] ? Number.parseInt(mavenMatch[4], 10) : undefined,
        severity: mavenMatch[1] === "WARNING" ? "warning" : "error",
        message: mavenMatch[5].trim(),
      });
      continue;
    }

    // 2. Standard javac / Gradle format:
    //    /path/Foo.java:42: error: ';' expected
    //    /path/Foo.java:42:15: warning: [deprecation] ...
    const javacMatch = /^(.+?\.java):(\d+)(?::(\d+))?:\s*(error|warning):\s*(.+)$/i.exec(line);
    if (javacMatch) {
      add({
        file: javacMatch[1].trim(),
        line: Number.parseInt(javacMatch[2], 10),
        column: javacMatch[3] ? Number.parseInt(javacMatch[3], 10) : undefined,
        severity: javacMatch[4].toLowerCase() === "warning" ? "warning" : "error",
        message: javacMatch[5].trim(),
      });
      continue;
    }

    // 3. Kotlin/Gradle style: e: file:///path/Foo.kt:42:15 Unresolved reference
    const kotlinMatch = /^(e|w):\s*(?:file:\/\/)?(.+?\.(?:java|kt)):(\d+):(\d+)\s+(.+)$/.exec(line);
    if (kotlinMatch) {
      add({
        file: kotlinMatch[2].trim(),
        line: Number.parseInt(kotlinMatch[3], 10),
        column: Number.parseInt(kotlinMatch[4], 10),
        severity: kotlinMatch[1] === "w" ? "warning" : "error",
        message: kotlinMatch[5].trim(),
      });
    }
  }

  return diagnostics;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

async function walkFiles(dir: string, ext: string): Promise<string[]> {
  const out: string[] = [];
  if (!(await pathExists(dir))) return out;
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...(await walkFiles(full, ext)));
    } else if (e.isFile() && e.name.endsWith(ext)) {
      out.push(full);
    }
  }
  return out;
}

function classNameFromClassFile(classesDir: string, classFile: string): string {
  const rel = path.relative(classesDir, classFile).replace(/\\/g, "/");
  return rel.replace(/\.class$/, "").replace(/\//g, ".");
}

/**
 * Given compiled Java source files and a classes output directory, collect the
 * corresponding .class files (including inner/anonymous Foo$*.class files).
 */
export async function collectClassesForJavaFiles(
  srcMainJavaDir: string,
  classesDir: string,
  javaFiles: string[]
): Promise<CompiledClassInfo[]> {
  const results: CompiledClassInfo[] = [];
  const seen = new Set<string>();

  for (const javaFile of javaFiles) {
    const rel = path.relative(srcMainJavaDir, javaFile).replace(/\\/g, "/");
    if (rel.startsWith("..") || !rel.endsWith(".java")) continue;
    const baseRel = rel.slice(0, -".java".length);
    const dirRel = path.dirname(baseRel);
    const simpleName = path.basename(baseRel);
    const targetDir = dirRel === "." ? classesDir : path.join(classesDir, dirRel);

    try {
      const entries = await fsp.readdir(targetDir, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith(".class")) continue;
        if (e.name === `${simpleName}.class` || e.name.startsWith(`${simpleName}$`)) {
          const classFile = path.join(targetDir, e.name);
          if (seen.has(classFile)) continue;
          seen.add(classFile);
          results.push({
            className: classNameFromClassFile(classesDir, classFile),
            classFile,
            sourceFile: javaFile,
          });
        }
      }
    } catch {
      // directory not present
    }
  }

  return results;
}

/**
 * Collect .class files in classesDir whose mtimeMs >= sinceMs.
 */
async function collectRecentlyModifiedClasses(
  classesDir: string,
  sinceMs: number
): Promise<CompiledClassInfo[]> {
  const all = await walkFiles(classesDir, ".class");
  const recent: CompiledClassInfo[] = [];
  for (const classFile of all) {
    try {
      const st = await fsp.stat(classFile);
      if (st.mtimeMs >= sinceMs - 500) {
        recent.push({
          className: classNameFromClassFile(classesDir, classFile),
          classFile,
        });
      }
    } catch {
      // ignore
    }
  }
  return recent;
}

export interface FastCompilerOptions {
  stateDir: string;
  envManager?: EnvManager;
  commandRunner?: CommandRunner;
  mvndDetector?: (env?: NodeJS.ProcessEnv) => string | null;
}

export class FastCompiler {
  private readonly stateDir: string;
  private readonly envManager?: EnvManager;
  private readonly runCommand: CommandRunner;
  private readonly detectMvnd: (env?: NodeJS.ProcessEnv) => string | null;

  constructor(options: FastCompilerOptions) {
    this.stateDir = options.stateDir;
    this.envManager = options.envManager;
    this.runCommand = options.commandRunner ?? defaultCommandRunner;
    this.detectMvnd = options.mvndDetector ?? ((env) => findExecutableOnPath(["mvnd"], env));
  }

  private getClasspathCachePath(moduleDir: string): string {
    const hash = crypto.createHash("sha256").update(path.resolve(moduleDir)).digest("hex").slice(0, 16);
    return path.join(this.stateDir, "cache", "classpath", `${hash}.json`);
  }

  private async readPomFingerprint(pomPath: string): Promise<{ mtimeMs: number; hash: string } | null> {
    try {
      const [st, content] = await Promise.all([fsp.stat(pomPath), fsp.readFile(pomPath)]);
      const hash = crypto.createHash("sha256").update(content).digest("hex");
      return { mtimeMs: st.mtimeMs, hash };
    } catch {
      return null;
    }
  }

  /**
   * Fold custom mavenSettingsPath (including its content hash) and mavenLocalRepo into the
   * cache fingerprint so switching or editing settings.xml / local repo invalidates it.
   */
  private async fingerprintPomForClasspath(
    pomPath: string,
    mavenSettingsPath?: string,
    mavenLocalRepo?: string
  ): Promise<{ mtimeMs: number; hash: string } | null> {
    const rawPomFingerprint = await this.readPomFingerprint(pomPath);
    if (!rawPomFingerprint) return null;
    
    const h = crypto.createHash("sha256");
    h.update("dfs-v2:" + rawPomFingerprint.hash);
    if (mavenSettingsPath) {
      h.update("\0settings:" + mavenSettingsPath);
      try {
        h.update(await fsp.readFile(mavenSettingsPath));
      } catch {
        h.update("\0missing");
      }
    }
    if (mavenLocalRepo) {
      h.update("\0repo:" + mavenLocalRepo);
    }
    return { mtimeMs: rawPomFingerprint.mtimeMs, hash: h.digest("hex") };
  }

  private async loadValidClasspathCache(
    moduleDir: string,
    pomFingerprint: { mtimeMs: number; hash: string }
  ): Promise<ClasspathCacheEntry | null> {
    try {
      const raw = await fsp.readFile(this.getClasspathCachePath(moduleDir), "utf8");
      const entry = JSON.parse(raw) as ClasspathCacheEntry;
      if (entry.pomHash === pomFingerprint.hash) {
        return entry;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async saveClasspathCache(
    moduleDir: string,
    pomPath: string,
    pomFingerprint: { mtimeMs: number; hash: string },
    classpath: string
  ): Promise<void> {
    const cachePath = this.getClasspathCachePath(moduleDir);
    await fsp.mkdir(path.dirname(cachePath), { recursive: true });
    const entry: ClasspathCacheEntry = {
      pomPath,
      pomMtimeMs: pomFingerprint.mtimeMs,
      pomHash: pomFingerprint.hash,
      classpath,
      generatedAt: new Date().toISOString(),
    };
    await fsp.writeFile(cachePath, JSON.stringify(entry, null, 2) + "\n", "utf8");
  }

  /**
   * Detect changed .java files in a module's src/main/java compared to output classesDir.
   */
  public async detectChangedJavaFiles(
    moduleDir: string,
    classesDir: string,
    explicitFiles?: string[]
  ): Promise<string[]> {
    const srcMainJava = path.join(moduleDir, "src", "main", "java");

    if (explicitFiles && explicitFiles.length > 0) {
      const resolved: string[] = [];
      for (const f of explicitFiles) {
        const candidate = path.isAbsolute(f)
          ? f
          : (await pathExists(path.resolve(moduleDir, f)))
            ? path.resolve(moduleDir, f)
            : path.resolve(srcMainJava, f);
        if (candidate.endsWith(".java") && (await pathExists(candidate))) {
          resolved.push(candidate);
        }
      }
      return resolved;
    }

    const javaFiles = await walkFiles(srcMainJava, ".java");
    const changed: string[] = [];
    for (const jf of javaFiles) {
      const rel = path.relative(srcMainJava, jf);
      const classFile = path.join(classesDir, rel.replace(/\.java$/, ".class"));
      try {
        const [jStat, cStat] = await Promise.all([fsp.stat(jf), fsp.stat(classFile)]);
        if (jStat.mtimeMs > cStat.mtimeMs) {
          changed.push(jf);
        }
      } catch {
        // .class doesn't exist yet -> needs compile
        changed.push(jf);
      }
    }
    return changed;
  }

  private resolveJavacBinary(javaHome?: string): string {
    const exe = process.platform === "win32" ? "javac.exe" : "javac";
    if (javaHome) {
      const candidate = path.join(javaHome, "bin", exe);
      if (fs.existsSync(candidate)) return candidate;
    }
    return "javac";
  }

  private resolveMavenBinary(projectRoot: string, resolvedMavenBin?: string): string {
    if (resolvedMavenBin) return resolvedMavenBin;
    const wrapper = path.join(projectRoot, process.platform === "win32" ? "mvnw.cmd" : "mvnw");
    if (fs.existsSync(wrapper)) return wrapper;
    return process.platform === "win32" ? "mvn.cmd" : "mvn";
  }

  private resolveGradleBinary(projectRoot: string, resolvedGradleBin?: string): string {
    if (resolvedGradleBin) return resolvedGradleBin;
    const wrapper = path.join(projectRoot, process.platform === "win32" ? "gradlew.bat" : "gradlew");
    if (fs.existsSync(wrapper)) return wrapper;
    return process.platform === "win32" ? "gradle.bat" : "gradle";
  }

  public async compileService(
    service: DiscoveredService,
    serviceId: string,
    options: CompileServiceOptions
  ): Promise<CompileServiceResult> {
    const startedAt = Date.now();

    if (service.kind === "frontend" || service.kind === "python" || service.kind === "go") {
      return {
        ok: false,
        serviceId,
        strategy: "mvn",
        durationMs: Date.now() - startedAt,
        compiledClasses: [],
        errors: [],
        stdout: "",
        stderr: "",
        message: `Service "${serviceId}" is a frontend service. compile_service is for Java (Maven/Gradle) services.`,
      };
    }

    const mode = options.mode ?? "auto";
    const moduleDir =
      service.modulePath === "."
        ? service.projectRoot
        : path.resolve(service.projectRoot, service.modulePath);

    const effEnv = this.envManager
      ? await this.envManager.resolveEffectiveEnv(service)
      : undefined;
    const env: NodeJS.ProcessEnv = { ...process.env, ...(effEnv?.env ?? {}) };

    if (service.buildTool === "gradle") {
      return this.compileGradle(service, serviceId, moduleDir, env, effEnv, startedAt, options.files);
    }

    return this.compileMavenHybrid(
      service,
      serviceId,
      moduleDir,
      mode,
      env,
      effEnv,
      startedAt,
      options.files
    );
  }

  private async compileGradle(
    service: DiscoveredService,
    serviceId: string,
    moduleDir: string,
    env: NodeJS.ProcessEnv,
    effEnv: import("../runtime/envManager.js").EffectiveServiceEnv | undefined,
    startedAt: number,
    explicitFiles?: string[]
  ): Promise<CompileServiceResult> {
    const gradleBin = this.resolveGradleBinary(service.projectRoot, effEnv?.gradleBin);
    const task =
      service.modulePath === "."
        ? "compileJava"
        : `:${service.modulePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").replace(/\//g, ":")}:compileJava`;

    // 10-minute idle exit so Gradle daemon does not stay resident permanently
    const args: string[] = [];
    if (effEnv?.gradleInitScript) {
      args.push("--init-script", effEnv.gradleInitScript);
    }
    args.push(task, "-Dorg.gradle.daemon.idletimeout=600000", "--console=plain");
    const res = await this.runCommand(gradleBin, args, {
      cwd: service.projectRoot,
      env,
    });
    const combined = `${res.stdout}\n${res.stderr}`;
    const errors = parseCompilerDiagnostics(combined);
    const classesDir = path.join(moduleDir, "build", "classes", "java", "main");
    const srcMainJava = path.join(moduleDir, "src", "main", "java");

    let compiledClasses: CompiledClassInfo[] = [];
    if (res.exitCode === 0) {
      if (explicitFiles && explicitFiles.length > 0) {
        const resolved = await this.detectChangedJavaFiles(moduleDir, classesDir, explicitFiles);
        compiledClasses = await collectClassesForJavaFiles(srcMainJava, classesDir, resolved);
      }
      if (compiledClasses.length === 0) {
        compiledClasses = await collectRecentlyModifiedClasses(classesDir, startedAt);
      }
    }

    const durationMs = Date.now() - startedAt;
    const ok = res.exitCode === 0;
    return {
      ok,
      serviceId,
      strategy: "gradle",
      durationMs,
      compiledClasses,
      errors,
      stdout: res.stdout.slice(-8000),
      stderr: res.stderr.slice(-8000),
      message: ok
        ? `Gradle incremental compile succeeded for ${serviceId} (${compiledClasses.length} class file(s)) in ${durationMs}ms.`
        : `Gradle compile failed for ${serviceId} with ${errors.filter((e) => e.severity === "error").length} error(s).`,
    };
  }

  public async planIncrementalJavac(moduleDir: string, javaHome?: string, settingsPath?: string, localRepo?: string,
    files?: string[], fingerprint?: { mtimeMs: number; hash: string } | null) {
    const classesDir = path.join(moduleDir, "target", "classes");
    if (!await pathExists(classesDir)) return { reason: "target/classes does not exist yet (initial compile required)" } as const;
    const pom = fingerprint ?? await this.fingerprintPomForClasspath(path.join(moduleDir, "pom.xml"), settingsPath, localRepo);
    const cache = pom && await this.loadValidClasspathCache(moduleDir, pom);
    if (!cache) return { reason: "pom.xml changed or classpath cache not yet initialized" } as const;
    const changedFiles = await this.detectChangedJavaFiles(moduleDir, classesDir, files);
    if (changedFiles.length > MAX_FAST_JAVAC_FILES) {
      return { reason: `${changedFiles.length} Java files changed (exceeds javac-fast threshold of ${MAX_FAST_JAVAC_FILES})` } as const;
    }
    const cp = cache.classpath ? classesDir + path.delimiter + cache.classpath : classesDir;
    return { changedFiles, bin: this.resolveJavacBinary(javaHome),
      args: ["-g", "-encoding", "UTF-8", "-cp", cp, "-d", classesDir, ...changedFiles] };
  }

  private async compileMavenHybrid(
    service: DiscoveredService,
    serviceId: string,
    moduleDir: string,
    mode: "auto" | "fast" | "full",
    env: NodeJS.ProcessEnv,
    effEnv: import("../runtime/envManager.js").EffectiveServiceEnv | undefined,
    startedAt: number,
    explicitFiles?: string[]
  ): Promise<CompileServiceResult> {
    const javaHome = effEnv?.javaHome;
    const resolvedMavenBin = effEnv?.mavenBin;
    const mavenSettingsPath = effEnv?.mavenSettingsPath;
    const mavenLocalRepo = effEnv?.mavenLocalRepo;

    const pomPath = path.join(moduleDir, "pom.xml");
    const classesDir = path.join(moduleDir, "target", "classes");
    const srcMainJava = path.join(moduleDir, "src", "main", "java");
    const pomFingerprint = await this.fingerprintPomForClasspath(
      pomPath,
      mavenSettingsPath,
      mavenLocalRepo
    );
    let fallbackReason: string | undefined;
    if (mode !== "full") {
      const plan = await this.planIncrementalJavac(moduleDir, javaHome, mavenSettingsPath, mavenLocalRepo, explicitFiles, pomFingerprint);
      if (!plan.changedFiles) {
        fallbackReason = plan.reason;
      } else if (plan.changedFiles.length === 0) {
        return {
          ok: true,
          serviceId,
          strategy: "javac-fast",
          durationMs: Date.now() - startedAt,
          compiledClasses: [],
          errors: [],
          stdout: "",
          stderr: "",
          message: `No modified .java files detected for ${serviceId}; classes are already up to date.`,
        };
      } else {
        const changedFiles = plan.changedFiles;
        try {
          const javacRes = await this.runCommand(plan.bin, plan.args, { cwd: moduleDir, env });
          if (javacRes.exitCode === 0) {
            const compiledClasses = await collectClassesForJavaFiles(
              srcMainJava,
              classesDir,
              changedFiles
            );
            const durationMs = Date.now() - startedAt;
            return {
              ok: true,
              serviceId,
              strategy: "javac-fast",
              durationMs,
              compiledClasses,
              errors: parseCompilerDiagnostics(`${javacRes.stdout}\n${javacRes.stderr}`),
              stdout: javacRes.stdout.slice(-4000),
              stderr: javacRes.stderr.slice(-4000),
              message: `Fast javac compiled ${changedFiles.length} file(s) -> ${compiledClasses.length} class(es) for ${serviceId} in ${durationMs}ms (0 resident memory).`,
            };
          }
          // javac-fast failed (could be Lombok/MapStruct annotation processing or cross-file ABI)
          fallbackReason = `javac-fast exited with code ${javacRes.exitCode}; falling back to full Maven compile`;
        } catch (err) {
          buildExecution.getStore()?.signal?.throwIfAborted();
          fallbackReason = `javac-fast unavailable (${err instanceof Error ? err.message : String(err)})`;
        }
      }
    } else {
      fallbackReason = "full compile explicitly requested";
    }

    // Fallback: prefer mvnd (with 10m idle timeout) if installed, else mvn / ./mvnw
    const mvndBin = this.detectMvnd(env);
    const useMvnd = Boolean(mvndBin);
    const buildBin = mvndBin ?? this.resolveMavenBinary(service.projectRoot, resolvedMavenBin);
    const strategy: "mvnd" | "mvn" = useMvnd ? "mvnd" : "mvn";

    const args: string[] = [];
    if (useMvnd) {
      args.push("-Dmvnd.idleTimeout=10m");
    }
    if (mavenSettingsPath) {
      args.push("-s", mavenSettingsPath);
    }
    if (mavenLocalRepo) {
      args.push(`-Dmaven.repo.local=${mavenLocalRepo}`);
    }
    if (service.modulePath !== ".") {
      args.push("-pl", service.modulePath, "-am");
    }
    args.push("compile", "-DskipTests");

    const buildRes = await this.runCommand(buildBin, args, {
      cwd: service.projectRoot,
      env,
    });
    const combined = `${buildRes.stdout}\n${buildRes.stderr}`;
    const errors = parseCompilerDiagnostics(combined);
    const ok = buildRes.exitCode === 0;

    let compiledClasses: CompiledClassInfo[] = [];
    if (ok) {
      if (explicitFiles && explicitFiles.length > 0) {
        const resolved = await this.detectChangedJavaFiles(moduleDir, classesDir, explicitFiles);
        compiledClasses = await collectClassesForJavaFiles(srcMainJava, classesDir, resolved);
      }
      if (compiledClasses.length === 0) {
        compiledClasses = await collectRecentlyModifiedClasses(classesDir, startedAt);
      }

      // Refresh classpath cache in background/best-effort after a successful full compile
      if (pomFingerprint) {
        await this.refreshMavenClasspathCache(
          service,
          moduleDir,
          pomPath,
          pomFingerprint,
          buildBin,
          useMvnd,
          env,
          mavenSettingsPath,
          mavenLocalRepo
        ).catch(() => undefined);
      }
    }

    const durationMs = Date.now() - startedAt;
    return {
      ok,
      serviceId,
      strategy,
      fallbackReason,
      durationMs,
      compiledClasses,
      errors,
      stdout: buildRes.stdout.slice(-8000),
      stderr: buildRes.stderr.slice(-8000),
      message: ok
        ? `${strategy} compile succeeded for ${serviceId} (${compiledClasses.length} class file(s)) in ${durationMs}ms.`
        : `${strategy} compile failed for ${serviceId} with ${errors.filter((e) => e.severity === "error").length} error(s).`,
    };
  }

  /**
   * Resolve runtime classpath: module `target/classes` + `mvn dependency:build-classpath`
   * (cached, invalidated with pom.xml / settings.xml / local repo).
   */
  public async resolveMavenRuntimeClasspath(
    service: DiscoveredService,
    options?: {
      env?: NodeJS.ProcessEnv;
      mavenBin?: string;
      mavenSettingsPath?: string;
      mavenLocalRepo?: string;
    }
  ): Promise<string> {
    const moduleDir =
      service.modulePath === "."
        ? service.projectRoot
        : path.resolve(service.projectRoot, service.modulePath);
    const classesDir = path.join(moduleDir, "target", "classes");
    const pomPath = path.join(moduleDir, "pom.xml");
    const env = options?.env ?? process.env;
    const fingerprint = await this.fingerprintPomForClasspath(
      pomPath,
      options?.mavenSettingsPath,
      options?.mavenLocalRepo
    );
    if (!fingerprint) {
      throw new Error(
        `Unable to resolve Maven classpath for "${service.name}": ${pomPath} is missing or unreadable.`
      );
    }

    let cache = await this.loadValidClasspathCache(moduleDir, fingerprint);
    if (!cache) {
      const buildBin = this.resolveMavenBinary(service.projectRoot, options?.mavenBin);
      const failure = await this.refreshMavenClasspathCache(
        service,
        moduleDir,
        pomPath,
        fingerprint,
        buildBin,
        false,
        env,
        options?.mavenSettingsPath,
        options?.mavenLocalRepo
      );
      cache = await this.loadValidClasspathCache(moduleDir, fingerprint);
      if (!cache && failure) throw new Error(`Unable to resolve Maven classpath for "${service.name}": ${failure}`);
    }
    if (!cache) {
      throw new Error(
        `Unable to resolve Maven classpath for "${service.name}": mvn dependency:build-classpath did not produce a cache. Check -s settings.xml / -Dmaven.repo.local and that the module builds.`
      );
    }
    const joined = cache.classpath
      ? `${classesDir}${path.delimiter}${cache.classpath}`
      : classesDir;
    const { entries } = sanitizeRuntimeClasspath(splitClasspath(joined));
    return (await preferReactorClasses(entries, service.projectRoot, moduleDir, options?.mavenLocalRepo)).join(path.delimiter);
  }

  /** Drop on-disk Maven classpath cache entries belonging to a project (used on unregister). */
  public async clearClasspathCacheForProject(projectRoot: string): Promise<number> {
    const cacheDir = path.join(this.stateDir, "cache", "classpath");
    const root = path.resolve(projectRoot);
    let names: string[] = [];
    try {
      names = await fsp.readdir(cacheDir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const full = path.join(cacheDir, name);
      try {
        const raw = await fsp.readFile(full, "utf8");
        const parsed = JSON.parse(raw) as { pomPath?: string };
        const pom = typeof parsed.pomPath === "string" ? path.resolve(parsed.pomPath) : "";
        if (pom === root || pom.startsWith(root + path.sep)) {
          await fsp.unlink(full);
          removed++;
        }
      } catch {
        // ignore unreadable cache files
      }
    }
    return removed;
  }

  private async refreshMavenClasspathCache(
    service: DiscoveredService,
    moduleDir: string,
    pomPath: string,
    pomFingerprint: { mtimeMs: number; hash: string },
    buildBin: string,
    useMvnd: boolean,
    env: NodeJS.ProcessEnv,
    mavenSettingsPath?: string,
    mavenLocalRepo?: string
  ): Promise<string | undefined> {
    const tmpOut = path.join(
      path.dirname(this.getClasspathCachePath(moduleDir)),
      `cp-${process.pid}-${Date.now()}.txt`
    );
    await fsp.mkdir(path.dirname(tmpOut), { recursive: true });
    const args: string[] = [];
    if (useMvnd) args.push("-Dmvnd.idleTimeout=10m");
    if (mavenSettingsPath) args.push("-s", mavenSettingsPath);
    if (mavenLocalRepo) args.push(`-Dmaven.repo.local=${mavenLocalRepo}`);
    if (service.modulePath !== ".") args.push("-pl", service.modulePath);
    args.push(
      "dependency:tree",
      "-Dscope=runtime",
      `-DoutputFile=${tmpOut}.tree`,
      "dependency:build-classpath",
      `-Dmdep.outputFile=${tmpOut}`,
      "-DincludeScope=runtime",
      "-q"
    );

    try {
      let firstFailure: string | undefined;
      const captureFailure = (line: string) => { firstFailure ??= mavenFailureLine(line); };
      const res = await this.runCommand(buildBin, args, {
        cwd: service.projectRoot,
        env,
        timeoutMs: 60000,
        onLine: captureFailure,
      });
      if (res.exitCode !== 0) {
        if (!firstFailure) {
          for (const line of redactSecrets(res.stdout + "\n" + res.stderr).split(/\r?\n/)) captureFailure(line);
        }
        return firstFailure;
      }
      if (await pathExists(tmpOut)) {
        const cp = (await fsp.readFile(tmpOut, "utf8")).trim();
        const tree = await fsp.readFile(tmpOut + ".tree", "utf8").catch(() => "");
        const remaining = new Set(splitClasspath(cp).sort());
        const ordered: string[] = [];
        for (const line of tree.split(/\r?\n/)) {
          const coordinate = /(?:\+-|\\-)\s+([^ ()]+)/.exec(line)?.[1].split(":");
          if (!coordinate || !["compile", "runtime"].includes(coordinate.pop() ?? "")) continue;
          const version = coordinate.pop();
          const [group, artifact, , classifier] = coordinate;
          const filename = artifact + "-" + version + (classifier ? "-" + classifier : "") + ".jar";
          const suffix = "/" + group.replace(/\./g, "/") + "/" + artifact + "/" + version + "/" + filename;
          const entry = [...remaining].find(value => value.replace(/\\/g, "/").endsWith(suffix))
            ?? [...remaining].find(value => path.basename(value) === filename
              && path.basename(path.dirname(value)) === "target"
              && !path.relative(service.projectRoot, value).startsWith("..")
              && !path.isAbsolute(path.relative(service.projectRoot, value)));
          if (entry) {
            ordered.push(entry);
            remaining.delete(entry);
          }
        }
        await this.saveClasspathCache(moduleDir, pomPath, pomFingerprint, [...ordered, ...remaining].join(path.delimiter));
      }
    } finally {
      await fsp.unlink(tmpOut + ".tree").catch(() => undefined);
      await fsp.unlink(tmpOut).catch(() => undefined);
    }
  }
}
