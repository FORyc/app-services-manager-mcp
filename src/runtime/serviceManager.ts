import { readPom } from "../java/mavenReactorClasspath.js";
import { springBootArguments } from "./jvmArgs.js";
import { readProcessLines } from "./processLines.js";
import { OperationHistory } from "./operationHistory.js";
import { targetIdentity } from "./targetIdentity.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import type {
  BuildProgress,
  BuildTool,
  DiscoveredService,
  HealthCheckResult,
  LaunchGroup,
  LaunchGroupRunResult,
  LogEntry,
  LogErrorsResult,
  LogFileStats,
  LogQueryOptions,
  LogQueryResult,
  PortOccupant,
  ProjectIdentity,
  ProjectSummary,
  ResolvedServiceRef,
  TargetSelector,
  SaveOverrideResult,
  ServiceParamOverride,
  ServiceRuntimeInfo,
  ServiceStatus,
  StartServiceOptions,
  StartServiceResult,
  StopServiceResult,
  LocalMiddlewareRef,
  MiddlewareStatusSnapshot,
  MiddlewareWarning,
  ArthasDebugRequest,
  ArthasDebugResult,
  ArthasSessionStatus,
  CompileServiceOptions,
  CompileServiceResult,
  HotReloadServiceOptions,
  HotReloadServiceResult,
} from "../types.js";
import { defaultLanguageRegistry, type LanguageAdapterRegistry } from "../languages/registry.js";
import { ProjectIndexStore } from "../discovery/projectIndex.js";
import { scanProjectBundleDeduped } from "../discovery/scanCoordinator.js";
import { MiddlewareProbeCache, toMiddlewareWarnings } from "./middlewareProbe.js";
import type { PluginManager } from "../plugins/pluginManager.js";
import { buildExecution, buildLabels, executeBuildCommand, inspectReadiness, readinessCounts, resolveBuildCommands, type BuildAction, type BuildRequest } from "./projectBuilder.js";
import { RingLogBuffer } from "./logBuffer.js";
import { ServiceLogStore } from "./logStore.js";
import { EnvManager, type EffectiveServiceEnv } from "./envManager.js";
import { resolveStateDir } from "./appPaths.js";
import { ArthasManager } from "../java/arthasManager.js";
import { FastCompiler } from "../java/fastCompiler.js";
import { HotSwapManager } from "../java/hotSwapManager.js";
import { buildJdwpAgentArg } from "../java/jdwpClient.js";
import { moduleOrParentHasSpringBootMavenPlugin } from "../discovery/mavenPlugin.js";
import {
  buildDirectJavaLaunchArgs,
  javaLaunchNeedsShell,
  resolveJavaExecutable,
  sanitizeRuntimeClasspath,
  shouldUseDirectJavaLaunch,
  shouldUseManifestClasspath,
  splitClasspath,
  writeManifestClasspathJar,
} from "../java/directJavaLaunch.js";
import { ProjectRegistry, directoryIdentity, computeProjectNames, normalizeAlias } from "./projectRegistry.js";
import {
  isProcessAlive,
  isWindows,
  killProcessTree,
  liveManagedPid,
  spawnManagedProcess,
} from "./processTree.js";
import {
  checkPortListening,
  detectExternalProcess,
  scanJpsProcesses,
  waitForPortIdle,
} from "./processScanner.js";
import {
  applyServiceOverride,
  ServiceOverrideStore,
  envKeysOnly,
  isOverrideEmpty,
} from "./serviceOverrides.js";
import {
  blockedByFailedUpstream,
  findDependencyCycle,
  formatCyclePath,
  LaunchGroupCycleError,
  LaunchGroupStore,
  reverseTopologicalOrder,
  topologicalSort,
} from "./launchGroups.js";
import {
  defaultKillPolicyContext,
  diagnosePort,
  listenerBelongsTo,
  listeningProcess,
  releasePort,
} from "./portOccupant.js";

const DEFAULT_START_TIMEOUT_MS = 90_000;
const BASE_DEBUG_PORT = 5005;

interface ManagedInstance {
  key: string;
  service: DiscoveredService;
  child?: ChildProcess;
  pid?: number;
  /** Last managed PID after the child exits. Only used to briefly waitForPortIdle — never a kill target. */
  lastPid?: number;
  status: ServiceStatus;
  activeProfile?: string;
  debugPort?: number;
  startedAt?: string;
  lastError?: string;
  logBuffer?: RingLogBuffer;
  pendingRestart?: boolean;
  progress?: BuildProgress;
  pendingBuild?: Promise<void>;
  cancelStart?: () => void;
  waitingOn?: string;
  waitingForService?: string;
  waitStartedAt?: number;
  waitTimeoutSec?: number;
}

