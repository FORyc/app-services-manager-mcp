import fs from "node:fs/promises";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import type {
  BuildTool,
  DiscoveredService,
  HealthCheckResult,
  LogQueryOptions,
  LogQueryResult,
  ProjectSummary,
  ServiceRuntimeInfo,
  ServiceStatus,
  StartServiceOptions,
  StartServiceResult,
  StopServiceResult,
} from "../types.js";
import { discoverServices } from "../discovery/scanner.js";
import { RingLogBuffer } from "./logBuffer.js";
import { ProjectRegistry } from "./projectRegistry.js";
import {
  isProcessAlive,
  isWindows,
  killProcessTree,
  spawnManagedProcess,
} from "./processTree.js";
import {
  checkPortListening,
  detectExternalProcess,
  scanJpsProcesses,
} from "./processScanner.js";

const DEFAULT_READY_REGEX = /Started\s+.+\s+in\s+[0-9.]+\s+seconds/i;
const DEFAULT_START_TIMEOUT_MS = 90_000;
const BASE_DEBUG_PORT = 5005;

interface ManagedInstance {
  key: string;
  service: DiscoveredService;
  child?: ChildProcess;
  pid?: number;
  status: ServiceStatus;
  activeProfile?: string;
  debugPort?: number;
  startedAt?: string;
  lastError?: string;
  logBuffer: RingLogBuffer;
  stdoutRemainder: string;
  stderrRemainder: string;
}

export interface ServiceManagerCallbacks {
  onStatusChange?: (info: {
    projectRoot: string;
    serviceName: string;
    status: ServiceStatus;
    pid?: number;
    port?: number;
  }) => void;
  onProjectsChange?: (projects: string[]) => void;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function makeServiceKey(projectRoot: string, serviceName: string): string {
  return `${path.resolve(projectRoot)}::${serviceName}`;
}

export class ServiceManager {
  private readonly registeredProjects = new Set<string>();
  private readonly instances = new Map<string, ManagedInstance>();
  private readonly discoveryCache = new Map<string, DiscoveredService[]>();
  private readonly registry?: ProjectRegistry;
  private readonly callbacks: ServiceManagerCallbacks;
  private nextDebugPort = BASE_DEBUG_PORT;

  constructor(
    initialProjects: string[] = [],
    options?: {
      registry?: ProjectRegistry;
      callbacks?: ServiceManagerCallbacks;
    }
  ) {
    this.registry = options?.registry;
    this.callbacks = options?.callbacks ?? {};
    for (const p of initialProjects) {
      if (p.trim()) {
        this.registeredProjects.add(path.resolve(p.trim()));
      }
    }
  }

  public async loadPersistedProjects(): Promise<void> {
    if (!this.registry) return;
    const saved = await this.registry.load();
    for (const item of saved) {
      this.registeredProjects.add(path.resolve(item.path));
    }
  }

  private emitStatus(inst: ManagedInstance): void {
    this.callbacks.onStatusChange?.({
      projectRoot: inst.service.projectRoot,
      serviceName: inst.service.name,
      status: inst.status,
      pid: inst.pid,
      port: inst.service.port,
    });
  }

  private emitProjects(): void {
    this.callbacks.onProjectsChange?.(this.getRegisteredProjects());
  }

  public registerProject(projectRoot: string): string {
    const resolved = path.resolve(projectRoot);
    const isNew = !this.registeredProjects.has(resolved);
    this.registeredProjects.add(resolved);
    if (isNew) {
      void this.registry?.add(resolved);
      this.emitProjects();
    }
    return resolved;
  }