export interface ServiceManagerCallbacks {
  onStatusChange?: (info: Pick<ServiceRuntimeInfo, "progress" | "needsBuild" | "missingDependencies" | "readinessIssues"> & {
    projectRoot: string;
    projectName?: string;
    serviceName: string;
    serviceId?: string;
    status: ServiceStatus;
    lastError?: string;
    pid?: number;
    port?: number;
    waitingOn?: string;
    waitingForService?: string;
    waitElapsedSec?: number;
    waitTimeoutSec?: number;
  }) => void;
  onProjectsChange?: (projects: string[]) => void;
  onLogEntry?: (info: {
    projectRoot: string;
    projectName: string;
    serviceName: string;
    serviceId: string;
    entry: LogEntry;
  }) => void;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export function mainClassToClassFile(moduleDir: string, mainClass: string): string {
  const rel = mainClass.trim().split(".").join(path.sep) + ".class";
  return path.join(moduleDir, "target", "classes", rel);
}

export async function isMainClassCompiled(moduleDir: string, mainClass: string): Promise<boolean> {
  const classesDir = path.join(moduleDir, "target", "classes");
  const classFile = mainClassToClassFile(moduleDir, mainClass);
  return (await fileExists(classesDir)) && (await fileExists(classFile));
}

function makeServiceKey(projectRoot: string, serviceName: string): string {
  return `${path.resolve(projectRoot)}::${serviceName}`;
}

export function buildMavenUpstreamArgs(
  modulePath: string,
  opts?: { mavenSettingsPath?: string; mavenLocalRepo?: string }
): string[] {
  const args: string[] = [];
  if (opts?.mavenSettingsPath) args.push("-s", opts.mavenSettingsPath);
  if (opts?.mavenLocalRepo) args.push(`-Dmaven.repo.local=${opts.mavenLocalRepo}`);
  args.push("-pl", modulePath, "-am", "install", "-DskipTests");
  return args;
}

function fetchLocalHealth(rawUrl: string, timeoutMs: number): Promise<Response> {
  const url = new URL(rawUrl);
  if (!["http:", "https:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) {
    throw new Error("健康检查地址必须是无凭据的本机 HTTP 地址");
  }
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return fetch(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
}

export async function probeRuntime(service: Pick<DiscoveredService, "readiness" | "kind" | "managementPort" | "port" | "actuatorBasePath">, processState: import("../types.js").RuntimeReadiness["processState"], managedPid?: number): Promise<import("../types.js").RuntimeReadiness> {
  const base = { processState, ownershipSuspect: false, managedPid, readinessCheckedAt: new Date().toISOString() };
  if (!managedPid) return { ...base, readinessState: "unknown", readinessEvidence: "none", readinessDetail: "尚无就绪证据" };
  const endpoint = service.readiness?.healthUrl ?? (!service.kind || service.kind === "spring-boot"
    ? `http://127.0.0.1:${service.managementPort ?? service.port}${service.actuatorBasePath}/health` : undefined);
  let port = service.port;
  let url: URL | undefined;
  try {
    if (endpoint) {
      url = new URL(endpoint);
      port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    }
    const host = url?.hostname === "[::1]" ? "::1" : "127.0.0.1";
    const occupant = await listeningProcess(port, host);
    if (occupant) {
      const listenerPid = occupant.pid;
      const owned = listenerPid ? await listenerBelongsTo(managedPid, listenerPid) : undefined;
      if (owned === false) return { ...base, listenerPid, ownershipSuspect: true, readinessState: "ownership_suspect", readinessEvidence: "pid_mismatch", readinessDetail: `受管 PID ${managedPid} 与监听 PID ${listenerPid} 归属不符` };
      if (!owned) return { ...base, listenerPid, readinessState: "unknown", readinessEvidence: "unknown", readinessDetail: "无法验证进程归属" };
      if (!url) return { ...base, listenerPid, readinessState: "port_listening", readinessEvidence: "port_listening", readinessDetail: `已监听 TCP 127.0.0.1:${port}` };
      const res = await fetchLocalHealth(url.href, 800).catch(() => undefined);
      await res?.body?.cancel().catch(() => {});
      if ((await listeningProcess(port, host))?.pid !== listenerPid) return { ...base, readinessState: "unknown", readinessEvidence: "unknown", readinessDetail: "监听进程已变化，等待重新检测" };
      if (!res?.ok && !service.readiness?.healthUrl) return { ...base, listenerPid, readinessState: "port_listening", readinessEvidence: "port_listening", readinessDetail: `受管进程已监听 TCP ${host}:${port}，未检测到可用的健康端点` };
      if (res?.ok) return { ...base, listenerPid, readinessState: "ready", readinessEvidence: "health_endpoint", readinessDetail: `HTTP ${url.pathname} ${res.status}` };
    }
  } catch { /* 暂无健康响应。 */ }
  return { ...base, readinessState: "pending", readinessEvidence: "none", readinessDetail: "尚无就绪证据" };
}

export class ServiceManager {
  public readonly history = new OperationHistory();
  private readonly removalGeneration = new Map<string, number>();
  private readonly directoryIds = new Map<string, string>();
  private readonly registeredProjects = new Set<string>();
  private readonly instances = new Map<string, ManagedInstance>();
  private readonly projectLogs = new Map<string, RingLogBuffer>();
  private readonly discoveryCache = new Map<string, DiscoveredService[]>();
  private readonly scanInflight = new Map<string, Promise<DiscoveredService[]>>();
  private readonly projectIndex: ProjectIndexStore;
  public readonly middlewareProbe: MiddlewareProbeCache;
  private readonly registry?: ProjectRegistry;
  private readonly logStore?: ServiceLogStore;
  private readonly envManager?: EnvManager;
  private readonly languageRegistry: LanguageAdapterRegistry;
  private readonly pluginManager?: PluginManager;
  private readonly stateDir: string;
  public readonly arthasManager: ArthasManager;
  public readonly fastCompiler: FastCompiler;
  public readonly hotSwapManager: HotSwapManager;
  private readonly callbacks: ServiceManagerCallbacks;
  private nextDebugPort = BASE_DEBUG_PORT;
  public readonly overrideStore: ServiceOverrideStore;
  public readonly launchGroupStore: LaunchGroupStore;

  constructor(
    initialProjects: string[] = [],
    options?: {
      stateDir?: string;
      registry?: ProjectRegistry;
      logStore?: ServiceLogStore;
      envManager?: EnvManager;
      languageRegistry?: LanguageAdapterRegistry;
      pluginManager?: PluginManager;
      callbacks?: ServiceManagerCallbacks;
    }
  ) {
    this.registry = options?.registry;
    this.logStore = options?.logStore;
    this.envManager = options?.envManager;
    this.languageRegistry = options?.languageRegistry ?? defaultLanguageRegistry;
    this.pluginManager = options?.pluginManager;
    this.stateDir = options?.stateDir ?? resolveStateDir();
    this.projectIndex = new ProjectIndexStore(this.stateDir);
    this.middlewareProbe = new MiddlewareProbeCache();
    this.callbacks = options?.callbacks ?? {};
    this.overrideStore = new ServiceOverrideStore(this.stateDir);
    this.launchGroupStore = new LaunchGroupStore(this.stateDir);
    this.arthasManager = new ArthasManager({
      stateDir: this.stateDir,
      envManager: this.envManager,
      onSessionChange: (projectRoot, serviceName) => {
        const inst = this.instances.get(makeServiceKey(projectRoot, serviceName));
        if (inst) this.emitStatus(inst);
      },
    });
    this.fastCompiler = new FastCompiler({
      stateDir: this.stateDir,
      envManager: this.envManager,
    });
    this.hotSwapManager = new HotSwapManager({
      compiler: this.fastCompiler,
      arthasManager: this.arthasManager,
    });
    for (const p of initialProjects) {
      if (p.trim()) {
        const root = path.resolve(p.trim());
        try { this.directoryIds.set(root, directoryIdentity(root)); } catch { /* 离线项目保留在列表 */ }
        this.registeredProjects.add(root);
      }
    }
  }

  public async loadPersistedProjects(): Promise<void> {
    if (!this.registry) return;
    const saved = await this.registry.load();
    for (const item of saved) {
      if (item.identity) this.directoryIds.set(path.resolve(item.path), item.identity);
      this.registeredProjects.add(path.resolve(item.path));
    }
  }

  private emitStatus(inst: ManagedInstance): void {
    const projectName = this.getProjectName(inst.service.projectRoot);
    this.callbacks.onStatusChange?.({
      projectRoot: inst.service.projectRoot,
      projectName,
      serviceName: inst.service.name,
      serviceId: `${projectName}/${inst.service.name}`,
      status: inst.status,
      lastError: inst.lastError,
      progress: inst.status === "starting" ? inst.progress : undefined,
      pid: inst.pid,
      port: inst.service.port,
      waitingOn: inst.waitingOn,
      waitingForService: inst.waitingForService,
      waitElapsedSec: inst.waitStartedAt ? Math.floor((Date.now() - inst.waitStartedAt) / 1000) : undefined,
      waitTimeoutSec: inst.waitTimeoutSec,
    });
  }

  private emitProjects(): void {
    this.callbacks.onProjectsChange?.(this.getRegisteredProjects());
  }

  public registerProject(projectRoot: string): string {
    const resolved = path.resolve(projectRoot);
    const isNew = !this.registeredProjects.has(resolved);
    if (isNew) {
      const id = directoryIdentity(resolved);
      for (const [root, existing] of this.directoryIds) {
        if (existing === id && root !== resolved) throw new Error("同一目录已使用另一工作树路径注册");
      }
      this.directoryIds.set(resolved, id);
      this.registeredProjects.add(resolved);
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

    const id = directoryIdentity(resolved);
    for (const [root, existing] of this.directoryIds) {
      if (existing === id && root !== resolved) throw new Error("同一目录已使用另一工作树路径注册");
    }
    this.directoryIds.set(resolved, id);
    const normalizedAlias = normalizeAlias(alias);
    if (normalizedAlias) {
      const conflict = await this.aliasConflict(normalizedAlias, resolved);
      if (conflict) {
        throw new Error(`Alias "${normalizedAlias}" conflicts with existing project "${conflict}". Choose a unique alias.`);
      }
    }

    this.registeredProjects.add(resolved);
    if (this.registry) {
      await this.registry.add(resolved, normalizedAlias);
    }

    this.discoveryCache.delete(resolved);
    await this.projectIndex.remove(resolved);
    this.middlewareProbe.clear(resolved);
    const services = await this.listServices(resolved);
    const summaries = await this.getProjectSummaries();
    const summary =
      summaries.find((s) => s.path === resolved) ?? {
        path: resolved,
        alias: normalizedAlias,
        projectRoot: resolved,
        projectName: this.getProjectName(resolved),
        name: this.getProjectName(resolved),
        addedAt: new Date().toISOString(),
        ...readinessCounts(services),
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
        (inst.child || inst.status === "starting")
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
        const result = await this.stopService(resolved, inst.service.name);
        if (!result.stopped) throw new Error(result.message);
        stoppedServices.push(inst.service.name);
      }
    }

    this.removalGeneration.set(resolved, (this.removalGeneration.get(resolved) ?? 0) + 1);
    const existed = this.registeredProjects.delete(resolved);
    this.directoryIds.delete(resolved);
    this.projectLogs.delete(resolved);
    this.discoveryCache.delete(resolved);
    this.middlewareProbe.clear(resolved);
    for (const [key, inst] of [...this.instances.entries()]) {
      if (path.resolve(inst.service.projectRoot) === resolved) {
        inst.logBuffer = undefined;
        this.instances.delete(key);
      }
    }
    await this.projectIndex.remove(resolved);
    await this.fastCompiler.clearClasspathCacheForProject(resolved);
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
    await this.projectIndex.remove(resolved);
    this.middlewareProbe.clear(resolved);
    const services = this.registeredProjects.has(resolved) ? await this.listServices(resolved) : [];
    this.emitProjects();
    return services;
  }

  public getLanguageRegistry(): LanguageAdapterRegistry {
    return this.languageRegistry;
  }

  public getPluginManager(): PluginManager | undefined {
    return this.pluginManager;
  }

  public getRegisteredProjects(): string[] {
    return Array.from(this.registeredProjects);
  }

  public getProjectIndex(): ProjectIndexStore {
    return this.projectIndex;
  }

  private currentAdapterIds(): string[] {
    return this.languageRegistry.list().map((a) => a.id).sort();
  }

  /** Discover services from project-index.json when mtimes match; otherwise fork a short-lived scanner. */
  private async loadDiscovered(projectRoot: string, force = false): Promise<DiscoveredService[]> {
    const resolved = path.resolve(projectRoot);
    const generation = this.removalGeneration.get(resolved);
    if (generation && !this.registeredProjects.has(resolved)) return [];
    const adapterIds = this.currentAdapterIds();
    if (!force) {
      const fresh = await this.projectIndex.getEntryIfFresh(resolved, adapterIds);
      if (generation !== this.removalGeneration.get(resolved)) return [];
      if (fresh) {
        this.discoveryCache.set(resolved, fresh.services);
        return fresh.services;
      }
    }
    const inflightKey = JSON.stringify([resolved, generation, adapterIds]);
    const existing = this.scanInflight.get(inflightKey);
    if (existing) return existing;
    const p = (async () => {
      const bundle = await scanProjectBundleDeduped(resolved, adapterIds);
      if (generation !== this.removalGeneration.get(resolved)) return [];
      await this.projectIndex.put(resolved, bundle.services, undefined, adapterIds, bundle.middleware);
      this.discoveryCache.set(resolved, bundle.services);
      return bundle.services;
    })().finally(() => {
      this.scanInflight.delete(inflightKey);
    });
    this.scanInflight.set(inflightKey, p);
    return p;
  }

  public async getMiddlewareRefs(projectRoot?: string): Promise<LocalMiddlewareRef[]> {
    const roots = projectRoot
      ? [path.resolve(projectRoot)]
      : this.getRegisteredProjects();
    const refs: LocalMiddlewareRef[] = [];
    for (const root of roots) {
      await this.loadDiscovered(root);
      const entry = await this.projectIndex.get(root);
      for (const item of entry?.middleware ?? []) refs.push(item);
    }
    return refs;
  }

  public async probeMiddleware(options?: {
    projectRoot?: string;
    serviceName?: string;
    refresh?: boolean;
  }): Promise<MiddlewareStatusSnapshot> {
    if (!options?.projectRoot) {
      const roots = this.getRegisteredProjects();
      const snaps: MiddlewareStatusSnapshot[] = [];
      for (const root of roots) {
        snaps.push(await this.probeMiddleware({ ...options, projectRoot: root }));
      }
      const items = snaps.flatMap((s) => s.items);
      const online = items.filter((i) => i.online).length;
      return {
        items,
        online,
        total: items.length,
        offline: items.length - online,
        checkedAt: new Date().toISOString(),
        fromCache: snaps.length > 0 && snaps.every((s) => s.fromCache),
      };
    }
    const projectRoot = path.resolve(options.projectRoot);
    const refs = await this.getMiddlewareRefs(projectRoot);
    const snap = await this.middlewareProbe.probe(refs, { projectRoot, refresh: options?.refresh });
    if (!options?.serviceName) return snap;
    const items = snap.items.filter((i) => !i.serviceName || i.serviceName === options.serviceName);
    const online = items.filter((i) => i.online).length;
    return {
      ...snap,
      items,
      online,
      total: items.length,
      offline: items.length - online,
    };
  }

  public async collectMiddlewareWarnings(
    projectRoot: string,
    serviceName?: string
  ): Promise<MiddlewareWarning[]> {
    const snap = await this.probeMiddleware({ projectRoot, serviceName });
    return toMiddlewareWarnings(snap.items);
  }

  private createLogBuffer(service: Pick<DiscoveredService, "projectRoot" | "name">): RingLogBuffer {
    return new RingLogBuffer(2000, (entry) => {
      const projectName = this.getProjectName(service.projectRoot);
      this.history.append(entry.message);
      this.logStore?.append(projectName, service.name, entry);
      this.callbacks.onLogEntry?.({
        projectRoot: service.projectRoot,
        projectName,
        serviceName: service.name,
        serviceId: `${projectName}/${service.name}`,
        entry,
      });
    });
  }

  private logs(inst: ManagedInstance): RingLogBuffer {
    if (!inst.logBuffer) inst.logBuffer = this.createLogBuffer(inst.service);
    return inst.logBuffer;
  }

  /** Ordered list of registered projects (persisted order first, then session-only ones). */
  private orderedProjectPaths(): string[] {
    const ordered: string[] = [];
    if (this.registry) {
      for (const item of this.registry.list()) {
        const p = path.resolve(item.path);
        if (this.registeredProjects.has(p) && !ordered.includes(p)) ordered.push(p);
      }
    }
    for (const p of this.registeredProjects) {
      if (!ordered.includes(p)) ordered.push(p);
    }
    return ordered;
  }

  private getProjectNameMap(): Map<string, string> {
    return computeProjectNames(
      this.orderedProjectPaths().map((p) => ({ path: p, alias: this.registry?.get(p)?.alias }))
    );
  }

  public getProjectName(projectRoot: string): string {
    const resolved = path.resolve(projectRoot);
    return this.getProjectNameMap().get(resolved) ?? path.basename(resolved);
  }

  public listProjectIdentities(): ProjectIdentity[] {
    const names = this.getProjectNameMap();
    return this.orderedProjectPaths().map((p) => {
      const meta = this.registry?.get(p);
      return {
        projectRoot: p,
        projectName: names.get(p) ?? path.basename(p),
        alias: meta?.alias,
        addedAt: meta?.addedAt,
      };
    });
  }

  /**
   * Resolve a project reference: absolute/relative path, unique projectName, or alias.
   */
  public resolveProjectRef(ref: string): string {
    const raw = ref.trim();
    if (!raw) throw new Error("Project reference is empty");
    const identities = this.listProjectIdentities();
    const lower = raw.toLowerCase();
    const byName = identities.filter((p) => p.projectName.toLowerCase() === lower);
    if (byName.length === 1) return byName[0].projectRoot;

    const resolved = path.resolve(raw);
    if (this.registeredProjects.has(resolved)) return resolved;

    const looksLikePath = /[\\/]/.test(raw) || path.isAbsolute(raw);
    if (looksLikePath) return resolved;

    const byAlias = identities.filter((p) => (p.alias ?? "").toLowerCase() === lower);
    if (byAlias.length === 1) return byAlias[0].projectRoot;

    const known = identities.map((p) => `${p.projectName} (${p.projectRoot})`).join(", ") || "(none)";
    throw new Error(`Unknown project "${raw}". Registered projects: ${known}`);
  }

  private async aliasConflict(alias: string, exceptRoot: string): Promise<string | undefined> {
    const lower = alias.toLowerCase();
    for (const id of this.listProjectIdentities()) {
      if (id.projectRoot === exceptRoot) continue;
      if (
        id.projectName.toLowerCase() === lower ||
        (id.alias ?? "").toLowerCase() === lower ||
        path.basename(id.projectRoot).toLowerCase() === lower
      ) {
        return id.projectName;
      }
    }
    return undefined;
  }

  /** Rename a project's alias (empty string clears it). Rejects aliases that collide with another project. */
  public async setProjectAlias(
    projectRef: string,
    alias: string | undefined
  ): Promise<ProjectSummary> {
    const resolved = this.resolveProjectRef(projectRef);
    const normalized = normalizeAlias(alias);
    if (normalized) {
      const conflict = await this.aliasConflict(normalized, resolved);
      if (conflict) {
        throw new Error(`Alias "${normalized}" conflicts with existing project "${conflict}". Choose a unique alias.`);
      }
    }
    this.registeredProjects.add(resolved);
    if (this.registry) await this.registry.setAlias(resolved, normalized);
    this.emitProjects();
    const summaries = await this.getProjectSummaries();
    const found = summaries.find((s) => s.path === resolved);
    if (!found) throw new Error(`Project not found: ${resolved}`);
    return found;
  }

  /**
   * Resolve a service reference across projects.
   * 1. If project / projectRoot is given, resolve strictly inside that project.
   * 2. Else if serviceName is "<projectName>/<name>", resolve strictly to that project.
   * 3. Else search all registered projects; error if ambiguous.
   */
  public async resolveServiceRef(input: TargetSelector, options?: { allowProjectLogs?: boolean }): Promise<ResolvedServiceRef> {
    if (input.targetId) {
      const parts = input.targetId.split("/");
      const root = decodeURIComponent(parts[0]);
      if (parts.length !== 2 || !this.getRegisteredProjects().includes(root)) throw new Error("目标标识无效");
      for (const selector of [input.projectRoot, input.projectId, input.project]) {
        if (selector && this.resolveProjectRef(selector) !== root) throw new Error("目标标识与工作树不一致");
      }
      const name = decodeURIComponent(parts[1]);
      if (name === "@project") return { projectRoot: root, ...targetIdentity(root, this.getProjectName(root), name) };
      return this.resolveServiceRef({ projectRoot: root, serviceName: name });
    }
    const rawName = (input.serviceId ?? input.service ?? input.name ?? input.serviceName ?? "").trim();
    if (!rawName) throw new Error("serviceName is required");
    const projectRef = (input.projectId ?? input.project ?? input.projectRoot ?? "").trim();
    const identities = this.listProjectIdentities();

    const findInProject = async (projectRoot: string, name: string): Promise<ResolvedServiceRef> => {
      const projectName = this.getProjectName(projectRoot);
      if (options?.allowProjectLogs && (name === "@project" || name === projectName + "/@project")) {
        if (!this.registeredProjects.has(projectRoot)) throw new Error("项目未导入");
        return { projectRoot, ...targetIdentity(projectRoot, projectName, "@project") };
      }
      const services = await this.loadDiscovered(projectRoot);
      this.discoveryCache.set(projectRoot, services);
      let match = services.find((s) => s.name === name);
      if (!match && name.startsWith(projectName + "/")) {
        match = services.find((s) => s.name === name.slice(projectName.length + 1));
      }
      if (!match) {
        const available = services.map((s) => `${projectName}/${s.name}`).join(", ") || "(none)";
        throw new Error(
          `Service "${name}" not found in project "${projectName}" (${projectRoot}). Available: ${available}`
        );
      }
      return {
        projectRoot,
        ...targetIdentity(projectRoot, projectName, match.name),
      };
    };

    if (projectRef) {
      const projectRoot = this.resolveProjectRef(projectRef);
      return findInProject(projectRoot, rawName);
    }

    // "<projectName>/<name>" — match the longest projectName prefix
    const prefixMatches = identities
      .filter((p) => rawName.toLowerCase().startsWith(p.projectName.toLowerCase() + "/"))
      .sort((a, b) => b.projectName.length - a.projectName.length);
    if (prefixMatches.length > 0) {
      const proj = prefixMatches[0];
      const rest = rawName.slice(proj.projectName.length + 1);
      return findInProject(proj.projectRoot, rest);
    }

    // Bare name: search across all registered projects
    const matches: ResolvedServiceRef[] = [];
    for (const proj of identities) {
      let services: DiscoveredService[] = [];
      try {
        services = await this.loadDiscovered(proj.projectRoot);
        this.discoveryCache.set(proj.projectRoot, services);
      } catch {
        continue;
      }
      for (const s of services) {
        if (s.name === rawName) {
          matches.push({
            projectRoot: proj.projectRoot,
            ...targetIdentity(proj.projectRoot, proj.projectName, s.name),
          });
        }
      }
    }
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const ids = matches.map((m) => m.serviceId).join(", ");
      throw Object.assign(new Error(
        `Ambiguous service name "${rawName}" found in multiple projects: ${ids}. Please specify "project" or pass the full serviceId.`
      ), { code: "AMBIGUOUS_TARGET", candidates: matches.map(({ projectRoot, ...identity }) => identity) });
    }
    throw new Error(
      `Service "${rawName}" not found in any registered project. Use list_services to see available serviceIds.`
    );
  }

  public async getProjectSummaries(): Promise<ProjectSummary[]> {
    const projects = this.getRegisteredProjects();
    const jpsCache = await scanJpsProcesses();
    const summaries: ProjectSummary[] = [];

    const nameMap = this.getProjectNameMap();
    for (const projPath of projects) {
      const meta = this.registry?.get(projPath);
      const projectName = nameMap.get(projPath) ?? path.basename(projPath);
      let services: ServiceRuntimeInfo[] = [];
      try {
        const discovered = await this.loadDiscovered(projPath);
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
        projectRoot: projPath,
        alias: meta?.alias,
        projectName,
        name: projectName,
        addedAt: meta?.addedAt ?? new Date().toISOString(),
        ...readinessCounts(services),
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
    };
    this.instances.set(key, inst);
    return inst;
  }

  private getManagedPids(): Set<number> {
    const pids = new Set<number>();
    for (const inst of this.instances.values()) {
      const pid = liveManagedPid(inst);
      if (pid) pids.add(pid);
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
    const projectRoot = path.resolve(projectRootInput);
    const services = await this.loadDiscovered(projectRoot);
    this.discoveryCache.set(projectRoot, services);

    const found = services.find((s) => s.name === serviceName);
    if (!found) {
      const available = services.map((s) => s.name).join(", ") || "(none)";
      throw new Error(
        `Service "${serviceName}" not found in ${projectRoot}. Available services: ${available}`
      );
    }
    return this.withUiOverride(found);
  }

  private async withUiOverride(service: DiscoveredService): Promise<DiscoveredService> {
    const ov = await this.overrideStore.get(service.projectRoot, service.name);
    return applyServiceOverride(service, ov);
  }

  /** Fill projectName / serviceId on runtime views using the current unique project names. */
  public attachProjectIdentity<T extends { projectRoot: string; name?: string; serviceName?: string }>(
    items: T[]
  ): Array<T & { projectName: string; serviceId: string }> {
    const names = this.getProjectNameMap();
    return items.map((item) => {
      const rootPath = path.resolve(item.projectRoot);
      const projectName = names.get(rootPath) ?? path.basename(rootPath);
      const svcName = item.name ?? item.serviceName ?? "";
      return { ...item, ...targetIdentity(rootPath, projectName, svcName) };
    });
  }

  private async buildRuntimeInfo(
    service: DiscoveredService,
    jpsCache?: Awaited<ReturnType<typeof scanJpsProcesses>>
  ): Promise<ServiceRuntimeInfo> {
    const inst = this.getOrCreateInstance(service);

    // Spawn and close callbacks own the child lifecycle, including the pre-spawn window.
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
      (status === "running" || status === "starting") && inst.startedAt
        ? Math.max(0, Math.floor((Date.now() - Date.parse(inst.startedAt)) / 1000))
        : undefined;

    const identityProjectName = this.getProjectName(service.projectRoot);
    const readiness = await inspectReadiness(service);
    if (readiness.readinessIssues.length) {
      const env = await this.envManager?.resolveEffectiveEnv(service);
      for (const issue of readiness.readinessIssues) {
        const commands = await resolveBuildCommands(service, issue.action, false, {}, env);
        issue.commandPreview = commands.map(cmd => [cmd.bin,...cmd.args].join(" ")).join(" && ");
      }
    }
    const envWarnings: string[] = [];
    if (service.kind === "frontend" && readiness.missingDependencies) {
      envWarnings.push("缺少 node_modules");
    }
    const storedOverride = await this.overrideStore.get(service.projectRoot, service.name);
    const publicOverride = storedOverride
      ? {
          ...storedOverride,
          env: storedOverride.env ? Object.fromEntries(envKeysOnly(storedOverride.env).map((k) => [k, "***"])) : undefined,
        }
      : undefined;
    const portOccupant: PortOccupant | undefined =
      status === "external_running"
        ? {
            port: service.port,
            pid: externalProcess?.pid,
            canKill: false,
          }
        : undefined;
    const managedPid = liveManagedPid(inst);
    const processState = inst.status === "starting" && managedPid ? "running"
      : inst.status === "external_running" || (inst.status === "starting" && !inst.child) ? "stopped" : inst.status;
    const target = targetIdentity(service.projectRoot, identityProjectName, service.name);
    return {
      name: service.name,
      kind: service.kind ?? "spring-boot",
      ...target,
      ...this.history.snapshot(target.targetId),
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
      progress: inst.status === "starting" ? inst.progress : undefined,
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
      framework: service.framework,
      packageManager: service.packageManager,
      scripts: service.scripts,
      defaultScript: service.defaultScript,
      activeScript: service.kind === "frontend" ? (inst.activeProfile ?? service.defaultScript) : undefined,
      ...readiness,
      ...(portOccupant ? {
        processState: "stopped" as const, readinessCheckedAt: new Date().toISOString(), ownershipSuspect: true,
        readinessState: "ownership_suspect" as const, readinessEvidence: "pid_mismatch" as const,
        readinessDetail: "端口由非受管进程监听", listenerPid: (await listeningProcess(service.port))?.pid,
      } : await probeRuntime(service, processState, managedPid)),
      requiredJavaVersion: service.requiredJavaVersion,
      requiredNodeVersion: service.requiredNodeVersion,
      pythonFramework: service.pythonFramework,
      pythonRuntime: service.pythonRuntime,
      envWarnings: envWarnings.length > 0 ? envWarnings : undefined,
      arthasAttached: this.arthasManager.isAttached(service.projectRoot, service.name).attached || undefined,
      arthasHttpPort: this.arthasManager.isAttached(service.projectRoot, service.name).httpPort,
      hasOverride: Boolean(storedOverride),
      override: publicOverride,
      pendingRestart: inst.pendingRestart || undefined,
      waitingOn: inst.waitingOn,
      waitingForService: inst.waitingForService,
      waitElapsedSec: inst.waitStartedAt ? Math.floor((Date.now() - inst.waitStartedAt) / 1000) : undefined,
      waitTimeoutSec: inst.waitTimeoutSec,
      portOccupant,
    };
  }

  public async getProjectsWithServices(): Promise<
    Array<{ projectRoot: string; projectName: string; services: DiscoveredService[] }>
  > {
    const projects = this.getRegisteredProjects();
    return Promise.all(
      projects.map(async (projectRoot) => {
        const services = await this.loadDiscovered(projectRoot);
        return {
          projectRoot,
          projectName: this.getProjectName(projectRoot),
          services,
        };
      })
    );
  }

  public async listServices(projectRootInput?: string): Promise<ServiceRuntimeInfo[]> {
    const projects = projectRootInput
      ? [this.resolveProjectRef(projectRootInput)]
      : this.getRegisteredProjects();

    if (projects.length === 0) {
      return [];
    }

    const jpsCache = await scanJpsProcesses();
    const results: ServiceRuntimeInfo[] = [];

    for (const proj of projects) {
      const services = await this.loadDiscovered(proj);
      for (const svc of services) {
        results.push(await this.buildRuntimeInfo(await this.withUiOverride(svc), jpsCache));
      }
    }

    return this.attachProjectIdentity(results);
  }

  private assertBuildRoot(projectRoot: string) {
    if (!this.registeredProjects.has(projectRoot)) throw new Error("项目未导入");
    const identity = directoryIdentity(projectRoot);
    const previous = this.directoryIds.get(projectRoot);
    if (previous && previous !== identity) throw new Error("项目目录已被替换，请重新导入");
    this.directoryIds.set(projectRoot, identity);
  }

  public async runBuild(projectRoot: string, serviceName: string | undefined, action: BuildAction, options: BuildRequest, signal: AbortSignal, setCancellable?: (enabled: boolean) => void) {
    this.assertBuildRoot(projectRoot);
    const targets = serviceName ? [await this.resolveService(projectRoot, serviceName)] : await this.loadDiscovered(projectRoot);
    const realRoot = await fs.realpath(projectRoot);
    for (const target of targets) {
      const relative = path.relative(realRoot, await fs.realpath(target.moduleDir));
      if (relative.split(path.sep)[0] === ".." || path.isAbsolute(relative)) throw new Error("模块不在授权工作树内");
    }
    if (!targets.length) throw new Error("项目中没有可操作的服务");
    const logName = serviceName ?? "@project";
    let buffer = serviceName ? this.logs(this.getOrCreateInstance(targets[0])) : this.projectLogs.get(projectRoot);
    if (!buffer) {
      buffer = this.createLogBuffer({ projectRoot, name: logName });
      this.projectLogs.set(projectRoot, buffer);
    }
    const log = (line: string, stream: "stdout" | "stderr" = "stdout") => buffer.push(`[${buildLabels[action]}] ${line}`, stream);
    let staticMaven = false;
    if (targets.some(s => s.buildTool === "maven")) {
      const jps = await scanJpsProcesses();
      for (const svc of await this.loadDiscovered(projectRoot)) {
        if (svc.buildTool !== "maven" && svc.buildTool !== "gradle") continue;
        if (["starting", "running", "external_running", "stopping"].includes((await this.buildRuntimeInfo(svc, jps)).status)) {
          staticMaven = true;
          break;
        }
      }
    }
    const completed = new Set<string>();
    let message = "已完成";
    try {
      for (const service of targets) {
        signal.throwIfAborted();
        if (staticMaven && service.buildTool === "maven") {
          if (!await readPom(path.join(service.moduleDir, "pom.xml"))) throw new Error("无法解析 Maven 项目描述");
          const readiness = await inspectReadiness(service);
          log(service.name + " 静态检查：POM 可解析，" + (readiness.needsBuild ? "缺少编译产物" : "已有编译产物"));
          continue;
        }
        const env = await this.envManager?.resolveEffectiveEnv(service);
        if (action === "incremental_build" && service.buildTool === "maven" && (serviceName || service.modulePath === ".")) {
          const plan = await this.fastCompiler.planIncrementalJavac(service.moduleDir, env?.javaHome, env?.mavenSettingsPath, env?.mavenLocalRepo);
          if (plan.changedFiles) {
            if (!plan.changedFiles.length) {
              log(service.name + " 没有修改的 Java 文件");
              continue;
            }
            try {
              log(plan.bin + " " + plan.args.join(" "));
              await executeBuildCommand({ cwd: service.moduleDir, bin: plan.bin, args: plan.args }, env?.env ?? process.env, signal, log, setCancellable);
              continue;
            } catch (error) {
              signal.throwIfAborted();
              log("快速编译失败，改用 Maven：" + String(error), "stderr");
            }
          }
        }
        const commands = await resolveBuildCommands(service, action, !serviceName, options, env);
        if (!commands.length) {
          message = service.kind === "frontend" && action === "full_build" ? "无 build 脚本，已跳过" : "当前技术栈不支持此操作，已跳过";
          log(service.name + " " + message);
        }
        for (const command of commands) {
          const key = JSON.stringify(command);
          if (completed.has(key)) continue;
          log(command.bin + " " + command.args.join(" "));
          await executeBuildCommand(command, env?.env ?? process.env, signal, log, setCancellable);
          completed.add(key);
        }
      }
      signal.throwIfAborted();
      if (completed.size) message = "已完成";
      if (staticMaven) message = "检测到 Java 服务正在运行，Maven 仅做静态检查。请手动重启相关服务";
      log(message);
      return { projectRoot, serviceName: logName, mode: staticMaven ? "static" : action, message };
    } catch (error) {
      log(String(error), "stderr");
      throw error;
    } finally {
      this.emitProjects();
      for (const service of targets) {
        const info = await this.buildRuntimeInfo(service);
        this.callbacks.onStatusChange?.({
          projectRoot, projectName: info.projectName, serviceId: info.serviceId, serviceName: service.name, status: info.status,
          pid: info.pid, port: info.port, needsBuild: info.needsBuild, missingDependencies: info.missingDependencies,
          readinessIssues: info.readinessIssues,
        });
      }
    }
  }

  private async resolveMavenExecutable(projectRoot: string, moduleDir: string, overrideBin?: string): Promise<string> {
    const wrapper = isWindows() ? "mvnw.cmd" : "mvnw";
    const rootWrapper = path.join(projectRoot, wrapper);
    if (await fileExists(rootWrapper)) return rootWrapper;
    const modWrapper = path.join(moduleDir, wrapper);
    if (await fileExists(modWrapper)) return modWrapper;
    return overrideBin || (isWindows() ? "mvn.cmd" : "mvn");
  }

  private async resolveGradleExecutable(projectRoot: string, moduleDir: string, overrideBin?: string): Promise<string> {
    const wrapper = isWindows() ? "gradlew.bat" : "gradlew";
    const rootWrapper = path.join(projectRoot, wrapper);
    if (await fileExists(rootWrapper)) return rootWrapper;
    const modWrapper = path.join(moduleDir, wrapper);
    if (await fileExists(modWrapper)) return modWrapper;
    return overrideBin || (isWindows() ? "gradle.bat" : "gradle");
  }

  private async runUpstreamBuild(
    service: DiscoveredService,
    inst: ManagedInstance,
    effectiveEnv?: EffectiveServiceEnv
  ): Promise<void> {
    if (service.buildTool !== "maven" || service.modulePath === ".") {
      return;
    }

    const mvn = await this.resolveMavenExecutable(service.projectRoot, service.moduleDir, effectiveEnv?.mavenBin);
    const args = buildMavenUpstreamArgs(service.modulePath, {
      mavenSettingsPath: effectiveEnv?.mavenSettingsPath,
      mavenLocalRepo: effectiveEnv?.mavenLocalRepo,
    });
    this.logs(inst).push(
      `[asm-mcp] Building upstream modules: ${mvn} ${args.join(" ")}`,
      "stdout",
      "startup"
    );

    const scope = buildExecution.getStore();
    await executeBuildCommand({ bin: mvn, args, cwd: service.projectRoot }, effectiveEnv?.env ?? process.env,
      scope?.signal ?? new AbortController().signal, (line, stream) => this.logs(inst).push(line, stream));
    this.logs(inst).push("[asm-mcp] Upstream build succeeded.", "stdout", "startup");
  }

  private async buildLaunchSpec(
    service: DiscoveredService,
    options: {
      profile?: string;
      script?: string;
      debugPort?: number;
      jvmArgs?: string[];
      env?: Record<string, string>;
      effectiveEnv?: EffectiveServiceEnv;
    }
  ): Promise<{
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    shell: boolean;
    warnings?: string[];
  }> {
    const mergedEnv: NodeJS.ProcessEnv = {
      ...(options.effectiveEnv?.env ?? process.env),
      ...(service.env ?? {}),
      ...(options.env ?? {}),
    };

    const jvmArgs: string[] = [...(service.jvmArgs ?? []), ...(options.jvmArgs ?? [])];
    if (options.debugPort) {
      jvmArgs.push(buildJdwpAgentArg(options.debugPort));
    }

    const owningAdapter = this.languageRegistry.findForService(service);
    if (!service.command && owningAdapter?.buildLaunchSpec) {
      const spec = await owningAdapter.buildLaunchSpec(service, {
        profile: options.profile,
        debugPort: options.debugPort,
        effectiveEnv: options.effectiveEnv,
      });
      return {
        ...spec,
        shell: spec.shell ?? false,
      };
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

    if (service.kind === "frontend") {
      const pm = options.effectiveEnv?.packageManager ?? service.packageManager ?? "npm";
      const pmBin = options.effectiveEnv?.packageManagerBin ?? (isWindows() ? pm + ".cmd" : pm);
      const script = options.script ?? options.profile ?? service.defaultScript ?? "dev";
      const args = pm === "yarn" ? [script] : ["run", script];
      if (!mergedEnv.PORT && service.port) {
        mergedEnv.PORT = String(service.port);
      }
      return {
        command: pmBin,
        args,
        cwd: service.workingDirectory ?? service.moduleDir,
        env: mergedEnv,
        shell: false,
      };
    }

    if (service.buildTool === "gradle") {
      const gradle = await this.resolveGradleExecutable(
        service.projectRoot,
        service.moduleDir,
        options.effectiveEnv?.gradleBin
      );
      const task =
        service.modulePath === "."
          ? "bootRun"
          : `:${service.modulePath.split("/").join(":")}:bootRun`;
      const args: string[] = [];
      if (options.effectiveEnv?.gradleInitScript) {
        args.push("--init-script", options.effectiveEnv.gradleInitScript);
      }
      args.push(task);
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

    const hasPlugin = await moduleOrParentHasSpringBootMavenPlugin(
      service.moduleDir,
      service.projectRoot
    );
    if (
      shouldUseDirectJavaLaunch({
        buildTool: service.buildTool,
        hasSpringBootMavenPlugin: hasPlugin,
        mainClass: service.mainClass,
      })
    ) {
      return this.buildDirectJavaLaunchSpec(service, {
        profile: options.profile,
        jvmArgs,
        mergedEnv,
        effectiveEnv: options.effectiveEnv,
      });
    }

    const mvn = await this.resolveMavenExecutable(service.projectRoot, service.moduleDir, options.effectiveEnv?.mavenBin);
    const args: string[] = [];
    if (options.effectiveEnv?.mavenSettingsPath) {
      args.push("-s", options.effectiveEnv.mavenSettingsPath);
    }
    if (options.effectiveEnv?.mavenLocalRepo) {
      args.push(`-Dmaven.repo.local=${options.effectiveEnv.mavenLocalRepo}`);
    }
    if (service.modulePath !== ".") {
      args.push("-pl", service.modulePath);
    }
    args.push("spring-boot:run");
    if (options.profile) {
      args.push(`-Dspring-boot.run.profiles=${options.profile}`);
    }
    if (jvmArgs.length > 0) {
      args.push(`-Dspring-boot.run.jvmArguments=${springBootArguments(jvmArgs)}`);
    }
    if (service.programArgs && service.programArgs.length > 0) {
      args.push(`-Dspring-boot.run.arguments=${springBootArguments(service.programArgs)}`);
    }
    if (service.workingDirectory) {
      args.push(`-Dspring-boot.run.workingDirectory=${service.workingDirectory}`);
    }

    return {
      command: mvn,
      args,
      cwd: service.projectRoot,
      env: mergedEnv,
      shell: false,
    };
  }

  /**
   * First-time java -cp / Manifest launch: if target/classes or the mainClass .class is missing,
   * compile the module (reusing FastCompiler, honoring -s settings.xml / -Dmaven.repo.local).
   */
  private async ensureCompiledForDirectJavaLaunch(
    service: DiscoveredService,
    inst: ManagedInstance
  ): Promise<void> {
    if (service.command || service.kind === "frontend" || service.kind === "python" || service.kind === "go") return;
    const hasPlugin = await moduleOrParentHasSpringBootMavenPlugin(
      service.moduleDir,
      service.projectRoot
    );
    if (
      !shouldUseDirectJavaLaunch({
        buildTool: service.buildTool,
        hasSpringBootMavenPlugin: hasPlugin,
        mainClass: service.mainClass,
      })
    ) {
      return;
    }
    const mainClass = service.mainClass!.trim();
    const moduleDir =
      service.modulePath === "."
        ? service.projectRoot
        : path.resolve(service.projectRoot, service.modulePath);
    if (await isMainClassCompiled(moduleDir, mainClass)) return;

    buildExecution.getStore()?.progress?.({ phase: "compiling", startedAt: Date.now() });
    const classFile = mainClassToClassFile(moduleDir, mainClass);
    this.logs(inst).push(
      `[asm-mcp] ${mainClass} 尚未编译（缺少 ${classFile}），自动编译该模块后再以 java -cp / Manifest 启动`,
      "stdout",
      "startup"
    );
    const projectName = this.getProjectName(service.projectRoot);
    const result = await this.fastCompiler.compileService(service, `${projectName}/${service.name}`, {
      projectRoot: service.projectRoot,
      serviceName: service.name,
      mode: "full",
    });
    if (!result.ok) {
      const diagnostic = result.errors[0]?.message || result.stderr.trim().split(/\r?\n/).at(-1);
      throw new Error(
        `首次启动自动编译失败（无 spring-boot-maven-plugin，java -cp 需要 target/classes）：${result.message}${diagnostic ? " · " + diagnostic.slice(-500) : ""}`
      );
    }
    if (!(await isMainClassCompiled(moduleDir, mainClass))) {
      throw new Error(
        `自动编译后仍缺少 ${classFile}，无法以 java -cp 启动 ${service.name}`
      );
    }
    this.logs(inst).push(
      `[asm-mcp] 自动编译成功（${result.durationMs}ms），继续 java 启动`,
      "stdout",
      "startup"
    );
  }

  private async buildDirectJavaLaunchSpec(
    service: DiscoveredService,
    options: {
      profile?: string;
      jvmArgs: string[];
      mergedEnv: NodeJS.ProcessEnv;
      effectiveEnv?: EffectiveServiceEnv;
    }
  ): Promise<{
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    shell: boolean;
    warnings?: string[];
  }> {
    const mainClass = service.mainClass!.trim();
    if (options.profile) {
      options.mergedEnv.SPRING_PROFILES_ACTIVE = options.profile;
    }

    const classpath = await this.fastCompiler.resolveMavenRuntimeClasspath(service, {
      env: options.mergedEnv,
      mavenBin: options.effectiveEnv?.mavenBin,
      mavenSettingsPath: options.effectiveEnv?.mavenSettingsPath,
      mavenLocalRepo: options.effectiveEnv?.mavenLocalRepo,
    });
    const sanitized = sanitizeRuntimeClasspath(splitClasspath(classpath));
    const entries = sanitized.entries;
    const warnings =
      sanitized.dropped.length > 0
        ? [
            `java -cp classpath 已排除冲突/测试依赖: ${sanitized.dropped
              .map((d) => `${path.basename(d.path)} (${d.reason})`)
              .join(", ")}`,
          ]
        : undefined;
    const useManifest = shouldUseManifestClasspath(service.shortenCommandLine);
    let classpathOrJar = entries.join(path.delimiter);
    if (useManifest) {
      const safeName = `${this.getProjectName(service.projectRoot)}-${service.name}`.replace(
        /[^a-zA-Z0-9._-]+/g,
        "_"
      );
      const destJar = path.join(this.stateDir, "tmp", "classpath-jars", `${safeName}.jar`);
      classpathOrJar = await writeManifestClasspathJar(entries, destJar);
    }

    const javaBin = resolveJavaExecutable({
      javaBin: options.effectiveEnv?.javaBin,
      javaHome: options.effectiveEnv?.javaHome ?? service.javaHome,
    });
    const args = buildDirectJavaLaunchArgs({
      jvmArgs: options.jvmArgs,
      profile: options.profile,
      classpathOrJar,
      mainClass,
      programArgs: service.programArgs ?? [],
    });

    return {
      command: javaBin,
      args,
      cwd: service.workingDirectory ?? service.moduleDir,
      env: options.mergedEnv,
      shell: javaLaunchNeedsShell(javaBin),
      warnings,
    };
  }

  public async startService(options: StartServiceOptions): Promise<StartServiceResult> {
    const root = this.registerProject(options.projectRoot);
    const generation = this.removalGeneration.get(root);
    const middlewareWarnings = await this.collectMiddlewareWarnings(root, options.serviceName);
    const result = await this.executeStartService(options, generation);
    if (middlewareWarnings.length > 0) result.middlewareWarnings = middlewareWarnings;
    return result;
  }

  private async executeStartService(options: StartServiceOptions, generation: number | undefined): Promise<StartServiceResult> {
    const service = await this.resolveService(options.projectRoot, options.serviceName);
    const current = await this.buildRuntimeInfo(service);

    const inst = this.getOrCreateInstance(service);
    if (inst.status === "running" || inst.status === "starting" || inst.child) {
      return {
        service: current,
        ready: current.readinessState === "ready" || current.readinessState === "port_listening",
        message: `Service "${service.name}" is already ${current.status} (managed PID ${current.pid}). Use restart_service if you want to restart it.`,
      };
    }

    if (current.status === "external_running") {
      const instForPort = this.getOrCreateInstance(service);
      let occupant = await diagnosePort(service.port);
      // Windows: taskkill can report our PID dead while the listen socket is still bound.
      // That leftover is not a foreign process — wait for the port instead of refusing.
      const leftoverOurs =
        Boolean(instForPort.lastPid) &&
        !isProcessAlive(instForPort.lastPid) &&
        (!occupant?.pid || occupant.pid === instForPort.lastPid);
      if (leftoverOurs && (await waitForPortIdle(service.port))) {
        occupant = undefined;
      }
      if (occupant || (await checkPortListening(service.port))) {
        if (!occupant) occupant = await diagnosePort(service.port);
        const wantsKill = Boolean(options.killOccupant && options.confirmPid);
        if (wantsKill && occupant) {
          const released = await releasePort({
            port: service.port,
            pid: options.confirmPid as number,
            confirm: true,
          });
          if (!released.ok) {
            return {
              service: current,
              ready: false,
              portConflict: { port: service.port, occupant: released.occupant ?? occupant },
              message: released.message,
            };
          }
        } else {
          const pidNote = occupant?.pid ?? current.externalProcess?.pid;
          return {
            service: { ...current, portOccupant: occupant },
            ready: false,
            portConflict: { port: service.port, occupant },
            message: `Refusing to start "${service.name}": port ${service.port} is already occupied by an external process${
              occupant?.processName ? ` (${occupant.processName}` : ""
            }${pidNote ? `${occupant?.processName ? ", " : " ("}PID ${pidNote}` : ""}${
              occupant?.processName || pidNote ? ")" : ""
            }. Pass killOccupant=true and confirmPid to release after explicit confirmation.`,
          };
        }
      }
    }

    if (generation !== this.removalGeneration.get(service.projectRoot)) throw new Error("项目已移除");
    if (inst.cancelStart || inst.child) return { service: await this.buildRuntimeInfo(service), ready: false, message: "正在启动" };
    const preparing = new AbortController();
    const queue = buildExecution.getStore();
    const signal = preparing.signal;
    const cancelPreparation = () => preparing.abort(queue?.signal?.reason);
    if (queue?.signal?.aborted) cancelPreparation();
    else queue?.signal?.addEventListener("abort", cancelPreparation, { once: true });
    inst.cancelStart = cancelPreparation;
    const progress = (value: BuildProgress | undefined) => {
      if (!value || inst.cancelStart !== cancelPreparation) return;
      if (inst.progress?.phase === "compiling" && value.phase === "compiling") value.startedAt = inst.progress.startedAt;
      inst.progress = value;
      queue?.progress?.(value);
      this.emitStatus(inst);
    };
    const scope = { ...queue, signal, progress, log: (line: string, stream: "stdout" | "stderr") => this.logs(inst).push(line, stream) };
    inst.progress = undefined;
    inst.status = "starting";
    inst.startedAt = undefined;
    this.logs(inst).clear();
    inst.lastError = undefined;
    this.emitStatus(inst);
    try {
      await this.pluginManager?.emitHook("beforeServiceStart", { projectRoot: service.projectRoot, serviceName: service.name, service, options });
      let effectiveEnv: EffectiveServiceEnv | undefined;
      if (this.envManager) {
        effectiveEnv = await this.envManager.resolveEffectiveEnv(service);
        if (effectiveEnv.preflightErrors.length > 0) {
          const reason = effectiveEnv.preflightErrors.join("；");
          signal.throwIfAborted();
          inst.status = "failed";
          inst.lastError = reason;
          this.logs(inst).push("[asm-mcp] Pre-flight check failed: " + reason, "stderr", "startup");
          this.emitStatus(inst);
          return {
            service: await this.buildRuntimeInfo(service),
            ready: false,
            message: "运行环境预检失败 (" + service.name + "): " + reason,
            recentErrorLogs: this.logs(inst).getRecentErrorExcerpt(15),
          };
        }
        for (const w of effectiveEnv.warnings) {
          this.logs(inst).push("[asm-mcp] Env warning: " + w, "stdout", "startup");
        }
      }

      const activeProfile =
        service.kind === "frontend"
          ? (options.script ?? options.profile ?? service.defaultScript ?? "dev")
          : (options.profile ?? service.defaultProfile);
      const debugPort =
        options.debugPort ?? (options.debug ? this.allocateDebugPort() : undefined);

      inst.activeProfile = activeProfile;
      inst.debugPort = debugPort;
      inst.pendingRestart = false;
      inst.waitingOn = undefined;

      try {
        const pending = buildExecution.run(scope, async () => {
          signal.throwIfAborted();
          if (options.buildUpstream) await this.runUpstreamBuild(service, inst, effectiveEnv);
          signal.throwIfAborted();
          await this.ensureCompiledForDirectJavaLaunch(service, inst);
          signal.throwIfAborted();
        });
        inst.pendingBuild = pending;
        await pending;
      } catch (err) {
        signal.throwIfAborted();
        const message = err instanceof Error ? err.message : String(err);
        inst.status = "failed";
        inst.lastError = message;
        this.logs(inst).push("[asm-mcp] " + message, "stderr", "startup");
        this.emitStatus(inst);
        return { service: await this.buildRuntimeInfo(service), ready: false, failureStage: "build",
          message, recentErrorLogs: this.logs(inst).getRecentErrorExcerpt(25) };
      } finally {
        if (inst.cancelStart === cancelPreparation) inst.pendingBuild = undefined;
      }

      progress({ phase: "starting", startedAt: Date.now() });
      const launchSpec = await buildExecution.run(scope, () => this.buildLaunchSpec(service, {
        profile: activeProfile,
        script: service.kind === "frontend" ? activeProfile : options.script,
        debugPort:
          service.kind === "frontend" || service.kind === "python" || service.kind === "go"
            ? undefined
            : debugPort,
        jvmArgs: options.jvmArgs,
        env: options.env,
        effectiveEnv,
      }));

      for (const warning of launchSpec.warnings ?? []) {
        this.logs(inst).push(`[asm-mcp] ${warning}`, "stdout", "startup");
      }

      this.logs(inst).push(
        `[asm-mcp] Starting ${service.name}: ${launchSpec.command} ${launchSpec.args.join(" ")} (cwd: ${launchSpec.cwd})`,
        "stdout",
        "startup"
      );

      signal.throwIfAborted();
      const timeoutMs =
        options.timeoutMs ?? service.readiness?.timeoutMs ?? DEFAULT_START_TIMEOUT_MS;
      const waitForReady = options.waitForReady ?? true;

      let resolveReady!: (result: { ok: boolean; reason: string }) => void;
      const readyPromise = new Promise<{ ok: boolean; reason: string }>((resolve) => {
        resolveReady = resolve;
      });

      let settled = false;
      let poll: NodeJS.Timeout | undefined;
      let timer: NodeJS.Timeout | undefined;
      const opId = this.history.context.getStore();
      const finishReady = (ok: boolean, reason: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(poll);
        clearTimeout(timer);
        inst.cancelStart = undefined;
        this.history.finishStart(opId, ok, reason, preparing.signal.aborted, child.exitCode);
        resolveReady({ ok, reason });
      };

      const startWall = Date.now();
      const child = spawnManagedProcess(launchSpec.command, launchSpec.args, {
        cwd: launchSpec.cwd,
        env: launchSpec.env,
        shell: launchSpec.shell,
      });

      inst.cancelStart = () => {
        preparing.abort();
        finishReady(false, "启动已取消");
      };
      inst.progress = { phase: "waiting", startedAt: startWall };
      queue?.progress?.(inst.progress);
      inst.child = child;
      inst.pid = child.pid;
      if (child.pid) inst.lastPid = child.pid;
      inst.startedAt = new Date().toISOString();
      this.emitStatus(inst);
      void this.pluginManager?.emitHook("afterServiceStart", {
        projectRoot: service.projectRoot,
        serviceName: service.name,
        pid: child.pid,
        service,
      });

      for (const stream of ["stdout", "stderr"] as const) {
        const pipe = child[stream];
        if (pipe) readProcessLines(pipe, line => {
          if (!line || inst.child !== child) return;
          this.logs(inst).push(line, stream);
          if (!settled && /^APPLICATION FAILED TO START$/i.test(line.trim())) {
            inst.status = "failed";
            inst.lastError = line.trim();
            finishReady(false, inst.lastError);
            this.emitStatus(inst);
            const pid = liveManagedPid(inst);
            if (pid) void killProcessTree(pid);
          }
        });
      }

      child.once("error", (err) => {
        if (inst.child !== child) return;
        inst.status = "failed";
        inst.lastError = err.message;
        inst.pid = undefined;
        inst.child = undefined;
        this.logs(inst).push(`[asm-mcp] Spawn error: ${err.message}`, "stderr");
        this.emitStatus(inst);
        finishReady(false, `Process spawn error: ${err.message}`);
      });

      child.once("close", (code, signal) => {
        // Restart/replace: ignore a late exit from the previous child.
        if (inst.child !== child) return;
        const wasStarting = inst.status === "starting";
        inst.child = undefined;
        inst.pid = undefined;
        void this.arthasManager.onServiceStopped(service.projectRoot, service.name);

        if (wasStarting) {
          const reason = `Process exited prematurely (code=${code}, signal=${signal})`;
          inst.status = "failed";
          inst.lastError = reason;
          this.logs(inst).push(`[asm-mcp] ${reason}`, "stderr");
          this.emitStatus(inst);
          finishReady(false, reason);
        } else if (inst.status === "running") {
          inst.status = code === 0 ? "stopped" : "failed";
          if (code !== 0) {
            inst.lastError = `Process exited unexpectedly (code=${code}, signal=${signal})`;
            const target = targetIdentity(service.projectRoot, this.getProjectName(service.projectRoot), service.name);
            const runtime = this.history.begin("op_" + randomUUID(), target, "runtime");
            runtime.state = "running";
            this.history.context.run(runtime.opId, () => {
              for (const line of this.logs(inst).getRecentErrorExcerpt(25)) this.history.append(line);
            });
            this.history.finish(runtime, true, { message: inst.lastError, exitCode: code });
          }
          this.logs(inst).push(
            `[asm-mcp] Process exited (code=${code}, signal=${signal})`,
            code === 0 ? "stdout" : "stderr"
          );
          this.emitStatus(inst);
        }
      });

      let slow = false;
      const probe = async () => {
        if (settled || inst.child !== child) return;
        const evidence = await probeRuntime(service, "starting", liveManagedPid(inst));
        if (settled || inst.child !== child) return;
        if (liveManagedPid(inst) && (evidence.readinessState === "ready" || evidence.readinessState === "port_listening")) {
          inst.status = "running";
          this.logs(inst).setPhase("runtime");
          finishReady(true, evidence.readinessDetail);
          this.emitStatus(inst);
          void this.pluginManager?.emitHook("serviceReady", { projectRoot: service.projectRoot, serviceName: service.name, pid: inst.pid, reason: evidence.readinessDetail });
        } else {
          poll = setTimeout(probe, slow ? 3000 : 250);
          poll.unref();
        }
      };
      poll = setTimeout(probe, 250);
      timer = setTimeout(() => {
        slow = true;
        const reason = "启动较慢，继续等待就绪";
        this.logs(inst).push("[asm-mcp] " + reason, "stdout");
        this.emitStatus(inst);
        resolveReady({ ok: false, reason });
      }, timeoutMs);
      const outcome = waitForReady ? await readyPromise : { ok: false, reason: "已启动，等待就绪" };
      const monitoring = !settled;
      return {
        service: await this.buildRuntimeInfo(service),
        ready: outcome.ok,
        monitoring,
        cancelled: preparing.signal.aborted,
        startupDurationMs: Date.now() - startWall,
        recentErrorLogs: !monitoring && !outcome.ok && !preparing.signal.aborted ? this.logs(inst).getRecentErrorExcerpt(25) : undefined,
        exitCode: child.exitCode,
        message: outcome.reason,
      };
    } catch (error) {
      if (signal.aborted) {
        if (inst.cancelStart === cancelPreparation) {
          inst.status = "stopped";
          inst.progress = undefined;
          this.emitStatus(inst);
        }
        return { service: await this.buildRuntimeInfo(service), ready: false, cancelled: true, message: "启动已取消" };
      }
      inst.status = "failed";
      inst.lastError = error instanceof Error ? error.message : String(error);
      this.emitStatus(inst);
      throw error;
    } finally {
      queue?.signal?.removeEventListener("abort", cancelPreparation);
      if (inst.cancelStart === cancelPreparation) inst.cancelStart = undefined;
    }
  }

  public async stopService(
    projectRootInput: string,
    serviceName: string
  ): Promise<StopServiceResult> {
    const service = await this.resolveService(projectRootInput, serviceName);
    const current = await this.buildRuntimeInfo(service);
    const inst = this.getOrCreateInstance(service);
    const targetChild = inst.child;
    const targetPid = liveManagedPid(inst);

    if (current.status === "external_running") {
      return {
        serviceName: service.name,
        projectName: this.getProjectName(service.projectRoot),
        serviceId: `${this.getProjectName(service.projectRoot)}/${service.name}`,
        projectRoot: service.projectRoot,
        stopped: false,
        previousStatus: "external_running",
        message: `Refusing to stop "${service.name}": port ${service.port} is owned by an external process not started by app-services-manager-mcp.`,
      };
    }

    if (inst.child && !targetPid && inst.child.exitCode === null && inst.child.signalCode === null) {
      return { serviceName, projectRoot: service.projectRoot, stopped: false, previousStatus: current.status, message: "进程身份待确认，请稍后重试停止" };
    }
    const preparingBuild = inst.progress?.phase === "compiling" ? inst.pendingBuild : undefined;
    inst.cancelStart?.();
    if (preparingBuild) await preparingBuild.catch(() => undefined);
    inst.cancelStart = undefined;
    if (!targetPid) {
      inst.status = "stopped";
      inst.pid = undefined;
      inst.child = undefined;
      // lastPid is never a kill target; it only gates a brief wait for socket linger.
      if (current.status === "running" || current.status === "starting" || inst.lastPid) {
        await waitForPortIdle(service.port);
      }
      this.emitStatus(inst);
      return {
        serviceName: service.name,
        projectName: this.getProjectName(service.projectRoot),
        serviceId: `${this.getProjectName(service.projectRoot)}/${service.name}`,
        projectRoot: service.projectRoot,
        stopped: true,
        previousStatus: current.status,
        message: `Service "${service.name}" is already stopped.`,
      };
    }
    inst.status = "stopped";
    this.logs(inst).push(`[asm-mcp] Stopping process tree for PID ${targetPid}...`, "stdout");

    await this.arthasManager.onServiceStopped(service.projectRoot, service.name);
    const killed = inst.child !== targetChild || liveManagedPid(inst) !== targetPid || await killProcessTree(targetPid);
    if (inst.child === targetChild && inst.pid === targetPid) {
      if (killed) {
        inst.lastPid = targetPid;
        inst.pid = undefined;
        inst.child = undefined;
      } else {
        inst.status = "running";
      }
    }
    // Wait for socket linger only — never kill lastPid (OS may reuse it).
    await waitForPortIdle(service.port);
    this.emitStatus(inst);
    void this.pluginManager?.emitHook("serviceStop", {
      projectRoot: service.projectRoot,
      serviceName: service.name,
      pid: targetPid,
      killed,
    });

    return {
      serviceName: service.name,
      projectName: this.getProjectName(service.projectRoot),
      serviceId: `${this.getProjectName(service.projectRoot)}/${service.name}`,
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
    const inst = this.getOrCreateInstance(service);
    // Snapshot before buildRuntimeInfo: liveness reconciliation clears pid and may
    // relabel a dying managed process as external_running (Windows port linger).
    const hadManagedChild =
      inst.status === "running" ||
      inst.status === "starting" ||
      Boolean(liveManagedPid(inst));

    const current = await this.buildRuntimeInfo(service);

    if (current.status === "external_running" && !hadManagedChild) {
      if (inst.lastPid && !isProcessAlive(inst.lastPid)) {
        await waitForPortIdle(service.port);
        return this.startService(options);
      }
      return {
        service: current,
        ready: false,
        message: `Cannot restart "${service.name}": port ${service.port} is occupied by an external process not managed by app-services-manager-mcp.`,
      };
    }

    if (hadManagedChild || current.status === "running" || current.status === "starting") {
      await this.stopService(options.projectRoot, options.serviceName);
      await waitForPortIdle(service.port);
    }

    return this.startService(options);
  }

  public async getLogPage(projectRoot: string, serviceName: string, cursor: number, limit: number) {
    const buffer = serviceName === "@project" ? this.projectLogs.get(projectRoot)
      : this.getOrCreateInstance(await this.resolveService(projectRoot, serviceName)).logBuffer;
    return buffer?.page(cursor, limit) ?? { lines: [], nextCursor: 0, hasMore: false, truncated: false };
  }

  public async getLogs(
    options: LogQueryOptions & { errorsOnly?: boolean }
  ): Promise<LogQueryResult & { fileStats?: LogFileStats }> {
    if (options.serviceName === "@project") {
      const projectRoot = this.resolveProjectRef(options.projectRoot);
      const projectName = this.getProjectName(projectRoot);
      const entries = this.projectLogs.get(projectRoot)?.query(options) ?? { totalBuffered: 0, matchedCount: 0, entries: [] };
      return { projectRoot, projectName, serviceName: "@project", serviceId: projectName + "/@project", ...entries };
    }
    const service = await this.resolveService(options.projectRoot, options.serviceName);
    const inst = this.getOrCreateInstance(service);
    const res = inst.logBuffer
      ? inst.logBuffer.query({
          lines: options.lines,
          level: options.level,
          keyword: options.keyword,
          startupOnly: options.startupOnly,
          errorsOnly: options.errorsOnly,
        })
      : { totalBuffered: 0, matchedCount: 0, entries: [] };
    const projectName = this.getProjectName(service.projectRoot);
    const fileStats = this.logStore
      ? await this.logStore.getStats(projectName, service.name)
      : undefined;
    return {
      serviceName: service.name,
      projectName,
      serviceId: `${projectName}/${service.name}`,
      projectRoot: service.projectRoot,
      ...res,
      ...(fileStats ? { fileStats } : {}),
    };
  }

  public async getLogErrors(
    projectRootInput: string,
    serviceName: string
  ): Promise<LogErrorsResult> {
    const service = serviceName === "@project" ? undefined : await this.resolveService(projectRootInput, serviceName);
    const projectRoot = service?.projectRoot ?? this.resolveProjectRef(projectRootInput);
    if (!service && !this.registeredProjects.has(projectRoot)) throw new Error("项目未导入");
    const name = service?.name ?? "@project";
    const buffer = service ? this.getOrCreateInstance(service).logBuffer : this.projectLogs.get(projectRoot);
    const groups = [...(buffer?.getErrorGroups() ?? [])];
    if (service && this.pluginManager) {
      const parsers = this.pluginManager.getLogParsers();
      if (parsers.length > 0) {
        const allEntries = buffer ? buffer.query({ lines: 2000 }).entries : [];
        for (const parser of parsers) {
          try {
            if (parser.matches && !parser.matches(service)) continue;
            const extra = parser.parse(allEntries);
            if (Array.isArray(extra) && extra.length > 0) {
              groups.push(...extra);
            }
          } catch {
            // isolate plugin parser errors
          }
        }
      }
      if (groups.length > 0) {
        void this.pluginManager.emitHook("logError", {
          projectRoot: service.projectRoot,
          serviceName: service.name,
          uniqueErrors: groups.length,
        });
      }
    }
    const totalErrors = groups.reduce((sum, g) => sum + g.count, 0);
    const projectName = this.getProjectName(projectRoot);
    const fileStats = this.logStore
      ? await this.logStore.getStats(projectName, name)
      : undefined;
    return {
      serviceName: name,
      projectName,
      serviceId: `${projectName}/${name}`,
      projectRoot,
      totalErrors,
      uniqueErrors: groups.length,
      groups,
      ...(fileStats ? { fileStats } : {}),
    };
  }

  public async clearLogs(
    projectRootInput: string,
    serviceName: string
  ): Promise<{ cleared: boolean; serviceName: string; projectRoot: string }> {
    const service = await this.resolveService(projectRootInput, serviceName);
    const inst = this.getOrCreateInstance(service);
    inst.logBuffer?.clear();
    const projectName = this.getProjectName(service.projectRoot);
    if (this.logStore) {
      await this.logStore.clear(projectName, service.name);
    }
    return {
      cleared: true,
      serviceName: service.name,
      projectRoot: service.projectRoot,
    };
  }

  public async getRawLogForDownload(
    projectRootInput: string,
    serviceName: string
  ): Promise<{ filename: string; content: string; fileStats?: LogFileStats }> {
    const service = await this.resolveService(projectRootInput, serviceName);
    const inst = this.getOrCreateInstance(service);
    const projectName = this.getProjectName(service.projectRoot);
    let content = "";
    let fileStats: LogFileStats | undefined;
    if (this.logStore) {
      content = await this.logStore.readAllLogs(projectName, service.name);
      fileStats = await this.logStore.getStats(projectName, service.name);
    }
    if (!content) {
      content = (inst.logBuffer?.getAllEntries() ?? [])
        .map((e) => `[${e.timestamp}] [${e.level}] [${e.phase}] ${e.message}`)
        .join("\n");
      if (content) content += "\n";
    }
    const safeProj = projectName.replace(/[^a-zA-Z0-9._-]+/g, "_");
    const safeSvc = service.name.replace(/[^a-zA-Z0-9._-]+/g, "_");
    return {
      filename: `${safeProj}-${safeSvc}.log`,
      content,
      fileStats,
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
      (service.kind === "frontend" || service.kind === "python" || service.kind === "go"
        ? `http://127.0.0.1:${service.port}${this.languageRegistry.findForService(service)?.getDefaultHealthCheck(service).path || "/"}`
        : `http://127.0.0.1:${actuatorPort}${basePath}/health`);

    let actuatorReachable = false;
    let actuatorStatus: string | undefined;
    let actuatorBody: unknown;

    try {
      const res = await fetchLocalHealth(actuatorUrl, 1500);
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
        actuatorStatus =
          (service.kind === "frontend" || service.kind === "python" || service.kind === "go"
            ? res.status < 500
            : res.ok)
            ? "UP"
            : `HTTP_${res.status}`;
      }
    } catch {
      actuatorReachable = false;
    }

    const healthProjectName = this.getProjectName(service.projectRoot);
    return {
      missingDependencies: runtime.missingDependencies,
      needsBuild: runtime.needsBuild,
      readinessIssues: runtime.readinessIssues,
      serviceName: service.name,
      projectName: healthProjectName,
      serviceId: `${healthProjectName}/${service.name}`,
      projectRoot: service.projectRoot,
      status: runtime.status,
      pid: runtime.pid,
      processState: runtime.processState,
      readinessState: runtime.readinessState,
      readinessEvidence: runtime.readinessEvidence,
      readinessDetail: runtime.readinessDetail,
      readinessCheckedAt: runtime.readinessCheckedAt,
      listenerPid: runtime.listenerPid,
      managedPid: runtime.managedPid,
      ownershipSuspect: runtime.ownershipSuspect,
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

  public async getArthasStatus(
    projectRootInput: string,
    serviceName: string
  ): Promise<ArthasSessionStatus> {
    const service = await this.resolveService(projectRootInput, serviceName);
    const projectName = this.getProjectName(service.projectRoot);
    return this.arthasManager.getSessionStatus(
      service.projectRoot,
      service.name,
      `${projectName}/${service.name}`
    );
  }

  public async debugJavaService(req: ArthasDebugRequest): Promise<ArthasDebugResult> {
    const service = await this.resolveService(req.projectRoot, req.serviceName);
    const runtime = await this.buildRuntimeInfo(service);

    if (service.kind === "frontend" || service.kind === "python" || service.kind === "go") {
      return {
        ok: false,
        action: req.action,
        serviceId: runtime.serviceId,
        durationMs: 0,
        message: `Service "${runtime.serviceId}" is a ${service.kind} service; debug_java_service is only for Java services.`,
        error: "UNSUPPORTED_SERVICE_KIND",
      };
    }

    const pid = runtime.pid ?? runtime.externalProcess?.pid;
    const effEnv = this.envManager ? await this.envManager.resolveEffectiveEnv(service) : undefined;
    const target = pid
      ? {
          serviceId: runtime.serviceId,
          projectRoot: service.projectRoot,
          serviceName: service.name,
          pid,
          javaBin: effEnv?.javaBin,
        }
      : null;

    return this.arthasManager.execAction(target, {
      ...req,
      projectRoot: service.projectRoot,
      serviceName: service.name,
    });
  }

  public async compileService(options: CompileServiceOptions): Promise<CompileServiceResult> {
    this.assertBuildRoot(path.resolve(options.projectRoot));
    const service = await this.resolveService(options.projectRoot, options.serviceName);
    const projectName = this.getProjectName(service.projectRoot);
    return buildExecution.run({ ...buildExecution.getStore(), log: (line, stream) => this.logs(this.getOrCreateInstance(service)).push(line, stream) }, () => this.fastCompiler.compileService(service, `${projectName}/${service.name}`, {
      ...options,
      projectRoot: service.projectRoot,
      serviceName: service.name,
    }));
  }

  public async hotReloadService(options: HotReloadServiceOptions): Promise<HotReloadServiceResult> {
    this.assertBuildRoot(path.resolve(options.projectRoot));
    const service = await this.resolveService(options.projectRoot, options.serviceName);
    const runtime = await this.buildRuntimeInfo(service);
    const effEnv = this.envManager ? await this.envManager.resolveEffectiveEnv(service) : undefined;
    return buildExecution.run({ ...buildExecution.getStore(), log: (line, stream) => this.logs(this.getOrCreateInstance(service)).push(line, stream) }, () => this.hotSwapManager.hotReloadService(
      service,
      runtime,
      {
        ...options,
        projectRoot: service.projectRoot,
        serviceName: service.name,
      },
      effEnv?.javaBin
    ));
  }

  public async getServiceOverride(
    projectRoot: string,
    serviceName: string
  ): Promise<{ override: ServiceParamOverride; hasOverride: boolean; pendingRestart: boolean }> {
    const service = await this.resolveService(projectRoot, serviceName);
    const inst = this.getOrCreateInstance(service);
    const override = (await this.overrideStore.get(service.projectRoot, service.name)) ?? {};
    return {
      override,
      hasOverride: Boolean(await this.overrideStore.has(service.projectRoot, service.name)),
      pendingRestart: Boolean(inst.pendingRestart),
    };
  }

  public async saveServiceOverride(
    projectRoot: string,
    serviceName: string,
    patch: ServiceParamOverride
  ): Promise<SaveOverrideResult> {
    const service = await this.resolveService(projectRoot, serviceName);
    const current = await this.buildRuntimeInfo(service);
    const saved = await this.overrideStore.set(service.projectRoot, service.name, patch);
    const running = current.status === "running" || current.status === "starting";
    const inst = this.getOrCreateInstance(service);
    if (running) inst.pendingRestart = true;
    this.emitStatus(inst);
    return {
      override: saved,
      hasOverride: !isOverrideEmpty(saved),
      pendingRestart: Boolean(inst.pendingRestart),
      message: running
        ? `已保存「${service.name}」参数覆盖，重启后生效`
        : `已保存「${service.name}」参数覆盖`,
    };
  }

  public async clearServiceOverride(projectRoot: string, serviceName: string): Promise<SaveOverrideResult> {
    const service = await this.resolveService(projectRoot, serviceName);
    const current = await this.buildRuntimeInfo(service);
    await this.overrideStore.clear(service.projectRoot, service.name);
    const running = current.status === "running" || current.status === "starting";
    const inst = this.getOrCreateInstance(service);
    if (running) inst.pendingRestart = true;
    this.emitStatus(inst);
    return {
      override: {},
      hasOverride: false,
      pendingRestart: Boolean(inst.pendingRestart),
      message: running ? `已恢复「${service.name}」默认参数，重启后生效` : `已恢复「${service.name}」默认参数`,
    };
  }

  public async diagnoseServicePort(projectRoot: string, serviceName: string): Promise<PortOccupant | undefined> {
    const service = await this.resolveService(projectRoot, serviceName);
    return diagnosePort(service.port);
  }

  public async releaseServicePort(options: {
    projectRoot: string;
    serviceName: string;
    pid: number;
    confirm: boolean;
    startAfter?: boolean;
    startOptions?: Omit<StartServiceOptions, "projectRoot" | "serviceName">;
  }): Promise<{ ok: boolean; message: string; occupant?: PortOccupant; start?: StartServiceResult }> {
    const service = await this.resolveService(options.projectRoot, options.serviceName);
    const released = await releasePort({
      port: service.port,
      pid: options.pid,
      confirm: options.confirm,
      ctx: defaultKillPolicyContext(),
    });
    if (!released.ok || !options.startAfter) return released;
    const start = await this.startService({
      projectRoot: options.projectRoot,
      serviceName: options.serviceName,
      ...(options.startOptions ?? {}),
    });
    return { ...released, start };
  }

  public async listLaunchGroups(): Promise<LaunchGroup[]> {
    const groups = await this.launchGroupStore.listMerged(this.getRegisteredProjects());
    return Promise.all(groups.map((g) => this.enrichGroupDependsOn(g)));
  }

  public async saveLaunchGroup(input: {
    id?: string;
    name: string;
    projectRoot: string;
    readyTimeoutSec?: number;
    members: LaunchGroup["members"];
  }): Promise<LaunchGroup> {
    const cycle = findDependencyCycle(input.members);
    if (cycle) throw new LaunchGroupCycleError(formatCyclePath(cycle));
    const names = new Set(
      (await this.listServices(input.projectRoot)).map((s) => s.name)
    );
    for (const m of input.members) {
      if (!names.has(m.serviceName)) {
        throw new Error(`启动组包含未知服务: ${m.serviceName}`);
      }
      for (const dep of m.dependsOn ?? []) {
        if (!names.has(dep)) throw new Error(`dependsOn 引用未知服务: ${dep}`);
      }
    }
    return this.launchGroupStore.upsert(input);
  }

  public async deleteLaunchGroup(id: string): Promise<boolean> {
    if (id.startsWith("yaml:")) {
      throw new Error("YAML 启动组只读，请在项目 .app-services-mcp.yaml 中修改");
    }
    return this.launchGroupStore.remove(id);
  }

  public async startLaunchGroup(id: string): Promise<LaunchGroupRunResult> {
    const group = await this.requireLaunchGroup(id);
    const middlewareWarnings = await this.collectMiddlewareWarnings(group.projectRoot);
    const members = group.members;
    const sorted = topologicalSort(members);
    if (sorted.cycle) {
      const cycle = formatCyclePath(sorted.cycle);
      return {
        groupId: group.id,
        groupName: group.name,
        projectRoot: group.projectRoot,
        started: [],
        failed: [],
        skipped: members.map((m) => ({
          serviceName: m.serviceName,
          status: "skipped",
          reason: `循环依赖: ${cycle}`,
        })),
        cycle,
        message: `启动组「${group.name}」存在循环依赖: ${cycle}`,
        ...(middlewareWarnings.length > 0 ? { middlewareWarnings } : {}),
      };
    }

    const started: string[] = [];
    const failed: LaunchGroupRunResult["failed"] = [];
    const skipped: LaunchGroupRunResult["skipped"] = [];
    const blocked = new Set<string>();
    const blockedReason = new Map<string, string>();

    for (const name of sorted.order) {
      buildExecution.getStore()?.signal?.throwIfAborted();
      const upstream = blockedByFailedUpstream(members, name, blocked);
      if (upstream) {
        const upReason = blockedReason.get(upstream) ?? "失败或未启动";
        const reason = `上游 ${upstream} ${upReason}`;
        skipped.push({ serviceName: name, status: "skipped", reason });
        blocked.add(name);
        blockedReason.set(name, reason);
        continue;
      }
      const member = members.find((m) => m.serviceName === name)!;
      const service = await this.resolveService(group.projectRoot, name);
      const inst = this.getOrCreateInstance(service);
      const deps = (member.dependsOn ?? []).filter((d) => members.some((m) => m.serviceName === d));
      let depFailed: string | undefined;
      for (const dep of deps) {
        inst.waitingOn = dep;
        this.emitStatus(inst);
        const ok = await this.waitForDependencyReady(group.projectRoot, dep, service.readiness?.timeoutMs);
        if (!ok.ok) {
          depFailed = `${dep}: ${ok.reason}`;
          break;
        }
      }
      inst.waitingOn = undefined;
      this.emitStatus(inst);
      if (depFailed) {
        const reason = `等待依赖失败（${depFailed}）`;
        failed.push({ serviceName: name, status: "failed", reason });
        blocked.add(name);
        blockedReason.set(name, reason);
        continue;
      }
      const result = await this.startService({
        projectRoot: group.projectRoot,
        serviceName: name,
        waitForReady: !group.readyTimeoutSec,
      });
      if (group.readyTimeoutSec && result.service.managedPid) {
        result.ready = false;
        const child = inst.child;
        const pid = result.service.managedPid;
        const deadline = Date.now() + group.readyTimeoutSec * 1000;
        inst.waitingForService = name;
        inst.waitStartedAt = Date.now();
        inst.waitTimeoutSec = group.readyTimeoutSec;
        let timer: NodeJS.Timeout;
        const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), group.readyTimeoutSec! * 1000); });
        inst.waitingOn = name;
        this.emitStatus(inst);
        try {
          while (true) {
            const state = Date.now() < deadline ? await Promise.race([probeRuntime(service, "running", pid), timeout]) : null;
            if (!state) {
              result.message = "等待就绪超时";
              break;
            }
            result.ready = state.readinessState === "ready" || state.readinessState === "port_listening";
            result.message = state.readinessDetail;
            if (inst.child !== child || liveManagedPid(inst) !== pid) {
              result.ready = false;
              break;
            }
            if (result.ready) break;
            if (state.ownershipSuspect) break;
            await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(250, deadline - Date.now()))));
          }
        } finally {
          clearTimeout(timer!);
          inst.waitingForService = undefined;
          inst.waitTimeoutSec = undefined;
          inst.waitStartedAt = undefined;
          inst.waitingOn = undefined;
          this.emitStatus(inst);
        }
      }
      if (result.ready) {
        started.push(name);
      } else {
        failed.push({ serviceName: name, status: "failed", reason: result.message });
        blocked.add(name);
        blockedReason.set(name, result.message);
      }
    }

    const message = failed.length
      ? `启动组「${group.name}」完成：成功 ${started.length}，失败 ${failed.length}，跳过 ${skipped.length}`
      : `启动组「${group.name}」已按序启动 ${started.length} 个服务`;
    return {
      groupId: group.id,
      groupName: group.name,
      projectRoot: group.projectRoot,
      started,
      failed,
      skipped,
      message,
      ...(middlewareWarnings.length > 0 ? { middlewareWarnings } : {}),
    };
  }

  public async stopLaunchGroup(id: string): Promise<LaunchGroupRunResult> {
    const group = await this.requireLaunchGroup(id);
    const sorted = reverseTopologicalOrder(group.members);
    const order = sorted.cycle
      ? [...group.members.map((m) => m.serviceName)].reverse()
      : sorted.order;
    const started: string[] = [];
    const failed: LaunchGroupRunResult["failed"] = [];
    for (const name of order) {
      try {
        const res = await this.stopService(group.projectRoot, name);
        if (res.stopped) started.push(name);
        else if (res.previousStatus === "external_running") {
          failed.push({ serviceName: name, status: "failed", reason: res.message });
        }
      } catch (err) {
        failed.push({
          serviceName: name,
          status: "failed",
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return {
      groupId: group.id,
      groupName: group.name,
      projectRoot: group.projectRoot,
      started,
      failed,
      skipped: [],
      cycle: sorted.cycle ? formatCyclePath(sorted.cycle) : undefined,
      message: `启动组「${group.name}」已逆序停止 ${started.length} 个服务`,
    };
  }

  private async requireLaunchGroup(id: string): Promise<LaunchGroup> {
    const group = await this.launchGroupStore.resolve(id, this.getRegisteredProjects());
    if (!group) throw new Error(`启动组不存在: ${id}`);
    return this.enrichGroupDependsOn(group);
  }

  private async enrichGroupDependsOn(group: LaunchGroup): Promise<LaunchGroup> {
    if (group.source !== "yaml") return group;
    const services = await this.listServices(group.projectRoot);
    const byName = new Map(services.map((s) => [s.name, s]));
    return {
      ...group,
      members: group.members.map((m) => ({
        serviceName: m.serviceName,
        dependsOn:
          m.dependsOn && m.dependsOn.length > 0
            ? m.dependsOn
            : byName.get(m.serviceName)?.dependsOn ?? [],
      })),
    };
  }

  private async waitForDependencyReady(
    projectRoot: string,
    serviceName: string,
    timeoutMs = DEFAULT_START_TIMEOUT_MS
  ): Promise<{ ok: boolean; reason: string }> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const service = await this.resolveService(projectRoot, serviceName);
      const info = await this.buildRuntimeInfo(service);
      if (info.readinessState === "ready" || info.readinessState === "port_listening") return { ok: true, reason: info.readinessDetail ?? info.readinessState ?? "unknown" };
      if (info.ownershipSuspect) return { ok: false, reason: info.readinessDetail ?? info.readinessState ?? "unknown" };
      if (info.status === "failed") {
        return { ok: false, reason: info.lastError ?? "failed" };
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return { ok: false, reason: `等待就绪超时 ${timeoutMs}ms` };
  }

  public async shutdownAll(): Promise<void> {
    await this.arthasManager.shutdownAll().catch(() => undefined);
    const stops: Promise<unknown>[] = [];
    for (const inst of this.instances.values()) {
      const pid = liveManagedPid(inst);
      const port = inst.service.port;
      const waitPort = Boolean(pid || inst.lastPid);
      if (inst.pendingBuild && inst.progress?.phase === "compiling") stops.push(inst.pendingBuild);
      inst.cancelStart?.();
      inst.cancelStart = undefined;
      inst.pid = undefined;
      inst.child = undefined;
      inst.status = "stopped";
      if (pid) {
        stops.push(
          (async () => {
            await killProcessTree(pid, isWindows() ? 4000 : 2000);
            await waitForPortIdle(port);
          })()
        );
      } else if (waitPort) {
        stops.push(waitForPortIdle(port));
      }
    }
    await Promise.allSettled(stops);
  }
}