  public async importProject(
    projectRootInput: string,
    alias?: string
  ): Promise<{
    projectRoot: string;
    services: ServiceRuntimeInfo[];
    summary: ProjectSummary;
  }> {
    const resolved = path.resolve(projectRootInput);
    let stat;
    try {
      stat = await fs.stat(resolved);
    } catch {
      throw new Error(`Directory does not exist: ${resolved}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`Path is not a directory: ${resolved}`);
    }

    this.registeredProjects.add(resolved);
    if (this.registry) {
      await this.registry.add(resolved, alias);
    }

    const services = await this.listServices(resolved);
    const summaries = await this.getProjectSummaries();
    const summary =
      summaries.find((s) => s.path === resolved) ?? {
        path: resolved,
        alias,
        name: alias || path.basename(resolved),
        addedAt: new Date().toISOString(),
        totalServices: services.length,
        running: 0,
        starting: 0,
        stopped: services.length,
        failed: 0,
        externalRunning: 0,
        buildTools: [],
      };

    this.emitProjects();
    return { projectRoot: resolved, services, summary };
  }

  public async unregisterProject(
    projectRootInput: string,
    force = false
  ): Promise<{ removed: boolean; stoppedServices: string[]; message: string }> {
    const resolved = path.resolve(projectRootInput);

    // Find any managed running/starting services under this project
    const activeInstances: ManagedInstance[] = [];
    for (const inst of this.instances.values()) {
      if (
        inst.service.projectRoot === resolved &&
        inst.pid &&
        isProcessAlive(inst.pid) &&
        (inst.status === "running" || inst.status === "starting")
      ) {
        activeInstances.push(inst);
      }
    }

    if (activeInstances.length > 0 && !force) {
      const names = activeInstances.map((i) => i.service.name).join(", ");
      throw new Error(
        `Cannot remove project while managed services are running (${names}). Stop them first or pass force=true.`
      );
    }

    const stoppedServices: string[] = [];
    if (activeInstances.length > 0 && force) {
      for (const inst of activeInstances) {
        await this.stopService(resolved, inst.service.name);
        stoppedServices.push(inst.service.name);
      }
    }

    const existed = this.registeredProjects.delete(resolved);
    this.discoveryCache.delete(resolved);
    if (this.registry) {
      await this.registry.remove(resolved);
    }

    if (existed) {
      this.emitProjects();
    }

    return {
      removed: existed,
      stoppedServices,
      message: existed
        ? `Removed project ${resolved}${stoppedServices.length ? ` (stopped: ${stoppedServices.join(", ")})` : ""}.`
        : `Project ${resolved} was not registered.`,
    };
  }

  public async rescanProject(projectRootInput: string): Promise<ServiceRuntimeInfo[]> {
    const resolved = path.resolve(projectRootInput);
    this.discoveryCache.delete(resolved);
    const services = await this.listServices(resolved);
    this.emitProjects();
    return services;
  }

  public getRegisteredProjects(): string[] {
    return Array.from(this.registeredProjects);
  }

  public async getProjectSummaries(): Promise<ProjectSummary[]> {
    const projects = this.getRegisteredProjects();
    const jpsCache = await scanJpsProcesses();
    const summaries: ProjectSummary[] = [];

    for (const projPath of projects) {
      const meta = this.registry?.get(projPath);
      let services: ServiceRuntimeInfo[] = [];
      try {
        const { services: discovered } = await discoverServices(projPath);
        this.discoveryCache.set(projPath, discovered);
        for (const svc of discovered) {
          services.push(await this.buildRuntimeInfo(svc, jpsCache));
        }
      } catch {
        services = [];
      }

      const buildTools = Array.from(new Set(services.map((s) => s.buildTool))) as BuildTool[];
      summaries.push({
        path: projPath,
        alias: meta?.alias,
        name: meta?.alias || path.basename(projPath),
        addedAt: meta?.addedAt ?? new Date().toISOString(),
        totalServices: services.length,
        running: services.filter((s) => s.status === "running").length,
        starting: services.filter((s) => s.status === "starting").length,
        stopped: services.filter((s) => s.status === "stopped").length,
        failed: services.filter((s) => s.status === "failed").length,
        externalRunning: services.filter((s) => s.status === "external_running").length,
        buildTools,
      });
    }

    return summaries;
  }

  public getQuickServiceCounts(): {
    total: number;
    running: number;
    starting: number;
    stopped: number;
    failed: number;
    externalRunning: number;
  } {
    let total = 0;
    let running = 0;
    let starting = 0;
    let stopped = 0;
    let failed = 0;
    let externalRunning = 0;

    for (const proj of this.registeredProjects) {
      const cached = this.discoveryCache.get(proj);
      if (!cached) continue;
      for (const svc of cached) {
        total++;
        const inst = this.instances.get(makeServiceKey(proj, svc.name));
        const st = inst?.status ?? "stopped";
        if (st === "running") running++;
        else if (st === "starting") starting++;
        else if (st === "failed") failed++;
        else if (st === "external_running") externalRunning++;
        else stopped++;
      }
    }

    return { total, running, starting, stopped, failed, externalRunning };
  }

  private getOrCreateInstance(service: DiscoveredService): ManagedInstance {
    const key = makeServiceKey(service.projectRoot, service.name);
    const existing = this.instances.get(key);
    if (existing) {
      existing.service = service;
      return existing;
    }
    const inst: ManagedInstance = {
      key,
      service,
      status: "stopped",
      logBuffer: new RingLogBuffer(2000),
      stdoutRemainder: "",
      stderrRemainder: "",
    };
    this.instances.set(key, inst);
    return inst;
  }

  private getManagedPids(): Set<number> {
    const pids = new Set<number>();
    for (const inst of this.instances.values()) {
      if (inst.pid && (inst.status === "running" || inst.status === "starting")) {
        pids.add(inst.pid);
      }
    }
    return pids;
  }

  private allocateDebugPort(requested?: number): number {
    if (requested && requested > 0 && requested <= 65535) return requested;
    const used = new Set<number>();
    for (const inst of this.instances.values()) {
      if (inst.debugPort) used.add(inst.debugPort);
    }
    let port = this.nextDebugPort;
    while (used.has(port)) {
      port++;
    }
    this.nextDebugPort = port + 1;
    return port;
  }

  private async resolveService(
    projectRootInput: string,
    serviceName: string
  ): Promise<DiscoveredService> {
    const projectRoot = this.registerProject(projectRootInput);
    const { services } = await discoverServices(projectRoot);
    this.discoveryCache.set(projectRoot, services);

    const found = services.find((s) => s.name === serviceName);
    if (!found) {
      const available = services.map((s) => s.name).join(", ") || "(none)";
      throw new Error(
        `Service "${serviceName}" not found in ${projectRoot}. Available services: ${available}`
      );
    }
    return found;
  }

  private async buildRuntimeInfo(
    service: DiscoveredService,
    jpsCache?: Awaited<ReturnType<typeof scanJpsProcesses>>
  ): Promise<ServiceRuntimeInfo> {
    const inst = this.getOrCreateInstance(service);

    // Reconcile managed process liveness
    if ((inst.status === "running" || inst.status === "starting") && inst.pid) {
      if (!isProcessAlive(inst.pid)) {
        inst.status = "stopped";
        inst.pid = undefined;
        inst.child = undefined;
      }
    }

    let status: ServiceStatus = inst.status;
    let externalProcess = undefined;

    if (status === "stopped" || status === "failed") {
      const ext = await detectExternalProcess({
        port: service.port,
        mainClass: service.mainClass,
        managedPids: this.getManagedPids(),
        jpsCache,
      });
      if (ext) {
        status = "external_running";
        externalProcess = ext;
      }
    }

    const uptimeSeconds =
      status === "running" && inst.startedAt
        ? Math.max(0, Math.floor((Date.now() - Date.parse(inst.startedAt)) / 1000))
        : undefined;

    return {
      name: service.name,
      projectRoot: service.projectRoot,
      modulePath: service.modulePath,
      buildTool: service.buildTool,
      port: service.port,
      managementPort: service.managementPort,
      actuatorBasePath: service.actuatorBasePath,
      profiles: service.profiles,
      activeProfile: inst.activeProfile ?? service.defaultProfile,
      mainClass: service.mainClass,
      status,
      pid: inst.pid,
      debugPort: inst.debugPort,
      startedAt: inst.startedAt,
      uptimeSeconds,
      lastError: inst.lastError,
      externalProcess,
      dependsOn: service.dependsOn,
      configSource: service.configSource,
      ideaConfigName: service.ideaConfigName,
      jvmArgs: service.jvmArgs,
      programArgs: service.programArgs,
      envKeys: service.env ? Object.keys(service.env) : undefined,
    };
  }

  public async listServices(projectRootInput?: string): Promise<ServiceRuntimeInfo[]> {
    const projects = projectRootInput
      ? [this.registerProject(projectRootInput)]
      : this.getRegisteredProjects();

    if (projects.length === 0) {
      return [];
    }

    const jpsCache = await scanJpsProcesses();
    const results: ServiceRuntimeInfo[] = [];

    for (const proj of projects) {
      const { services } = await discoverServices(proj);
      this.discoveryCache.set(proj, services);
      for (const svc of services) {
        results.push(await this.buildRuntimeInfo(svc, jpsCache));
      }
    }

    return results;
  }

  private async resolveMavenExecutable(projectRoot: string, moduleDir: string): Promise<string> {
    const wrapper = isWindows() ? "mvnw.cmd" : "mvnw";
    const rootWrapper = path.join(projectRoot, wrapper);
    if (await fileExists(rootWrapper)) return rootWrapper;
    const modWrapper = path.join(moduleDir, wrapper);
    if (await fileExists(modWrapper)) return modWrapper;
    return isWindows() ? "mvn.cmd" : "mvn";
  }

  private async resolveGradleExecutable(projectRoot: string, moduleDir: string): Promise<string> {
    const wrapper = isWindows() ? "gradlew.bat" : "gradlew";
    const rootWrapper = path.join(projectRoot, wrapper);
    if (await fileExists(rootWrapper)) return rootWrapper;
    const modWrapper = path.join(moduleDir, wrapper);
    if (await fileExists(modWrapper)) return modWrapper;
    return isWindows() ? "gradle.bat" : "gradle";
  }

  private async runUpstreamBuild(
    service: DiscoveredService,
    inst: ManagedInstance
  ): Promise<void> {
    if (service.buildTool !== "maven" || service.modulePath === ".") {
      return;
    }

    const mvn = await this.resolveMavenExecutable(service.projectRoot, service.moduleDir);
    const args = ["-pl", service.modulePath, "-am", "test-compile", "-DskipTests"];
    inst.logBuffer.push(
      `[spring-mcp] Building upstream modules: ${mvn} ${args.join(" ")}`,
      "stdout",
      "startup"
    );

    await new Promise<void>((resolve, reject) => {
      const child = spawnManagedProcess(mvn, args, {
        cwd: service.projectRoot,
        shell: isWindows(),
      });

      child.stdout?.on("data", (buf: Buffer) => {
        inst.logBuffer.pushChunk(buf.toString("utf8"), "stdout");
      });
      child.stderr?.on("data", (buf: Buffer) => {
        inst.logBuffer.pushChunk(buf.toString("utf8"), "stderr");
      });
      child.once("error", (err) => reject(err));
      child.once("exit", (code) => {
        if (code === 0) {
          inst.logBuffer.push("[spring-mcp] Upstream build succeeded.", "stdout", "startup");
          resolve();
        } else {
          reject(new Error(`Upstream Maven build failed with exit code ${code}`));
        }
      });
    });
  }

  private async buildLaunchSpec(
    service: DiscoveredService,
    options: {
      profile?: string;
      debugPort?: number;
      jvmArgs?: string[];
      env?: Record<string, string>;
    }
  ): Promise<{
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    shell: boolean;
  }> {
    const mergedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(service.env ?? {}),
      ...(options.env ?? {}),
    };

    const jvmArgs: string[] = [...(service.jvmArgs ?? []), ...(options.jvmArgs ?? [])];
    if (options.debugPort) {
      jvmArgs.push(
        `-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=*:${options.debugPort}`
      );
    }

    if (service.command) {
      if (options.profile) {
        mergedEnv.SPRING_PROFILES_ACTIVE = options.profile;
      }
      if (jvmArgs.length > 0) {
        mergedEnv.JAVA_TOOL_OPTIONS = [mergedEnv.JAVA_TOOL_OPTIONS, ...jvmArgs]
          .filter(Boolean)
          .join(" ");
      }
      const extraProgArgs = service.programArgs ?? [];
      if (Array.isArray(service.command)) {
        const [cmd, ...args] = service.command;
        return {
          command: cmd,
          args: [...args, ...extraProgArgs],
          cwd: service.workingDirectory ?? service.moduleDir,
          env: mergedEnv,
          shell: false,
        };
      }
      return {
        command: service.command,
        args: [],
        cwd: service.workingDirectory ?? service.moduleDir,
        env: mergedEnv,
        shell: true,
      };
    }

    if (service.buildTool === "gradle") {
      const gradle = await this.resolveGradleExecutable(service.projectRoot, service.moduleDir);
      const task =
        service.modulePath === "."
          ? "bootRun"
          : `:${service.modulePath.split("/").join(":")}:bootRun`;
      const args = [task];
      const gradleBootArgs: string[] = [...(service.programArgs ?? [])];
      if (options.profile && !gradleBootArgs.some((a) => a.startsWith("--spring.profiles.active"))) {
        gradleBootArgs.push(`--spring.profiles.active=${options.profile}`);
      }
      if (gradleBootArgs.length > 0) {
        args.push(`--args=${gradleBootArgs.join(" ")}`);
      }
      if (jvmArgs.length > 0) {
        mergedEnv.JAVA_TOOL_OPTIONS = [mergedEnv.JAVA_TOOL_OPTIONS, ...jvmArgs]
          .filter(Boolean)
          .join(" ");
      }
      return {
        command: gradle,
        args,
        cwd: service.projectRoot,
        env: mergedEnv,
        shell: isWindows(),
      };
    }

    const mvn = await this.resolveMavenExecutable(service.projectRoot, service.moduleDir);
    const args: string[] = [];
    if (service.modulePath !== ".") {
      args.push("-pl", service.modulePath);
    }
    args.push("spring-boot:run");
    if (options.profile) {
      args.push(`-Dspring-boot.run.profiles=${options.profile}`);
    }
    if (jvmArgs.length > 0) {
      args.push(`-Dspring-boot.run.jvmArguments=${jvmArgs.join(" ")}`);
    }
    if (service.programArgs && service.programArgs.length > 0) {
      args.push(`-Dspring-boot.run.arguments=${service.programArgs.join(" ")}`);
    }
    if (service.workingDirectory) {
      args.push(`-Dspring-boot.run.workingDirectory=${service.workingDirectory}`);
    }

    return {
      command: mvn,
      args,
      cwd: service.projectRoot,
      env: mergedEnv,
      shell: isWindows(),
    };
  }

  private wireOutputStream(
    inst: ManagedInstance,
    stream: "stdout" | "stderr",
    chunk: Buffer,
    onLine: (line: string) => void
  ): void {
    const text = chunk.toString("utf8");
    const key = stream === "stdout" ? "stdoutRemainder" : "stderrRemainder";
    const combined = inst[key] + text;
    const parts = combined.split(/\r?\n/);
    inst[key] = parts.pop() ?? "";
    for (const line of parts) {
      if (line.length === 0) continue;
      inst.logBuffer.push(line, stream);
      onLine(line);
    }
  }

  public async startService(options: StartServiceOptions): Promise<StartServiceResult> {
    const service = await this.resolveService(options.projectRoot, options.serviceName);
    const current = await this.buildRuntimeInfo(service);

    if (current.status === "running" || current.status === "starting") {
      return {
        service: current,
        ready: current.status === "running",
        message: `Service "${service.name}" is already ${current.status} (managed PID ${current.pid}). Use restart_service if you want to restart it.`,
      };
    }

    if (current.status === "external_running") {
      const pidNote = current.externalProcess?.pid
        ? ` (external PID ${current.externalProcess.pid})`
        : "";
      return {
        service: current,
        ready: false,
        message: `Refusing to start "${service.name}": port ${service.port} is already occupied by an external process${pidNote}. Reuse that running service or stop it externally first.`,
      };
    }

    const inst = this.getOrCreateInstance(service);
    inst.logBuffer.clear();
    inst.stdoutRemainder = "";
    inst.stderrRemainder = "";
    inst.lastError = undefined;
    inst.status = "starting";
    this.emitStatus(inst);

    const activeProfile = options.profile ?? service.defaultProfile;
    const debugPort =
      options.debugPort ?? (options.debug ? this.allocateDebugPort() : undefined);

    inst.activeProfile = activeProfile;
    inst.debugPort = debugPort;

    const startWall = Date.now();

    if (options.buildUpstream) {
      try {
        await this.runUpstreamBuild(service, inst);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        inst.status = "failed";
        inst.lastError = msg;
        this.emitStatus(inst);
        return {
          service: await this.buildRuntimeInfo(service),
          ready: false,
          message: `Failed during upstream build for "${service.name}": ${msg}`,
          recentErrorLogs: inst.logBuffer.getRecentErrorExcerpt(25),
        };
      }
    }

    const launchSpec = await this.buildLaunchSpec(service, {
      profile: activeProfile,
      debugPort,
      jvmArgs: options.jvmArgs,
      env: options.env,
    });

    inst.logBuffer.push(
      `[spring-mcp] Starting ${service.name}: ${launchSpec.command} ${launchSpec.args.join(" ")} (cwd: ${launchSpec.cwd})`,
      "stdout",
      "startup"
    );

    const readyPattern = service.readiness?.logPattern
      ? new RegExp(service.readiness.logPattern, "i")
      : DEFAULT_READY_REGEX;

    const timeoutMs =
      options.timeoutMs ?? service.readiness?.timeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    const waitForReady = options.waitForReady ?? true;

    let resolveReady!: (result: { ok: boolean; reason: string }) => void;
    const readyPromise = new Promise<{ ok: boolean; reason: string }>((resolve) => {
      resolveReady = resolve;
    });

    let settled = false;
    const finishReady = (ok: boolean, reason: string) => {
      if (settled) return;
      settled = true;
      resolveReady({ ok, reason });
    };

    const child = spawnManagedProcess(launchSpec.command, launchSpec.args, {
      cwd: launchSpec.cwd,
      env: launchSpec.env,
      shell: launchSpec.shell,
    });

    inst.child = child;
    inst.pid = child.pid;
    inst.startedAt = new Date().toISOString();
    this.emitStatus(inst);

    const onLine = (line: string) => {
      if (!settled && readyPattern.test(line)) {
        inst.status = "running";
        inst.logBuffer.setPhase("runtime");
        this.emitStatus(inst);
        finishReady(true, "Matched startup log pattern");
      }
    };

    child.stdout?.on("data", (buf: Buffer) => this.wireOutputStream(inst, "stdout", buf, onLine));
    child.stderr?.on("data", (buf: Buffer) => this.wireOutputStream(inst, "stderr", buf, onLine));

    child.once("error", (err) => {
      inst.status = "failed";
      inst.lastError = err.message;
      inst.pid = undefined;
      inst.child = undefined;
      inst.logBuffer.push(`[spring-mcp] Spawn error: ${err.message}`, "stderr");
      this.emitStatus(inst);
      finishReady(false, `Process spawn error: ${err.message}`);
    });

    child.once("exit", (code, signal) => {
      if (inst.stdoutRemainder) {
        inst.logBuffer.push(inst.stdoutRemainder, "stdout");
        inst.stdoutRemainder = "";
      }
      if (inst.stderrRemainder) {
        inst.logBuffer.push(inst.stderrRemainder, "stderr");
        inst.stderrRemainder = "";
      }

      const wasStarting = inst.status === "starting";
      inst.child = undefined;
      inst.pid = undefined;

      if (wasStarting) {
        const reason = `Process exited prematurely (code=${code}, signal=${signal})`;
        inst.status = "failed";
        inst.lastError = reason;
        inst.logBuffer.push(`[spring-mcp] ${reason}`, "stderr");
        this.emitStatus(inst);
        finishReady(false, reason);
      } else if (inst.status === "running") {
        inst.status = code === 0 ? "stopped" : "failed";
        if (code !== 0) {
          inst.lastError = `Process exited unexpectedly (code=${code}, signal=${signal})`;
        }
        inst.logBuffer.push(
          `[spring-mcp] Process exited (code=${code}, signal=${signal})`,
          code === 0 ? "stdout" : "stderr"
        );
        this.emitStatus(inst);
      }
    });

    if (!waitForReady) {
      return {
        service: await this.buildRuntimeInfo(service),
        ready: false,
        message: `Started "${service.name}" (PID ${inst.pid}) without waiting for readiness.`,
      };
    }

    const healthUrl =
      service.readiness?.healthUrl ??
      `http://127.0.0.1:${service.managementPort ?? service.port}${service.actuatorBasePath}/health`;

    const pollInterval = setInterval(async () => {
      if (settled || inst.status !== "starting") return;
      try {
        const res = await fetch(healthUrl, { signal: AbortSignal.timeout(800) });
        if (res.ok) {
          inst.status = "running";
          inst.logBuffer.setPhase("runtime");
          this.emitStatus(inst);
          finishReady(true, `Health endpoint ${healthUrl} returned HTTP ${res.status}`);
        }
      } catch {
        // ignore until ready
      }
    }, 500);

    const timer = setTimeout(() => {
      if (!settled) {
        inst.lastError = `Timed out after ${timeoutMs}ms waiting for readiness`;
        finishReady(false, inst.lastError);
      }
    }, timeoutMs);

    const outcome = await readyPromise;
    clearInterval(pollInterval);
    clearTimeout(timer);

    const durationMs = Date.now() - startWall;
    const runtimeInfo = await this.buildRuntimeInfo(service);

    if (outcome.ok) {
      return {
        service: runtimeInfo,
        ready: true,
        startupDurationMs: durationMs,
        message: `Service "${service.name}" is running on port ${service.port} (PID ${runtimeInfo.pid}${debugPort ? `, JDWP :${debugPort}` : ""}) in ${(durationMs / 1000).toFixed(2)}s.`,
      };
    }

    return {
      service: runtimeInfo,
      ready: false,
      startupDurationMs: durationMs,
      message: `Service "${service.name}" did not become ready: ${outcome.reason}`,
      recentErrorLogs: inst.logBuffer.getRecentErrorExcerpt(25),
    };
  }

  public async stopService(
    projectRootInput: string,
    serviceName: string
  ): Promise<StopServiceResult> {
    const service = await this.resolveService(projectRootInput, serviceName);
    const current = await this.buildRuntimeInfo(service);
    const inst = this.getOrCreateInstance(service);

    if (current.status === "external_running") {
      return {
        serviceName: service.name,
        projectRoot: service.projectRoot,
        stopped: false,
        previousStatus: "external_running",
        message: `Refusing to stop "${service.name}": port ${service.port} is owned by an external process not started by spring-mcp.`,
      };
    }

    if (!inst.pid || !isProcessAlive(inst.pid)) {
      inst.status = "stopped";
      inst.pid = undefined;
      inst.child = undefined;
      this.emitStatus(inst);
      return {
        serviceName: service.name,
        projectRoot: service.projectRoot,
        stopped: true,
        previousStatus: current.status,
        message: `Service "${service.name}" is already stopped.`,
      };
    }

    const targetPid = inst.pid;
    inst.status = "stopped";
    inst.logBuffer.push(`[spring-mcp] Stopping process tree for PID ${targetPid}...`, "stdout");

    const killed = await killProcessTree(targetPid);
    inst.pid = undefined;
    inst.child = undefined;
    this.emitStatus(inst);

    return {
      serviceName: service.name,
      projectRoot: service.projectRoot,
      stopped: killed,
      previousStatus: current.status,
      message: killed
        ? `Stopped "${service.name}" (PID ${targetPid}).`
        : `Sent kill signals to "${service.name}" (PID ${targetPid}), but process may still be terminating.`,
    };
  }

  public async restartService(options: StartServiceOptions): Promise<StartServiceResult> {
    const service = await this.resolveService(options.projectRoot, options.serviceName);
    const current = await this.buildRuntimeInfo(service);

    if (current.status === "external_running") {
      return {
        service: current,
        ready: false,
        message: `Cannot restart "${service.name}": port ${service.port} is occupied by an external process not managed by spring-mcp.`,
      };
    }

    if (current.status === "running" || current.status === "starting") {
      await this.stopService(options.projectRoot, options.serviceName);
    }

    return this.startService(options);
  }

  public async getLogs(options: LogQueryOptions): Promise<LogQueryResult> {
    const service = await this.resolveService(options.projectRoot, options.serviceName);
    const inst = this.getOrCreateInstance(service);
    const res = inst.logBuffer.query({
      lines: options.lines,
      level: options.level,
      keyword: options.keyword,
      startupOnly: options.startupOnly,
    });
    return {
      serviceName: service.name,
      projectRoot: service.projectRoot,
      ...res,
    };
  }

  public async checkHealth(
    projectRootInput: string,
    serviceName: string
  ): Promise<HealthCheckResult> {
    const service = await this.resolveService(projectRootInput, serviceName);
    const runtime = await this.buildRuntimeInfo(service);

    const processAlive = runtime.pid ? isProcessAlive(runtime.pid) : false;
    const portListening = await checkPortListening(service.port);

    const actuatorPort = service.managementPort ?? service.port;
    const basePath = service.actuatorBasePath.startsWith("/")
      ? service.actuatorBasePath
      : `/${service.actuatorBasePath}`;
    const actuatorUrl =
      service.readiness?.healthUrl ??
      `http://127.0.0.1:${actuatorPort}${basePath}/health`;

    let actuatorReachable = false;
    let actuatorStatus: string | undefined;
    let actuatorBody: unknown;

    try {
      const res = await fetch(actuatorUrl, { signal: AbortSignal.timeout(1500) });
      actuatorReachable = true;
      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("application/json") || contentType.includes("+json")) {
        const body = (await res.json()) as Record<string, unknown>;
        actuatorBody = body;
        if (typeof body?.status === "string") {
          actuatorStatus = body.status;
        }
      } else {
        const text = await res.text();
        actuatorBody = text.slice(0, 500);
        actuatorStatus = res.ok ? "UP" : `HTTP_${res.status}`;
      }
    } catch {
      actuatorReachable = false;
    }

    return {
      serviceName: service.name,
      projectRoot: service.projectRoot,
      status: runtime.status,
      pid: runtime.pid,
      processAlive,
      port: service.port,
      portListening,
      actuatorUrl,
      actuatorReachable,
      actuatorStatus,
      actuatorBody,
      checkedAt: new Date().toISOString(),
    };
  }

  public async shutdownAll(): Promise<void> {
    const stops: Promise<unknown>[] = [];
    for (const inst of this.instances.values()) {
      if (inst.pid && isProcessAlive(inst.pid)) {
        stops.push(killProcessTree(inst.pid, 2000));
        inst.pid = undefined;
        inst.child = undefined;
        inst.status = "stopped";
      }
    }
    await Promise.allSettled(stops);
  }
}
