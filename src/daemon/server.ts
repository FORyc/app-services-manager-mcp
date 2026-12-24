import type { BuildAction, BuildRequest } from "../runtime/projectBuilder.js";
import { randomUUID } from "node:crypto";
import { targetIdentity } from "../runtime/targetIdentity.js";
import { resolveStateDir, getAppEnv, DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT } from "../runtime/appPaths.js";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type {
  DaemonEvent,
  DaemonStateFile,
  DaemonStats,
  LogLevel,
  QueueTaskKind,
  QueueTaskSource,
  LaunchGroupMember,
  ServiceParamOverride,
  StartServiceOptions,
  MiddlewareStatusSnapshot,
  ArthasDebugAction,
  ArthasDebugRequest,
  TaskQueuePublicSnapshot,
  AgentActivityEvent,
  AgentActivityInput,
} from "../types.js";
import { ServiceManager } from "../runtime/serviceManager.js";
import { ProjectRegistry } from "../runtime/projectRegistry.js";
import { ServiceLogStore } from "../runtime/logStore.js";
import { VersionManager } from "../runtime/versionManager.js";
import {
  readSettingsFile,
  toPublicSettings,
  updateSettingsFile,
  type SettingsPatch,
} from "../runtime/settingsStore.js";
import {
  detectCpuCount,
  inferOutcome,
  recommendQueueConcurrency,
  TaskQueue,
  TaskQueueFullError,
} from "../runtime/taskQueue.js";
import { EnvManager } from "../runtime/envManager.js";
import { ThemeManager } from "../runtime/themeManager.js";
import { createDefaultLanguageRegistry, LanguageAdapterRegistry } from "../languages/registry.js";
import { PluginManager } from "../plugins/pluginManager.js";
import {
  javaBuiltinPlugin,
  frontendBuiltinPlugin,
  javaDevtoolsBuiltinPlugin,
  pythonBuiltinPlugin,
  goBuiltinPlugin,
} from "../plugins/builtins/index.js";
import { AgentActivityBuffer } from "../runtime/agentActivity.js";
import { browseDirectory, pickNativeFolder } from "../runtime/fsBrowser.js";
import {
  SystemLogger,
  installProcessErrorHooks,
  type AgentCallInput,
  type SystemLogInput,
} from "../runtime/systemLogger.js";
import {
  McpConfigError,
  installMcpClient,
  probeMcpClients,
  testMcpClient,
  isClient,
  resolveServeCommand,
  type McpStdioServer,
} from "../runtime/mcpClientConfig.js";
import { LaunchGroupCycleError } from "../runtime/launchGroups.js";
import { diagnosePort, releasePort } from "../runtime/portOccupant.js";
import { envKeysOnly } from "../runtime/serviceOverrides.js";

export { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT };
export const DAEMON_VERSION = "0.12.0";

export function getDefaultStateDir(): string {
  return resolveStateDir();
}

export function getStateFilePath(stateDir = getDefaultStateDir()): string {
  return path.join(stateDir, "daemon.json");
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {} as T;
  return JSON.parse(raw) as T;
}

function operationReceipt(error: unknown) {
  if (!(error instanceof Error) || !("opId" in error) || !("resolvedTarget" in error)) return {};
  return { opId: error.opId, resolvedTarget: error.resolvedTarget, deduplicated: "deduplicated" in error && error.deduplicated === true };
}

function sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

async function resolveUiPublicDir(): Promise<string> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "ui", "public"),
    path.resolve(here, "..", "..", "src", "ui", "public"),
  ];
  for (const dir of candidates) {
    try {
      await fs.access(path.join(dir, "index.html"));
      return dir;
    } catch {
      // try next
    }
  }
  return candidates[0];
}

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  stateDir?: string;
  writeStateFile?: boolean;
  persistProjects?: boolean;
  persistLogs?: boolean;
  maxLogFileBytes?: number;
  languageRegistry?: LanguageAdapterRegistry;
  pluginManager?: PluginManager;
  maxRotatedLogs?: number;
  initialProjects?: string[];
  persistSystemLogs?: boolean;
  /** Install uncaughtException/unhandledRejection hooks (default: only for real daemons that write daemon.json). */
  captureProcessErrors?: boolean;
  /** Override home dir used to probe Cursor / Claude Code MCP configs (tests). */
  mcpHomeDir?: string;
  /** Override the stdio command written into MCP client configs (tests). */
  mcpServeCommand?: McpStdioServer;
}

export class DaemonServer {
  public readonly manager: ServiceManager;
  public readonly languageRegistry: LanguageAdapterRegistry;
  public readonly pluginManager: PluginManager;
  private readonly ownsDefaultPluginManager: boolean;
  private pluginsInitialized = false;
  public readonly registry: ProjectRegistry;
  public readonly logStore: ServiceLogStore;
  public readonly versionManager: VersionManager;
  public readonly envManager: EnvManager;
  public readonly themeManager: ThemeManager;
  public readonly systemLogger: SystemLogger;
  public readonly taskQueue: TaskQueue;
  private readonly host: string;
  private readonly systemLogStreams = new Set<http.ServerResponse>();
  private removeProcessHooks?: () => void;
  private requestedPort: number;
  private actualPort: number;
  private readonly stateDir: string;
  private readonly shouldWriteStateFile: boolean;
  private readonly captureProcessErrors: boolean;
  private readonly mcpHomeDir?: string;
  private readonly mcpServeCommand?: McpStdioServer;
  private readonly startedAt: number;
  private readonly sseClients = new Set<http.ServerResponse>();
  private readonly logStreams = new Map<string, Set<http.ServerResponse>>();
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private uiPublicDir?: string;
  private server?: http.Server;
  private shuttingDown = false;
  public readonly agentActivity = new AgentActivityBuffer();

  constructor(options: DaemonServerOptions = {}) {
    if (options.host !== undefined && options.host !== DEFAULT_DAEMON_HOST) {
      throw new Error("守护进程仅允许监听 127.0.0.1");
    }
    this.host = DEFAULT_DAEMON_HOST;
    this.requestedPort =
      options.port ??
      (getAppEnv("DAEMON_PORT")
        ? Number.parseInt(getAppEnv("DAEMON_PORT") as string, 10)
        : DEFAULT_DAEMON_PORT);
    this.actualPort = this.requestedPort;
    this.stateDir = options.stateDir ?? getDefaultStateDir();
    this.shouldWriteStateFile = options.writeStateFile ?? true;
    this.mcpHomeDir = options.mcpHomeDir;
    this.mcpServeCommand = options.mcpServeCommand;
    const persistProjects = options.persistProjects ?? options.writeStateFile ?? true;

    this.registry = new ProjectRegistry({
      stateDir: this.stateDir,
      enabled: persistProjects,
    });

    this.logStore = new ServiceLogStore({
      stateDir: this.stateDir,
      enabled: options.persistLogs ?? persistProjects,
      maxFileBytes: options.maxLogFileBytes,
      maxRotatedFiles: options.maxRotatedLogs,
    });

    this.versionManager = new VersionManager({
      stateDir: this.stateDir,
      persistSettings: persistProjects,
    });

    this.themeManager = new ThemeManager({
      stateDir: this.stateDir,
      persist: persistProjects,
    });

    const persistSystemLogs =
      options.persistSystemLogs ?? ((options.writeStateFile ?? true) || Boolean(options.stateDir));
    this.systemLogger = new SystemLogger({ stateDir: this.stateDir, persist: persistSystemLogs });
    this.captureProcessErrors = options.captureProcessErrors ?? (options.writeStateFile ?? true);
    this.systemLogger.onEntry((kind, entry) => {
      if (this.systemLogStreams.size === 0) return;
      const payload = `event: ${kind === "agent" ? "agent_call" : "system_log"}\ndata: ${JSON.stringify(entry)}\n\n`;
      for (const client of this.systemLogStreams) {
        try {
          client.write(payload);
        } catch {
          this.systemLogStreams.delete(client);
        }
      }
    });

    this.taskQueue = new TaskQueue({
      onChange: (snapshot) => {
        this.broadcastEvent({
          type: "queue_update",
          timestamp: new Date().toISOString(),
          queue: this.toPublicQueueSnapshot(snapshot),
        });
      },
    });

    this.envManager = new EnvManager({
      stateDir: this.stateDir,
      persistConfig: persistProjects,
      onInstallJobUpdate: (job) => {
        this.broadcastEvent({
          type: "env_install_job",
          timestamp: new Date().toISOString(),
          job,
        });
        if (job.status === "done" || job.status === "failed") {
          this.systemLogger.log({
            level: job.status === "done" ? "INFO" : "ERROR",
            source: "runtime",
            event: `env.install.${job.status}`,
            message: job.message,
            meta: { kind: job.kind, version: job.version, installedPath: job.installedPath },
          });
        }
      },
    });

    this.languageRegistry =
      options.languageRegistry ??
      options.pluginManager?.languageRegistry ??
      createDefaultLanguageRegistry();
    this.ownsDefaultPluginManager = !options.pluginManager;
    this.pluginManager =
      options.pluginManager ??
      new PluginManager({
        stateDir: this.stateDir,
        languageRegistry: this.languageRegistry,
        systemLogger: this.systemLogger,
        persist: persistProjects,
      });

    this.manager = new ServiceManager(options.initialProjects ?? [], {
      stateDir: this.stateDir,
      registry: this.registry,
      logStore: this.logStore,
      envManager: this.envManager,
      languageRegistry: this.languageRegistry,
      pluginManager: this.pluginManager,
      callbacks: {
        onStatusChange: (info) => {
          if (info.status === "failed") {
            this.systemLogger.error(
              "runtime",
              "service.failed",
              `Service ${info.serviceId ?? info.serviceName} entered failed state: ${info.lastError ?? "启动失败"}`,
              undefined,
              { projectRoot: info.projectRoot, serviceName: info.serviceName, pid: info.pid, port: info.port }
            );
          } else if (info.status === "running" || info.status === "stopped") {
            this.systemLogger.info(
              "runtime",
              `service.${info.status}`,
              `Service ${info.serviceId ?? info.serviceName} is ${info.status}`,
              { projectRoot: info.projectRoot, serviceName: info.serviceName, pid: info.pid }
            );
          }
          this.broadcastEvent({
            type: "service_status",
            timestamp: new Date().toISOString(),
            ...info,
          });
        },
        onProjectsChange: (projects) => {
          this.broadcastEvent({
            type: "projects_changed",
            timestamp: new Date().toISOString(),
            projects,
          });
        },
        onLogEntry: (info) => {
          this.broadcastLogLine(info.projectRoot, info.serviceName, info.entry);
        },
      },
    });
    this.startedAt = Date.now();
  }

  public get port(): number {
    return this.actualPort;
  }

  public get url(): string {
    return `http://${this.host}:${this.actualPort}`;
  }

  public getPluginManager(): PluginManager {
    return this.pluginManager;
  }

  public async buildSnapshot(projectRoot?: string): Promise<{
    projects: Awaited<ReturnType<ServiceManager["getProjectSummaries"]>>;
    services: Awaited<ReturnType<ServiceManager["listServices"]>>;
    stats: DaemonStats;
    launchGroups: Awaited<ReturnType<ServiceManager["listLaunchGroups"]>>;
    agentActivity: {
      activities: ReturnType<AgentActivityBuffer["list"]>;
      hasRunning: boolean;
      latest: ReturnType<AgentActivityBuffer["latest"]> | null;
    };
    queue: TaskQueuePublicSnapshot;
    middleware?: MiddlewareStatusSnapshot;
    version: {
      currentVersion: string;
      nodeVersion: string;
      nodePath: string;
      platform: NodeJS.Platform;
      arch: string;
    };
  }> {
    const [projects, services, launchGroups] = await Promise.all([
      this.manager.getProjectSummaries(),
      this.manager.listServices(projectRoot),
      this.manager.listLaunchGroups(),
    ]);
    const middleware = await this.snapshotMiddleware(projectRoot);
    return {
      projects,
      services,
      stats: this.getStats(),
      launchGroups,
      agentActivity: {
        activities: this.agentActivity.list(50),
        hasRunning: this.agentActivity.hasRunning(),
        latest: this.agentActivity.latest() ?? null,
      },
      queue: this.getPublicQueueSnapshot(),
      ...(middleware && middleware.total > 0 ? { middleware } : {}),
      version: {
        currentVersion: this.versionManager.version,
        nodeVersion: process.version,
        nodePath: process.execPath,
        platform: process.platform,
        arch: process.arch,
      },
    };
  }

  /** Reuse 8s cache; if missing, probe concurrently (≤300ms) only when local middleware exists. */
  private async snapshotMiddleware(projectRoot?: string): Promise<MiddlewareStatusSnapshot | undefined> {
    const roots = projectRoot
      ? [path.resolve(projectRoot)]
      : this.manager.getRegisteredProjects();
    if (roots.length === 0) return undefined;
    const snaps: MiddlewareStatusSnapshot[] = [];
    for (const root of roots) {
      const refs = await this.manager.getMiddlewareRefs(root);
      if (refs.length === 0) continue;
      const cached = this.manager.middlewareProbe.peek(root);
      if (cached) {
        snaps.push(cached);
        continue;
      }
      snaps.push(await this.manager.middlewareProbe.probe(refs, { projectRoot: root }));
    }
    if (snaps.length === 0) return undefined;
    if (snaps.length === 1) return snaps[0];
    const items = snaps.flatMap((s) => s.items);
    const online = items.filter((i) => i.online).length;
    return {
      items,
      online,
      total: items.length,
      offline: items.length - online,
      checkedAt: new Date().toISOString(),
      fromCache: snaps.every((s) => s.fromCache),
    };
  }

  public getStats(): DaemonStats {
    const mem = process.memoryUsage();
    return {
      pid: process.pid,
      port: this.actualPort,
      host: this.host,
      version: DAEMON_VERSION,
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      memoryRssMB: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
      heapUsedMB: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
      projectCount: this.manager.getRegisteredProjects().length,
      serviceCounts: this.manager.getQuickServiceCounts(),
    };
  }

  public getPublicQueueSnapshot(): TaskQueuePublicSnapshot {
    return this.toPublicQueueSnapshot(this.taskQueue.snapshot());
  }

  private toPublicQueueSnapshot(snapshot: ReturnType<TaskQueue["snapshot"]>): TaskQueuePublicSnapshot {
    const cpuCount = detectCpuCount();
    return {
      ...snapshot,
      cpuCount,
      recommendedConcurrency: recommendQueueConcurrency(cpuCount),
    };
  }

  private detectRequestSource(req: http.IncomingMessage): QueueTaskSource {
    const raw = req.headers["x-asm-client"];
    const val = (Array.isArray(raw) ? raw[0] : raw)?.trim().toLowerCase();
    if (val === "mcp" || val === "ui") return val;
    return "api";
  }

  private readonly failedBuilds = new Map<string, { projectRoot: string; service?: string; kind: BuildAction; options: BuildRequest }>();
  private readonly operations = new Map<string, { opId: string; targetId: string; kind: QueueTaskKind; explicit: boolean; expires: number; result: Promise<unknown> }>();

  private async runQueued<T>(
    req: http.IncomingMessage, kind: QueueTaskKind, projectRoot: string, serviceName: string,
    run: (signal: AbortSignal, setCancellable: (enabled: boolean) => void) => Promise<T>, params: object = {}
  ) {
    const resolvedTarget = targetIdentity(projectRoot, this.manager.getProjectName(projectRoot), serviceName);
    const selectors = ["targetId", "projectId", "project", "projectRoot", "projectName", "serviceId", "serviceName", "service", "name"];
    const normalized = Object.entries(params).filter(([k]) => !selectors.includes(k)).sort(([a], [b]) => a.localeCompare(b));
    const explicitKey = ("idempotencyKey" in params && params.idempotencyKey) || req.headers["idempotency-key"];
    const key = JSON.stringify([kind, resolvedTarget.targetId, explicitKey || normalized]);
    const previous = this.operations.get(key);
    const pending = kind === "start" && this.manager.history.pendingStart(resolvedTarget.targetId);
    if (pending && (!explicitKey || previous?.opId === pending.opId)) return { resolvedTarget, opId: pending.opId, deduplicated: true, state: "running" } as const;
    if (previous && previous.expires > Date.now()) {
      const snapshot = this.taskQueue.snapshot();
      const active = [...snapshot.queued, ...snapshot.running].find(task => task.opId === previous.opId);
      if (active) return { resolvedTarget, opId: previous.opId, deduplicated: true, state: active.state } as const;
      try {
        return { ...await previous.result as T, resolvedTarget, opId: previous.opId, deduplicated: true, state: "finished" };
      } catch (error) {
        throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), error, { deduplicated: true });
      }
    }
    if (kind === "start" || kind === "stop" || kind === "restart") {
      for (const [cachedKey, cached] of this.operations) {
        if (!cached.explicit && Number.isFinite(cached.expires) && cached.targetId === resolvedTarget.targetId && cached.kind !== kind && ["start", "stop", "restart"].includes(cached.kind)) {
          this.operations.delete(cachedKey);
        }
      }
    }
    const opId = "op_" + randomUUID();
    const record = this.manager.history.begin(opId, resolvedTarget, kind);
    const result = Promise.resolve().then(() => this.taskQueue.enqueue({ kind, projectRoot, ...resolvedTarget, opId, source: this.detectRequestSource(req), retryOf: "retryOf" in params ? String(params.retryOf) : undefined }, (signal, setCancellable) => {
      record.state = "running";
      return this.manager.history.context.run(opId, run, signal, setCancellable);
    }))
      .catch((error: unknown) => {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { opId, resolvedTarget });
      });
    const operation = { opId, targetId: resolvedTarget.targetId, kind, explicit: Boolean(explicitKey), result: result as Promise<unknown>, expires: Infinity };
    this.operations.set(key, operation);
    this.systemLogger.info("runtime", "operation.queued", kind, { opId, targetId: resolvedTarget.targetId });
    try {
      const value = await result;
      const failed = inferOutcome(value).failed;
      if (!(value && typeof value === "object" && "monitoring" in value && value.monitoring)) {
        this.manager.history.finish(record, failed, value);
      }
      if (!explicitKey && failed) {
        if (this.operations.get(key) === operation) this.operations.delete(key);
      }
      if (value && typeof value === "object" && "service" in value && value.service && typeof value.service === "object") {
        Object.assign(value.service, this.manager.history.snapshot(resolvedTarget.targetId));
      }
      return { ...value, resolvedTarget, opId, deduplicated: false, state: "finished" } as const;
    } catch (error) {
      this.manager.history.finish(record, true, error);
      if (!explicitKey && this.operations.get(key) === operation) this.operations.delete(key);
      throw error;
    } finally {
      const retentionMs = explicitKey ? 20000 : 5000;
      operation.expires = Date.now() + retentionMs;
      setTimeout(() => { if (this.operations.get(key) === operation) this.operations.delete(key); }, retentionMs).unref();
    }
  }

  private broadcastLogLine(projectRoot: string, serviceName: string, entry: unknown): void {
    const key = `${path.resolve(projectRoot)}::${serviceName}`;
    const clients = this.logStreams.get(key);
    if (!clients || clients.size === 0) return;
    const payload = `event: log_line\ndata: ${JSON.stringify(entry)}\n\n`;
    for (const client of clients) {
      try {
        client.write(payload);
      } catch {
        clients.delete(client);
      }
    }
  }

  private recordAgentActivity(input: AgentActivityInput): AgentActivityEvent {
    const activity = this.agentActivity.upsert(input);
    this.broadcastEvent({
      type: "agent_activity",
      timestamp: new Date().toISOString(),
      activity,
      recent: this.agentActivity.list(50),
    });
    return activity;
  }

  private broadcastEvent(event: DaemonEvent): void {
    if (this.sseClients.size === 0) return;
    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(payload);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  private async serveStaticAsset(pathname: string, res: http.ServerResponse): Promise<boolean> {
    if (!this.uiPublicDir) {
      this.uiPublicDir = await resolveUiPublicDir();
    }
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    // Prevent path traversal
    if (rel.includes("..") || rel.includes("\\")) return false;
    const fullPath = path.join(this.uiPublicDir, rel);
    const ext = path.extname(fullPath);
    const mime = STATIC_MIME[ext];
    if (!mime) return false;

    try {
      if (rel === "index.html") {
        let html = await fs.readFile(fullPath, "utf8");
        const initialState = await this.buildSnapshot();
        const safeJson = JSON.stringify(initialState).replace(/</g, "\\u003c");
        html = html.replace(
          '<script src="/app.js"></script>',
          `<script>window.__INITIAL_STATE__ = ${safeJson};</script>\n  <script src="/app.js"></script>`
        );
        const buf = Buffer.from(html, "utf8");
        res.writeHead(200, {
          "content-type": mime,
          "content-length": buf.byteLength,
          "cache-control": "no-cache",
        });
        res.end(buf);
        return true;
      }
      const content = await fs.readFile(fullPath);
      res.writeHead(200, {
        "content-type": mime,
        "content-length": content.byteLength,
        "cache-control": "no-cache",
      });
      res.end(content);
      return true;
    } catch {
      return false;
    }
  }

  private async refreshAllProjectsAfterPluginChange(): Promise<void> {
    try {
      const projects = await this.manager.getProjectsWithServices();
      for (const proj of projects) {
        await this.manager.rescanProject(proj.projectRoot).catch(() => undefined);
      }
      const projectsWithServices = await this.manager.getProjectsWithServices();
      await this.envManager.getInventory(projectsWithServices, true).catch(() => undefined);
    } catch {
      // ignore non-fatal refresh errors
    }
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const reqUrl = new URL(req.url ?? "/", `http://${this.host}:${this.actualPort}`);
    const pathname = reqUrl.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    try {
      // Static Desktop UI assets
      if (
        method === "GET" &&
        (pathname === "/" ||
          pathname === "/index.html" ||
          pathname === "/styles.css" ||
          pathname === "/app.js" ||
          pathname === "/logo.png" ||
          pathname === "/favicon.png" ||
          pathname === "/favicon.ico" ||
          pathname === "/favicon.svg")
      ) {
        const served = await this.serveStaticAsset(pathname, res);
        if (served) return;
      }

      if (method === "GET" && (pathname === "/ping" || pathname === "/api/health")) {
        if (this.shuttingDown) {
          sendJson(res, 503, {
            ok: false,
            shuttingDown: true,
            pid: process.pid,
            version: DAEMON_VERSION,
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          host: this.host,
          port: this.actualPort,
          version: DAEMON_VERSION,
          protocolVersion: 1,
          uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
        });
        return;
      }

      // Real-time SSE stream
      if (method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        });
        this.sseClients.add(res);
        const initEvent: DaemonEvent = {
          type: "daemon_stats",
          timestamp: new Date().toISOString(),
          stats: this.getStats(),
        };
        res.write(`event: daemon_stats\ndata: ${JSON.stringify(initEvent)}\n\n`);
        const queueEvent: DaemonEvent = {
          type: "queue_update",
          timestamp: new Date().toISOString(),
          queue: this.getPublicQueueSnapshot(),
        };
        res.write(`event: queue_update\ndata: ${JSON.stringify(queueEvent)}\n\n`);
        const recentActivity = this.agentActivity.list(50);
        if (recentActivity.length > 0) {
          const activityEvent: DaemonEvent = {
            type: "agent_activity",
            timestamp: new Date().toISOString(),
            activity: recentActivity[recentActivity.length - 1],
            recent: recentActivity,
          };
          res.write(`event: agent_activity\ndata: ${JSON.stringify(activityEvent)}\n\n`);
        }
        req.once("close", () => {
          this.sseClients.delete(res);
        });
        return;
      }

      if (method === "GET" && pathname === "/api/stats") {
        sendJson(res, 200, this.getStats());
        return;
      }

      // Application settings (persisted in <stateDir>/settings.json)
      if (method === "GET" && pathname === "/api/settings") {
        const settings = await readSettingsFile(this.stateDir);
        sendJson(res, 200, toPublicSettings(settings));
        return;
      }

      if (method === "POST" && pathname === "/api/settings") {
        const body = await readJsonBody<{
          stopDaemonOnUiClose?: unknown;
          updateRepo?: unknown;
          queueConcurrency?: unknown;
          queueMaxSize?: unknown;
        }>(req);
        if (body.stopDaemonOnUiClose !== undefined && typeof body.stopDaemonOnUiClose !== "boolean") {
          sendJson(res, 400, { error: "stopDaemonOnUiClose must be a boolean" });
          return;
        }
        if (
          body.updateRepo !== undefined &&
          body.updateRepo !== null &&
          typeof body.updateRepo !== "string"
        ) {
          sendJson(res, 400, { error: "updateRepo must be a string or null" });
          return;
        }
        if (
          body.queueConcurrency !== undefined &&
          (typeof body.queueConcurrency !== "number" || !Number.isFinite(body.queueConcurrency))
        ) {
          sendJson(res, 400, { error: "queueConcurrency must be a number" });
          return;
        }
        if (
          body.queueMaxSize !== undefined &&
          (typeof body.queueMaxSize !== "number" || !Number.isFinite(body.queueMaxSize))
        ) {
          sendJson(res, 400, { error: "queueMaxSize must be a number" });
          return;
        }
        const patch: SettingsPatch = {};
        if (typeof body.stopDaemonOnUiClose === "boolean") patch.stopDaemonOnUiClose = body.stopDaemonOnUiClose;
        if (body.updateRepo !== undefined) patch.updateRepo = body.updateRepo as string | null;
        if (typeof body.queueConcurrency === "number") patch.queueConcurrency = body.queueConcurrency;
        if (typeof body.queueMaxSize === "number") patch.queueMaxSize = body.queueMaxSize;
        const updated = toPublicSettings(await updateSettingsFile(this.stateDir, patch));
        if (patch.updateRepo !== undefined) {
          await this.versionManager.setUpdateRepo(patch.updateRepo ?? null);
        }
        if (patch.queueConcurrency !== undefined || patch.queueMaxSize !== undefined) {
          this.taskQueue.configure({
            concurrency: updated.queueConcurrency,
            queueMaxSize: updated.queueMaxSize,
          });
        }
        this.systemLogger.info("daemon", "settings.update", "Application settings updated", {
          changed: Object.keys(patch),
          stopDaemonOnUiClose: updated.stopDaemonOnUiClose,
          queueConcurrency: updated.queueConcurrency,
          queueMaxSize: updated.queueMaxSize,
        });
        sendJson(res, 200, updated);
        return;
      }

      if (method === "GET" && pathname === "/api/queue") {
        sendJson(res, 200, this.getPublicQueueSnapshot());
        return;
      }

      if (method === "POST" && pathname === "/api/queue/pause") {
        const body = await readJsonBody<{ paused?: unknown }>(req);
        if (typeof body.paused !== "boolean") {
          sendJson(res, 400, { error: "paused must be a boolean" });
          return;
        }
        this.taskQueue.setPaused(body.paused);
        this.systemLogger.info(
          "daemon",
          body.paused ? "queue.pause" : "queue.resume",
          body.paused ? "Task queue paused" : "Task queue resumed"
        );
        sendJson(res, 200, this.getPublicQueueSnapshot());
        return;
      }

      if (method === "POST" && pathname === "/api/queue/clear") {
        this.taskQueue.clearRecent();
        sendJson(res, 200, this.getPublicQueueSnapshot());
        return;
      }

      if (method === "POST" && pathname === "/api/queue/cancel-all") {
        const cancelled = this.taskQueue.cancelAllQueued();
        this.systemLogger.info("daemon", "queue.cancel_all", `Cancelled ${cancelled.length} queued task(s)`, {
          count: cancelled.length,
        });
        sendJson(res, 200, { cancelled: cancelled.length, queue: this.getPublicQueueSnapshot() });
        return;
      }

      const queueCancelMatch = method === "POST" ? /^\/api\/queue\/([^/]+)\/cancel$/.exec(pathname)
        : method === "DELETE" ? /^\/api\/queue\/([^/]+)$/.exec(pathname) : null;
      if (queueCancelMatch) {
        const taskId = decodeURIComponent(queueCancelMatch[1]);
        const cancelled = this.taskQueue.cancel(taskId);
        if (!cancelled) {
          sendJson(res, 404, { error: `Queued task "${taskId}" not found or no longer cancellable` });
          return;
        }
        this.systemLogger.info("daemon", "queue.cancel", `Cancelled queued task ${taskId}`, { taskId });
        sendJson(res, 200, { task: cancelled, queue: this.getPublicQueueSnapshot() });
        return;
      }

      // Version & Update Management APIs
      if (method === "GET" && pathname === "/api/version") {
        const forceCheck = reqUrl.searchParams.get("check") === "1" || reqUrl.searchParams.get("check") === "true";
        const info = await this.versionManager.getVersionInfo({ forceCheck });
        sendJson(res, 200, info);
        return;
      }

      if (method === "POST" && pathname === "/api/version/repo") {
        const body = await readJsonBody<{ repo?: string | null }>(req);
        const repo = await this.versionManager.setUpdateRepo(body.repo ?? null);
        const info = await this.versionManager.getVersionInfo({ forceCheck: Boolean(repo) });
        sendJson(res, 200, { updateRepo: repo, version: info });
        return;
      }

      if (method === "GET" && pathname === "/api/middleware") {
        const mwRoot = reqUrl.searchParams.get("projectRoot") || undefined;
        const refresh =
          reqUrl.searchParams.get("refresh") === "1" || reqUrl.searchParams.get("refresh") === "true";
        const snapshot = await this.manager.probeMiddleware({ projectRoot: mwRoot, refresh });
        sendJson(res, 200, snapshot);
        return;
      }

      const queryTarget = () => this.manager.resolveServiceRef(Object.fromEntries(reqUrl.searchParams));
      // Log Management APIs (errors, clear, download, real-time SSE stream)
      if (method === "GET" && pathname === "/api/logs/errors") {
        const { projectRoot, serviceName } = await this.manager.resolveServiceRef(Object.fromEntries(reqUrl.searchParams), { allowProjectLogs: true });
        const result = await this.manager.getLogErrors(projectRoot, serviceName);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/logs/clear") {
        const body = await this.manager.resolveServiceRef(await readJsonBody(req));
        const result = await this.manager.clearLogs(body.projectRoot, body.serviceName);
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/logs/download") {
        const { projectRoot, serviceName } = await queryTarget();
        const { filename, content } = await this.manager.getRawLogForDownload(
          projectRoot,
          serviceName
        );
        const buf = Buffer.from(content, "utf8");
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "content-disposition": `attachment; filename="${filename}"`,
          "content-length": buf.byteLength,
          "cache-control": "no-store",
        });
        res.end(buf);
        return;
      }

      if (method === "GET" && pathname === "/api/logs/stream") {
        const root = reqUrl.searchParams.get("projectRoot");
        const { projectRoot, serviceName } = root && reqUrl.searchParams.get("serviceName") === "@project"
          ? { projectRoot: root, serviceName: "@project" } : await queryTarget();
        const key = `${path.resolve(projectRoot)}::${serviceName}`;
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        });
        let set = this.logStreams.get(key);
        if (!set) {
          set = new Set();
          this.logStreams.set(key, set);
        }
        set.add(res);
        res.write(`event: connected\ndata: ${JSON.stringify({ projectRoot: path.resolve(projectRoot), serviceName })}\n\n`);
        req.once("close", () => {
          set?.delete(res);
          if (set && set.size === 0) this.logStreams.delete(key);
        });
        return;
      }

      // Standardized Language Adapters Metadata API
      if (method === "GET" && pathname === "/api/languages") {
        sendJson(res, 200, {
          languages: this.manager.getLanguageRegistry().listMetadata(),
        });
        return;
      }


      // Config-Based Theme / Skin API
      if (method === "GET" && pathname === "/api/theme") {
        const activeTheme = await this.themeManager.getActiveTheme();
        sendJson(res, 200, {
          themePath: this.themeManager.getThemePath(),
          activeTheme,
          presets: this.themeManager.getPresets(),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/theme") {
        const body = await readJsonBody<Record<string, unknown>>(req);
        const activeTheme = await this.themeManager.updateTheme(body);
        sendJson(res, 200, {
          themePath: this.themeManager.getThemePath(),
          activeTheme,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/theme/import") {
        try {
          let body: Record<string, unknown>;
          try {
            body = await readJsonBody<Record<string, unknown>>(req);
          } catch {
            throw new Error("皮肤导入失败：JSON 格式无效，请检查语法。");
          }
          const payload =
            typeof body.raw === "string"
              ? body.raw
              : (body as Record<string, unknown>);
          const activeTheme = await this.themeManager.importTheme(payload);
          sendJson(res, 200, {
            themePath: this.themeManager.getThemePath(),
            activeTheme,
          });
        } catch (err) {
          sendJson(res, 400, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (method === "POST" && pathname === "/api/theme/reset") {
        const body = await readJsonBody<{ presetId?: string }>(req);
        const activeTheme = await this.themeManager.resetTheme(body.presetId);
        sendJson(res, 200, {
          themePath: this.themeManager.getThemePath(),
          activeTheme,
        });
        return;
      }

      // Plugin Architecture API
      if (method === "GET" && pathname === "/api/plugins") {
        sendJson(res, 200, {
          pluginsDir: this.pluginManager.pluginsDir,
          plugins: this.pluginManager.list(),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/plugins/tools") {
        const tools = this.pluginManager.getMcpTools().map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema ?? {},
        }));
        sendJson(res, 200, { tools });
        return;
      }

      const pluginToolCallMatch = pathname.match(/^\/api\/plugins\/tools\/([^/]+)\/call$/);
      if (method === "POST" && pluginToolCallMatch) {
        const toolName = decodeURIComponent(pluginToolCallMatch[1]);
        const tool = this.pluginManager.getMcpTools().find((t) => t.name === toolName);
        if (!tool) {
          sendJson(res, 404, { error: `Plugin MCP tool not found or disabled: ${toolName}` });
          return;
        }
        const body = await readJsonBody<{ arguments?: Record<string, unknown> }>(req);
        try {
          const result = await tool.handler(body?.arguments ?? {});
          sendJson(res, 200, { ok: true, result });
        } catch (err) {
          sendJson(res, 500, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (method === "POST" && pathname === "/api/plugins/reload") {
        await this.pluginManager.loadExternalPlugins();
        await this.refreshAllProjectsAfterPluginChange();
        sendJson(res, 200, {
          pluginsDir: this.pluginManager.pluginsDir,
          plugins: this.pluginManager.list(),
        });
        return;
      }

      const pluginToggleMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/toggle$/);
      if (method === "POST" && pluginToggleMatch) {
        const pluginId = decodeURIComponent(pluginToggleMatch[1]);
        const body = await readJsonBody<{ enabled?: boolean }>(req);
        if (typeof body.enabled !== "boolean") {
          sendJson(res, 400, { error: "Field 'enabled' (boolean) is required." });
          return;
        }
        const plugin = await this.pluginManager.toggle(pluginId, body.enabled);
        await this.refreshAllProjectsAfterPluginChange();
        sendJson(res, 200, {
          plugin,
          plugins: this.pluginManager.list(),
        });
        return;
      }

      const pluginConfigMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/config$/);
      if (method === "POST" && pluginConfigMatch) {
        const pluginId = decodeURIComponent(pluginConfigMatch[1]);
        const body = await readJsonBody<{ config?: Record<string, unknown> }>(req);
        if (!body.config || typeof body.config !== "object") {
          sendJson(res, 400, { error: "Field 'config' (object) is required." });
          return;
        }
        const plugin = await this.pluginManager.updateConfig(pluginId, body.config);
        sendJson(res, 200, {
          plugin,
          plugins: this.pluginManager.list(),
        });
        return;
      }


      // Runtime Environment Dependency Management APIs
      if (method === "GET" && (pathname === "/api/env" || pathname === "/api/env/check")) {
        const refresh =
          reqUrl.searchParams.get("refresh") === "1" ||
          reqUrl.searchParams.get("refresh") === "true";
        const projectsWithServices = await this.manager.getProjectsWithServices();
        const inventory = await this.envManager.getInventory(projectsWithServices, refresh);
        sendJson(res, 200, inventory);
        return;
      }

      if (method === "POST" && (pathname === "/api/env/config" || pathname === "/api/env/override")) {
        const body = await readJsonBody<{
          mirrors?: import("../types.js").EnvMirrorConfig;
          defaults?: import("../types.js").RuntimeOverride;
          project?: { projectRoot: string; override: import("../types.js").RuntimeOverride | null };
          service?: { projectRoot: string; serviceName: string; override: import("../types.js").RuntimeOverride | null };
        }>(req);
        const config = await this.envManager.saveConfig(body);
        this.systemLogger.info("daemon", "env.config_saved", "Updated runtime environment configuration");
        sendJson(res, 200, { ok: true, config });
        return;
      }

      if (method === "POST" && pathname === "/api/env/install") {
        const body = await readJsonBody<{
          kind?: "jdk" | "maven" | "node";
          version?: string;
          downloadUrl?: string;
        }>(req);
        if (!body.kind || !["jdk", "maven", "node"].includes(body.kind)) {
          sendJson(res, 400, { error: "kind must be one of: jdk, maven, node" });
          return;
        }
        const version = body.version?.trim() || (body.kind === "jdk" ? "17" : body.kind === "maven" ? "3.9.9" : "20");
        const job = this.envManager.startInstall({
          kind: body.kind,
          version,
          downloadUrl: body.downloadUrl,
        });
        this.systemLogger.info("runtime", "env.install.start", `Started installing ${body.kind} ${version}`, {
          jobId: job.id,
          kind: body.kind,
          version,
        });
        sendJson(res, 202, { ok: true, job });
        return;
      }

      if (method === "GET" && pathname === "/api/env/install-jobs") {
        sendJson(res, 200, { jobs: this.envManager.getInstallJobs() });
        return;
      }

      // Software System Logs, Agent Call Audit, and live Agent activity APIs
      if (pathname.startsWith("/api/system-logs") || pathname === "/api/agent-activity") {
        const handled = await this.handleSystemLogRoute(method, pathname, reqUrl, req, res);
        if (handled) return;
      }

      if (method === "POST" && (pathname === "/api/mcp/selftest" || pathname === "/api/mcp/clients/custom")) {
        const allowed = ["127.0.0.1","localhost"].map(host => host + ":" + req.socket.localPort);
        if (req.socket.localAddress !== "127.0.0.1" || req.socket.remoteAddress !== "127.0.0.1" ||
            !allowed.includes(req.headers.host ?? "") || (req.headers.origin && !allowed.includes(req.headers.origin.replace(/^http:\/\//,"")))) {
          sendJson(res, 403, { error: "仅允许本机控制台访问" });
          return;
        }
      }
      if (method === "POST" && pathname === "/api/mcp/selftest") {
        const { selfTest } = await import("../mcp/clientConfig.js");
        sendJson(res, 200, await selfTest(resolveServeCommand(this.mcpServeCommand), req.socket.localPort!));
        return;
      }
      if (method === "POST" && pathname === "/api/mcp/clients/custom") {
        const body = await readJsonBody<{configPath?: string; serverName?: string; format?: string}>(req);
        const file = body.configPath;
        const name = body.serverName ?? "app-services-manager";
        if (typeof file !== "string" || !path.isAbsolute(file) || !/\.(toml|json)$/i.test(file) || typeof name !== "string" || !/^[\w-]+$/.test(name) || ["constructor","__proto__","prototype"].includes(name)) {
          sendJson(res, 400, {error:"参数或配置格式无效"}); return;
        }
        const format = body.format === "toml" || body.format === "json" ? body.format : file.toLowerCase().endsWith(".toml") ? "toml" : "json";
        const result = await installMcpClient(path.basename(file) === "mcp.json" && path.basename(path.dirname(file)) === ".vscode" ? "vscode" : "cursor", {configPath:file, serverName:name, format, serveCommand:this.mcpServeCommand});
        sendJson(res, 200, {result}); return;
      }
      // Cursor / Claude Code MCP one-click install (probe, backup, incremental merge)
      if (method === "GET" && pathname === "/api/mcp/clients") {
        const snapshot = await probeMcpClients({
          homeDir: this.mcpHomeDir,
          serveCommand: this.mcpServeCommand,
        });
        sendJson(res, 200, snapshot);
        return;
      }

      if (method === "POST" && pathname === "/api/mcp/clients/install") {
        const body = await readJsonBody<{ client?: string }>(req);
        const client = isClient(body.client) ? body.client : null;
        if (!client) {
          sendJson(res, 400, { error: "不支持的 MCP 客户端" });
          return;
        }
        try {
          const result = await installMcpClient(client, {
            homeDir: this.mcpHomeDir,
            serveCommand: this.mcpServeCommand,
          });
          this.systemLogger.info(
            "daemon",
            "mcp.client_install",
            `MCP ${client} ${result.action} -> ${result.configPath}`,
            { client, action: result.action, backupPath: result.backupPath }
          );
          sendJson(res, 200, { ok: true, result });
        } catch (err) {
          const code = err instanceof McpConfigError ? err.code : "WRITE_FAILED";
          const message = err instanceof Error ? err.message : String(err);
          this.systemLogger.warn("daemon", "mcp.client_install_failed", message, { client, code });
          sendJson(res, code === "JSON_INVALID" || code === "EACCES" ? 409 : 500, {
            ok: false,
            error: message,
            code,
          });
        }
        return;
      }

      if (method === "GET" && pathname === "/api/mcp/clients/test") {
        const raw = reqUrl.searchParams.get("client");
        const client = isClient(raw) ? raw : null;
        if (!client) {
          sendJson(res, 400, { error: "不支持的 MCP 客户端" });
          return;
        }
        const result = await testMcpClient(client, {
          homeDir: this.mcpHomeDir,
          serveCommand: this.mcpServeCommand,
        });
        sendJson(res, 200, result);
        return;
      }

      // Persistent Project Management APIs
      if (method === "GET" && pathname === "/api/snapshot") {
        const projectRoot = reqUrl.searchParams.get("projectRoot") || undefined;
        const snapshot = await this.buildSnapshot(projectRoot || undefined);
        sendJson(res, 200, snapshot);
        return;
      }

      if (method === "GET" && pathname === "/api/projects") {
        const projects = await this.manager.getProjectSummaries();
        sendJson(res, 200, { projects });
        return;
      }

      if (method === "POST" && pathname === "/api/projects") {
        const body = await readJsonBody<{ path?: string; projectRoot?: string; alias?: string }>(req);
        const target = body.path || body.projectRoot;
        if (!target) {
          sendJson(res, 400, { error: "path (or projectRoot) is required" });
          return;
        }
        const result = await this.manager.importProject(target, body.alias);
        this.systemLogger.info("daemon", "project.import", `Imported project ${path.resolve(target)}`, {
          path: path.resolve(target),
          alias: body.alias,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "DELETE" && pathname === "/api/projects") {
        const body = await readJsonBody<{ path?: string; projectRoot?: string; force?: boolean }>(req);
        const target = body.path || body.projectRoot || reqUrl.searchParams.get("path") || undefined;
        const force = body.force ?? reqUrl.searchParams.get("force") === "true";
        if (!target) {
          sendJson(res, 400, { error: "path (or projectRoot) is required" });
          return;
        }
        const result = await this.manager.unregisterProject(target, force);
        this.systemLogger.info("daemon", "project.remove", `Removed project ${target}`, { target, force });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/projects/rescan") {
        const body = await readJsonBody<{ path?: string; projectRoot?: string }>(req);
        const target = body.path || body.projectRoot;
        if (!target) {
          sendJson(res, 400, { error: "path (or projectRoot) is required" });
          return;
        }
        const services = await this.manager.rescanProject(target);
        this.systemLogger.info("discovery", "project.rescan", `Rescanned project ${path.resolve(target)}: ${services.length} services`, {
          path: path.resolve(target),
          services: services.length,
        });
        sendJson(res, 200, { projectRoot: path.resolve(target), services });
        return;
      }

      // Filesystem Browser & Native Folder Picker APIs
      if (method === "POST" && pathname === "/api/fs/pick-folder") {
        const result = await pickNativeFolder();
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/fs/browse") {
        const target = reqUrl.searchParams.get("path") || undefined;
        const modeParam = reqUrl.searchParams.get("mode");
        const mode = modeParam === "file" ? "file" : "dir";
        const extParam = reqUrl.searchParams.get("ext") || "";
        const extensions = extParam
          ? extParam.split(",").map((s) => s.trim()).filter(Boolean)
          : undefined;
        const includeHidden =
          reqUrl.searchParams.get("includeHidden") === "1" ||
          reqUrl.searchParams.get("includeHidden") === "true";
        const result = await browseDirectory(target, { mode, extensions, includeHidden });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/resolve") {
        const body = await readJsonBody<{ serviceName?: string; project?: string; projectRoot?: string }>(req);
        const ref = await this.manager.resolveServiceRef({ ...body, serviceName: body.serviceName ?? "" });
        sendJson(res, 200, ref);
        return;
      }

      if (method === "PATCH" && pathname === "/api/projects") {
        const body = await readJsonBody<{ path?: string; projectRoot?: string; project?: string; alias?: string }>(req);
        const target = body.path || body.projectRoot || body.project;
        if (!target) {
          sendJson(res, 400, { error: "path (projectRoot / project) is required" });
          return;
        }
        const summary = await this.manager.setProjectAlias(target, body.alias);
        sendJson(res, 200, { project: summary });
        return;
      }

      // Legacy / Core MCP Daemon APIs (kept 100% compatible)
      if (method === "GET" && pathname === "/projects") {
        sendJson(res, 200, { projects: this.manager.getRegisteredProjects() });
        return;
      }

      if (method === "POST" && pathname === "/projects") {
        const body = await readJsonBody<{ projectRoot?: string }>(req);
        if (!body.projectRoot) {
          sendJson(res, 400, { error: "projectRoot is required" });
          return;
        }
        const registered = this.manager.registerProject(body.projectRoot);
        this.systemLogger.info("daemon", "project.register", `Registered project ${registered}`, { path: registered });
        sendJson(res, 200, { projectRoot: registered });
        return;
      }

      const retry = /^\/api\/operations\/([^/]+)\/retry$/.exec(pathname);
      if (method === "POST" && retry) {
        const old = this.failedBuilds.get(retry[1]);
        const task = this.taskQueue.snapshot().recent.find(item => item.opId === retry[1]);
        if (!old || task?.outcome !== "failed" || !this.manager.getRegisteredProjects().includes(old.projectRoot)) {
          sendJson(res, 409, { error: "当前任务不适用重试" });
          return;
        }
        const result = await this.runQueued(req, old.kind, old.projectRoot, old.service ?? "@project",
          (signal, cancel) => this.manager.runBuild(old.projectRoot, old.service, old.kind, old.options, signal, cancel),
          { retryOf: retry[1], idempotencyKey: retry[1] });
        sendJson(res, 200, result);
        return;
      }
      const buildRoute = /^\/api\/(projects|services)\/(install|build)$/.exec(pathname);
      if (method === "POST" && buildRoute) {
        const { z } = await import("zod");
        const parsed = z.object({
          idempotencyKey: z.string().min(1).optional(), requestId: z.string().optional(), targetId: z.string().optional(), projectId: z.string().optional(), project: z.string().optional(), service: z.string().optional(), name: z.string().optional(),
          projectRoot: z.string().min(1).optional(), projectName: z.string().min(1).optional(),
          serviceId: z.string().min(1).optional(), serviceName: z.string().min(1).optional(),
          mode: z.enum(["full", "incremental"]).optional(), clean: z.boolean().optional(), skipTests: z.boolean().optional(),
        }).safeParse(await readJsonBody(req));
        if (!parsed.success) { sendJson(res, 400, { error: "安装或构建参数无效" }); return; }
        const body = parsed.data;
        const project = body.projectId ?? body.project ?? body.projectRoot ?? body.projectName;
        const kind = buildRoute[2] === "install" ? "install" : body.mode === "incremental" ? "incremental_build" : "full_build";
        const roots = this.manager.getRegisteredProjects();
        const requested = project ? this.manager.resolveProjectRef(project) : undefined;
        if (requested && !roots.includes(requested)) { sendJson(res, 404, { error: "项目未导入" }); return; }
        for (const selector of [body.projectRoot,body.projectId,body.project,body.projectName]) {
          if (selector && this.manager.resolveProjectRef(selector) !== requested) {
            sendJson(res, 400, { error: "项目选择与工作树不一致" });
            return;
          }
        }
        const ref = buildRoute[1] === "services" || body.targetId ? await this.manager.resolveServiceRef({
          ...body, projectRoot: requested, serviceName: body.serviceId ?? body.serviceName ?? "",
        }) : undefined;
        if (ref && requested && ref.projectRoot !== requested) {
          sendJson(res, 400, { error: "目标标识与请求工作树不一致" });
          return;
        }
        const projectRoot = ref?.projectRoot ?? requested ?? (roots.length === 1 ? roots[0] : undefined);
        if (!projectRoot) { sendJson(res, 400, { error: "请选择一个项目" }); return; }
        const service = buildRoute[1] === "services" && ref?.serviceName !== "@project" ? ref?.serviceName : undefined;
        const result = await this.runQueued(req, kind, projectRoot, service ?? "@project",
          (signal, setCancellable) => this.manager.runBuild(projectRoot, service, kind, body, signal, setCancellable), body).catch(error => {
            if (error.opId && !this.failedBuilds.has(error.opId)) {
              if (this.failedBuilds.size >= 80) this.failedBuilds.delete(this.failedBuilds.keys().next().value!);
              this.failedBuilds.set(error.opId, {projectRoot, service, kind, options:body});
            }
            throw error;
          });
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && (pathname === "/services" || pathname === "/api/services")) {
        const projectRoot = reqUrl.searchParams.get("projectId") ?? reqUrl.searchParams.get("project") ?? reqUrl.searchParams.get("projectRoot") ?? undefined;
        const services = await this.manager.listServices(projectRoot);
        sendJson(res, 200, { services });
        return;
      }

      if (method === "GET" && pathname === "/api/overrides") {
        const { projectRoot, serviceName } = await queryTarget();
        const result = await this.manager.getServiceOverride(projectRoot, serviceName);
        sendJson(res, 200, result);
        return;
      }

      if (method === "PUT" && pathname === "/api/overrides") {
        const input = await readJsonBody<{
          projectRoot?: string;
          serviceName?: string;
          override?: ServiceParamOverride;
        }>(req);
        const body = { ...input, ...await this.manager.resolveServiceRef(input) };
        const result = await this.manager.saveServiceOverride(
          body.projectRoot,
          body.serviceName,
          body.override ?? {}
        );
        this.systemLogger.info(
          "runtime",
          "service.override.save",
          result.message,
          {
            projectRoot: body.projectRoot,
            serviceName: body.serviceName,
            port: result.override.port,
            profile: result.override.profile,
            script: result.override.script,
            envKeys: envKeysOnly(result.override.env),
            pendingRestart: result.pendingRestart,
          }
        );
        sendJson(res, 200, result);
        return;
      }

      if (method === "DELETE" && pathname === "/api/overrides") {
        const body = await this.manager.resolveServiceRef(await readJsonBody(req));
        const result = await this.manager.clearServiceOverride(body.projectRoot, body.serviceName);
        this.systemLogger.info("runtime", "service.override.clear", result.message, {
          projectRoot: body.projectRoot,
          serviceName: body.serviceName,
          pendingRestart: result.pendingRestart,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/launch-groups") {
        const groups = await this.manager.listLaunchGroups();
        sendJson(res, 200, { groups });
        return;
      }

      if (method === "POST" && pathname === "/api/launch-groups") {
        const body = await readJsonBody<{
          name?: string;
          projectRoot?: string;
          readyTimeoutSec?: number;
          members?: LaunchGroupMember[];
        }>(req);
        if (!body.name || !body.projectRoot) {
          sendJson(res, 400, { error: "name and projectRoot are required" });
          return;
        }
        try {
          const group = await this.manager.saveLaunchGroup({
            name: body.name,
            projectRoot: body.projectRoot,
            readyTimeoutSec: body.readyTimeoutSec,
            members: body.members ?? [],
          });
          sendJson(res, 200, { group });
        } catch (err) {
          this.sendLaunchGroupError(res, err);
        }
        return;
      }

      const lgMatch = pathname.match(/^\/api\/launch-groups\/([^/]+)(?:\/(start|stop))?$/);
      if (lgMatch) {
        const groupId = decodeURIComponent(lgMatch[1]);
        const action = lgMatch[2];
        if (method === "PUT" && !action) {
          const body = await readJsonBody<{
            name?: string;
            projectRoot?: string;
            readyTimeoutSec?: number;
            members?: LaunchGroupMember[];
          }>(req);
          try {
            const existing = (await this.manager.listLaunchGroups()).find((g) => g.id === groupId);
            const group = await this.manager.saveLaunchGroup({
              id: groupId.startsWith("yaml:") ? undefined : groupId,
              name: body.name || existing?.name || "group",
              projectRoot: body.projectRoot || existing?.projectRoot || "",
              readyTimeoutSec: body.readyTimeoutSec ?? existing?.readyTimeoutSec,
              members: body.members ?? existing?.members ?? [],
            });
            sendJson(res, 200, { group });
          } catch (err) {
            this.sendLaunchGroupError(res, err);
          }
          return;
        }
        if (method === "DELETE" && !action) {
          try {
            const ok = await this.manager.deleteLaunchGroup(groupId);
            sendJson(res, 200, { deleted: ok });
          } catch (err) {
            this.sendLaunchGroupError(res, err);
          }
          return;
        }
        if (method === "POST" && action === "start") {
          try {
            const group = (await this.manager.listLaunchGroups()).find(g => g.id === groupId);
            if (!group) throw new Error("启动组不存在");
            const result = await this.runQueued(req, "start", group.projectRoot, "@group/" + groupId, () => this.manager.startLaunchGroup(groupId));
            sendJson(res, 200, result);
          } catch (err) {
            this.sendLaunchGroupError(res, err);
          }
          return;
        }
        if (method === "POST" && action === "stop") {
          try {
            const group = (await this.manager.listLaunchGroups()).find(g => g.id === groupId);
            if (!group) throw new Error("启动组不存在");
            const result = await this.runQueued(req, "stop", group.projectRoot, "@group/" + groupId, () => this.manager.stopLaunchGroup(groupId));
            sendJson(res, 200, result);
          } catch (err) {
            this.sendLaunchGroupError(res, err);
          }
          return;
        }
      }

      if (method === "GET" && pathname === "/api/ports/diagnose") {
        const portParam = reqUrl.searchParams.get("port");
        if (["serviceName", "service", "name", "serviceId", "targetId"].some(key => reqUrl.searchParams.has(key))) {
          const { projectRoot, serviceName } = await queryTarget();
          const occupant = await this.manager.diagnoseServicePort(projectRoot, serviceName);
          sendJson(res, 200, { occupant: occupant ?? null });
          return;
        }
        const port = Number.parseInt(portParam || "", 10);
        if (!Number.isFinite(port)) {
          sendJson(res, 400, { error: "port or projectRoot+serviceName is required" });
          return;
        }
        const occupant = await diagnosePort(port);
        sendJson(res, 200, { occupant: occupant ?? null });
        return;
      }

      if (method === "POST" && pathname === "/api/ports/release") {
        const body = await readJsonBody<{
          port?: number;
          pid?: number;
          confirm?: boolean;
          projectRoot?: string;
          serviceName?: string;
          startAfter?: boolean;
        }>(req);
        if (!body.pid || body.confirm !== true) {
          sendJson(res, 400, { error: "pid and confirm=true are required" });
          return;
        }
        if (["serviceName", "service", "name", "serviceId", "targetId"].some(key => key in body)) {
          const result = await this.manager.releaseServicePort({
            ...await this.manager.resolveServiceRef(body),
            pid: body.pid,
            confirm: true,
            startAfter: body.startAfter,
          });
          sendJson(res, result.ok ? 200 : 409, result);
          return;
        }
        if (typeof body.port !== "number") {
          sendJson(res, 400, { error: "port or projectRoot+serviceName is required" });
          return;
        }
        const result = await releasePort({ port: body.port, pid: body.pid, confirm: true });
        sendJson(res, result.ok ? 200 : 409, result);
        return;
      }

      if (method === "POST" && pathname === "/services/start") {
        const input = await readJsonBody<StartServiceOptions>(req);
        const body = { ...input, ...await this.manager.resolveServiceRef(input) };
        const result = await this.runQueued(req, "start", body.projectRoot, body.serviceName, () =>
          this.manager.startService(body), body
        );
        if (result.deduplicated) { sendJson(res, 200, result); return; }
        this.logServiceAction("start", body.projectRoot, body.serviceName, result.ready || Boolean(result.monitoring || result.cancelled), result.message);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/services/stop") {
        const input = await readJsonBody<{ projectRoot?: string; serviceName?: string }>(req);
        const body = { ...input, ...await this.manager.resolveServiceRef(input) };
        const result = await this.runQueued(req, "stop", body.projectRoot, body.serviceName, () => this.manager.stopService(body.projectRoot, body.serviceName), body);
        if (result.deduplicated) { sendJson(res, 200, result); return; }
        this.logServiceAction("stop", body.projectRoot, body.serviceName, result.stopped, result.message);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/services/restart") {
        const input = await readJsonBody<StartServiceOptions>(req);
        const body = { ...input, ...await this.manager.resolveServiceRef(input) };
        const result = await this.runQueued(req, "restart", body.projectRoot, body.serviceName, () =>
          this.manager.restartService(body), body
        );
        if (result.deduplicated) { sendJson(res, 200, result); return; }
        this.logServiceAction("restart", body.projectRoot, body.serviceName, result.ready || Boolean(result.monitoring || result.cancelled), result.message);
        sendJson(res, 200, result);
        return;
      }

      const operationRoute = /^\/api\/operations\/([^/]+)(?:\/(logs))?$/.exec(pathname);
      const serviceRoute = /^\/api\/services\/([^/]+)\/(logs|health)$/.exec(pathname);
      if (method === "GET" && (operationRoute || serviceRoute || (pathname === "/services/logs" && ["opId", "limit", "cursor"].some(key => reqUrl.searchParams.has(key))))) {
        const query = Object.fromEntries(reqUrl.searchParams);
        const id = serviceRoute ? decodeURIComponent(serviceRoute[1]) : query.serviceName;
        const projectTarget = query.projectRoot && id === "@project";
        const target = operationRoute ? undefined : projectTarget
          ? { projectRoot: query.projectRoot, ...targetIdentity(query.projectRoot, this.manager.getProjectName(query.projectRoot), "@project") }
          : await this.manager.resolveServiceRef({ ...query, serviceName: id,
              targetId: query.targetId ?? (id?.includes("%") && id.includes("/") ? id : undefined) });
        if (target && serviceRoute?.[2] === "health") {
          sendJson(res, 200, await this.manager.checkHealth(target.projectRoot, target.serviceName));
          return;
        }
        const opId = operationRoute?.[1] ?? query.opId;
        const cursor = Number(query.cursor ?? 0);
        const limit = Number(query.limit ?? 80);
        if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1) {
          sendJson(res, 400, { error: "日志游标或条数无效" });
          return;
        }
        if (opId) {
          const page = this.manager.history.page(opId, cursor, limit, target?.targetId);
          sendJson(res, page ? 200 : 404, page ?? { error: "未找到操作" });
          return;
        }
        if (target) {
          sendJson(res, 200, { ...await this.manager.getLogPage(target.projectRoot, target.serviceName, cursor, limit), cursor, targetId: target.targetId, failureSummary: this.manager.history.snapshot(target.targetId).lastFailure });
          return;
        }
      }
      if (method === "GET" && pathname === "/services/logs") {
        const query = Object.fromEntries(reqUrl.searchParams);
        const { projectRoot, serviceName } = query.projectRoot && query.serviceName === "@project"
          ? { projectRoot: query.projectRoot, serviceName: query.serviceName }
          : await this.manager.resolveServiceRef({ ...query, serviceName: query.serviceName ?? "" });
        const linesParam = reqUrl.searchParams.get("lines");
        const levelParam = reqUrl.searchParams.get("level") as LogLevel | null;
        const keywordParam = reqUrl.searchParams.get("keyword") || undefined;
        const startupOnly = reqUrl.searchParams.get("startupOnly") === "true";
        const errorsOnly = reqUrl.searchParams.get("errorsOnly") === "true";

        const result = await this.manager.getLogs({
          projectRoot,
          serviceName,
          lines: linesParam ? Number.parseInt(linesParam, 10) : undefined,
          level: levelParam || undefined,
          keyword: keywordParam,
          startupOnly,
          errorsOnly,
        });
        sendJson(res, 200, result);
        return;
      }

      // Java Debug (Arthas MCP Proxy), Hybrid Fast Compile & Standard HotSwap APIs
      const svcActionMatch = /^\/api\/services\/([^/]+)\/(debug\/(?:status|attach|detach|exec)|compile|hot-reload)$/.exec(
        pathname
      );
      if (svcActionMatch) {
        const rawId = decodeURIComponent(svcActionMatch[1]);
        const sub = svcActionMatch[2];

        const resolveTarget = async (body?: { projectRoot?: string; serviceName?: string }) => {
          const query = Object.fromEntries(reqUrl.searchParams);
          return this.manager.resolveServiceRef({ ...query, ...body, serviceName: body?.serviceName ?? query.serviceName ?? rawId });

        };

        if (method === "GET" && sub === "debug/status") {
          const target = await resolveTarget();
          const status = await this.manager.getArthasStatus(target.projectRoot, target.serviceName);
          sendJson(res, 200, status);
          return;
        }

        if (method === "POST" && sub === "debug/attach") {
          const body = await readJsonBody<{ projectRoot?: string; serviceName?: string }>(req);
          const target = await resolveTarget(body);
          const result = await this.manager.debugJavaService({
            projectRoot: target.projectRoot,
            serviceName: target.serviceName,
            action: "attach",
          });
          this.systemLogger.log({
            level: result.ok ? "INFO" : "WARN",
            source: "runtime",
            event: "java.debug.attach",
            message: result.message,
            meta: { serviceId: result.serviceId, ok: result.ok, durationMs: result.durationMs },
          });
          sendJson(res, result.ok ? 200 : 400, result);
          return;
        }

        if (method === "POST" && sub === "debug/detach") {
          const body = await readJsonBody<{ projectRoot?: string; serviceName?: string }>(req);
          const target = await resolveTarget(body);
          const result = await this.manager.debugJavaService({
            projectRoot: target.projectRoot,
            serviceName: target.serviceName,
            action: "detach",
          });
          this.systemLogger.info("runtime", "java.debug.detach", result.message, {
            serviceId: result.serviceId,
          });
          sendJson(res, 200, result);
          return;
        }

        if (method === "POST" && sub === "debug/exec") {
          const body = await readJsonBody<Partial<ArthasDebugRequest> & { action?: ArthasDebugAction }>(req);
          const target = await resolveTarget(body);
          const action = body.action ?? "status";
          const result = await this.manager.debugJavaService({
            ...body,
            projectRoot: target.projectRoot,
            serviceName: target.serviceName,
            action,
          });
          sendJson(res, result.ok ? 200 : 400, result);
          return;
        }

        if (method === "POST" && sub === "compile") {
          const body = await readJsonBody<{
            projectRoot?: string;
            serviceName?: string;
            mode?: "auto" | "fast" | "full";
            files?: string[];
          }>(req);
          const target = await resolveTarget(body);
          const result = await this.runQueued(req, "compile", target.projectRoot, target.serviceName, () =>
            this.manager.compileService({
              projectRoot: target.projectRoot,
              serviceName: target.serviceName,
              mode: body.mode,
              files: body.files,
            }), body
          );
        if (result.deduplicated) { sendJson(res, 200, result); return; }
          this.systemLogger.log({
            level: result.ok ? "INFO" : "WARN",
            source: "runtime",
            event: "java.compile",
            message: result.message,
            meta: {
              serviceId: result.serviceId,
              strategy: result.strategy,
              ok: result.ok,
              durationMs: result.durationMs,
              compiledCount: result.compiledClasses.length,
              errorCount: result.errors.length,
            },
          });
          sendJson(res, 200, result);
          return;
        }

        if (method === "POST" && sub === "hot-reload") {
          const body = await readJsonBody<{
            projectRoot?: string;
            serviceName?: string;
            compile?: boolean;
            mode?: "auto" | "fast" | "full";
            files?: string[];
            classes?: string[];
          }>(req);
          const target = await resolveTarget(body);
          const result = await this.runQueued(req, "hot_reload", target.projectRoot, target.serviceName, () =>
            this.manager.hotReloadService({
              projectRoot: target.projectRoot,
              serviceName: target.serviceName,
              compile: body.compile,
              mode: body.mode,
              files: body.files,
              classes: body.classes,
            }), body
          );
        if (result.deduplicated) { sendJson(res, 200, result); return; }
          this.systemLogger.log({
            level: result.ok ? "INFO" : "WARN",
            source: "runtime",
            event: "java.hot_reload",
            message: result.message,
            meta: {
              serviceId: result.serviceId,
              method: result.method,
              ok: result.ok,
              requiresRestart: result.requiresRestart,
              durationMs: result.durationMs,
              reloadedCount: result.reloadedClasses.length,
            },
          });
          sendJson(res, 200, result);
          return;
        }
      }

      if (method === "GET" && pathname === "/services/health") {
        const query = Object.fromEntries(reqUrl.searchParams);
        const { projectRoot, serviceName } = await this.manager.resolveServiceRef({ ...query, serviceName: query.serviceName ?? "" });
        const result = await this.manager.checkHealth(projectRoot, serviceName);
        sendJson(res, 200, result);
        return;
      }

      if (
        method === "POST" &&
        (pathname === "/shutdown" || pathname === "/api/shutdown" || pathname === "/api/daemon/shutdown")
      ) {
        // Body is intentionally ignored so navigator.sendBeacon (text/plain) works too.
        req.resume();
        this.shuttingDown = true;
        sendJson(res, 200, { ok: true, message: "Shutting down daemon" });
        setTimeout(() => {
          void this.stop();
        }, 50);
        return;
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err: unknown) {
      if (err instanceof TaskQueueFullError) {
        this.systemLogger.warn("daemon", "queue.full", err.message, {
          method,
          path: pathname,
          queued: err.snapshot.counts.queued,
          queueMaxSize: err.snapshot.config.queueMaxSize,
        });
        sendJson(res, 429, { error: err.message, code: err.code, queue: this.toPublicQueueSnapshot(err.snapshot) });
        return;
      }
      if (err instanceof Error && "code" in err && err.code === "QUEUE_CANCELLED") {
        sendJson(res, 409, { ...operationReceipt(err), code: err.code, taskId: "taskId" in err ? err.taskId : undefined, error: err.message, state: "finished", outcome: "cancelled" });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.systemLogger.error("daemon", "http.error", `${method} ${pathname} failed: ${message}`, err, {
        method,
        path: pathname,
      });
      if (err instanceof Error && "candidates" in err) sendJson(res, 409, { error: message, code: "AMBIGUOUS_TARGET", candidates: err.candidates });
      else sendJson(res, 500, { ...(err instanceof Error && "opId" in err ? { ...operationReceipt(err), state: "finished", outcome: "failed" } : {}), error: message });
    }
  }

  private sendLaunchGroupError(res: http.ServerResponse, err: unknown): void {
    if (err instanceof LaunchGroupCycleError) {
      sendJson(res, 400, { ...operationReceipt(err), error: err.message, code: err.code, cycle: err.cyclePath });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, 400, { ...operationReceipt(err), error: message });
  }

  private logServiceAction(
    action: "start" | "stop" | "restart",
    projectRoot: string,
    serviceName: string,
    ok: boolean,
    message: string
  ): void {
    const level = ok ? "INFO" : "WARN";
    this.systemLogger.log({
      level,
      source: "runtime",
      event: `service.${action}${ok ? "" : ".not_ok"}`,
      message: `${action} ${serviceName}: ${message}`,
      meta: { projectRoot: path.resolve(projectRoot), serviceName },
    });
  }

  private async handleSystemLogRoute(
    method: string,
    pathname: string,
    reqUrl: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<boolean> {
    const logger = this.systemLogger;
    const limitParam = reqUrl.searchParams.get("limit");
    const limit = limitParam ? Number.parseInt(limitParam, 10) : undefined;

    if (method === "GET" && pathname === "/api/agent-activity") {
      const rawLimit = reqUrl.searchParams.get("limit");
      const parsed = rawLimit ? Number.parseInt(rawLimit, 10) : 50;
      const cap = Number.isFinite(parsed) ? parsed : 50;
      sendJson(res, 200, {
        activities: this.agentActivity.list(cap),
        hasRunning: this.agentActivity.hasRunning(),
        latest: this.agentActivity.latest() ?? null,
      });
      return true;
    }

    if (method === "POST" && pathname === "/api/agent-activity") {
      const body = await readJsonBody<AgentActivityInput>(req);
      if (!body.tool && !body.id) {
        sendJson(res, 400, { error: "tool or id is required" });
        return true;
      }
      const activity = this.recordAgentActivity(body);
      sendJson(res, 200, { ok: true, activity });
      return true;
    }

    if (method === "GET" && pathname === "/api/system-logs") {
      const result = logger.querySystem({
        source: reqUrl.searchParams.get("source") || undefined,
        level: reqUrl.searchParams.get("level") || undefined,
        keyword: reqUrl.searchParams.get("keyword") || undefined,
        limit: Number.isFinite(limit) ? limit : undefined,
      });
      const disk = await logger.systemFile.getDiskStats();
      sendJson(res, 200, { ...result, disk, daemonStartedAt: this.startedAt, sessionErrors: logger.sessionErrors });
      return true;
    }

    if (method === "GET" && pathname === "/api/system-logs/agent-calls") {
      const result = logger.queryAgentCalls({
        tool: reqUrl.searchParams.get("tool") || undefined,
        status: reqUrl.searchParams.get("status") || undefined,
        keyword: reqUrl.searchParams.get("keyword") || undefined,
        limit: Number.isFinite(limit) ? limit : undefined,
      });
      const disk = await logger.agentFile.getDiskStats();
      sendJson(res, 200, { ...result, disk });
      return true;
    }

    if (method === "GET" && pathname === "/api/system-logs/stream") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      this.systemLogStreams.add(res);
      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
      req.once("close", () => {
        this.systemLogStreams.delete(res);
      });
      return true;
    }

    if (method === "GET" && pathname === "/api/system-logs/download") {
      const kind = reqUrl.searchParams.get("kind") === "agent" ? "agent" : "system";
      const content = kind === "agent" ? await logger.agentFile.readAll() : await logger.systemFile.readAll();
      const buf = Buffer.from(content, "utf8");
      const filename = kind === "agent" ? "asm-mcp-agent-calls.jsonl" : "asm-mcp-system.jsonl";
      res.writeHead(200, {
        "content-type": "application/x-ndjson; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
        "content-length": buf.byteLength,
        "cache-control": "no-store",
      });
      res.end(buf);
      return true;
    }

    if (method === "POST" && pathname === "/api/system-logs/clear") {
      const body = await readJsonBody<{ kind?: string }>(req);
      const kind = body.kind ?? reqUrl.searchParams.get("kind") ?? "all";
      if (!["system", "agent", "all"].includes(kind)) {
        sendJson(res, 400, { error: "kind must be one of: system, agent, all" });
        return true;
      }
      if (kind === "system" || kind === "all") await logger.systemFile.clear();
      if (kind === "agent" || kind === "all") await logger.agentFile.clear();
      sendJson(res, 200, { ok: true, kind });
      return true;
    }

    if (method === "POST" && pathname === "/api/system-logs/report") {
      const body = await readJsonBody<SystemLogInput & { reports?: SystemLogInput[] }>(req);
      const items = Array.isArray(body.reports) ? body.reports.slice(0, 50) : [body];
      const saved = [];
      for (const item of items) {
        if (!item || typeof item !== "object" || (!item.message && !item.event)) continue;
        const source = ["ui", "tauri", "mcp"].includes(String(item.source)) ? item.source : "ui";
        saved.push(logger.log({ ...item, source }));
      }
      if (saved.length === 0) {
        sendJson(res, 400, { error: "message or event is required" });
        return true;
      }
      sendJson(res, 200, { ok: true, saved: saved.length, entries: saved });
      return true;
    }

    if (method === "POST" && pathname === "/api/system-logs/agent-call") {
      const body = await readJsonBody<AgentCallInput>(req);
      if (!body.tool) {
        sendJson(res, 400, { error: "tool is required" });
        return true;
      }
      const entry = logger.recordAgentCall(body);
      sendJson(res, 200, { ok: true, entry });
      return true;
    }

    sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    return true;
  }

  public async start(): Promise<DaemonStateFile> {
    if (this.server) {
      return {
        pid: process.pid,
        port: this.actualPort,
        host: this.host,
        startedAt: new Date(this.startedAt).toISOString(),
        version: DAEMON_VERSION,
      };
    }

    this.systemLogger.hydrate();
    if (this.captureProcessErrors && !this.removeProcessHooks) {
      this.removeProcessHooks = installProcessErrorHooks("daemon", (entry) => {
        this.systemLogger.log(entry);
      });
    }

    if (this.ownsDefaultPluginManager && !this.pluginsInitialized) {
      this.pluginsInitialized = true;
      await this.pluginManager.loadState();
      this.languageRegistry.unregister("java");
      this.languageRegistry.unregister("frontend");
      this.languageRegistry.unregister("python");
      this.languageRegistry.unregister("go");
      await this.pluginManager.register(javaBuiltinPlugin, { source: "builtin" });
      await this.pluginManager.register(frontendBuiltinPlugin, { source: "builtin" });
      await this.pluginManager.register(javaDevtoolsBuiltinPlugin, { source: "builtin" });
      await this.pluginManager.register(pythonBuiltinPlugin, { source: "builtin" });
      await this.pluginManager.register(goBuiltinPlugin, { source: "builtin" });
      await this.pluginManager.loadExternalPlugins();
      this.systemLogger.info(
        "daemon",
        "plugins.loaded",
        `Initialized ${this.pluginManager.list().length} plugin(s) (dir: ${this.pluginManager.pluginsDir})`
      );
    }
    await this.manager.loadPersistedProjects();
    this.systemLogger.info("daemon", "projects.loaded", `Loaded ${this.manager.getRegisteredProjects().length} registered project(s)`);

    const settings = toPublicSettings(await readSettingsFile(this.stateDir));
    this.taskQueue.configure({
      concurrency: settings.queueConcurrency,
      queueMaxSize: settings.queueMaxSize,
    });
    this.systemLogger.info(
      "daemon",
      "queue.ready",
      `Task queue ready (concurrency=${settings.queueConcurrency}, queueMaxSize=${settings.queueMaxSize})`,
      { concurrency: settings.queueConcurrency, queueMaxSize: settings.queueMaxSize, cpuCount: detectCpuCount() }
    );

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.requestedPort, this.host, () => {
        this.server!.removeListener("error", reject);
        resolve();
      });
    });

    this.systemLogger.info("daemon", "daemon.port_bound", `Daemon bound to ${this.host}:${this.requestedPort || "ephemeral"}`);

    const addr = this.server.address() as AddressInfo | null;
    if (addr && typeof addr.port === "number") {
      this.actualPort = addr.port;
    }

    this.heartbeatTimer = setInterval(() => {
      if (this.sseClients.size > 0) {
        this.broadcastEvent({
          type: "daemon_stats",
          timestamp: new Date().toISOString(),
          stats: this.getStats(),
        });
      }
    }, 3000);
    this.heartbeatTimer.unref();

    this.systemLogger.info(
      "daemon",
      "daemon.start",
      `Daemon v${DAEMON_VERSION} started on http://${this.host}:${this.actualPort} (PID ${process.pid})`,
      {
        pid: process.pid,
        port: this.actualPort,
        nodeVersion: process.version,
        nodePath: process.execPath,
        platform: process.platform,
        arch: process.arch,
        stateDir: this.stateDir,
      }
    );

    const state: DaemonStateFile = {
      pid: process.pid,
      port: this.actualPort,
      host: this.host,
      startedAt: new Date(this.startedAt).toISOString(),
      version: DAEMON_VERSION,
    };

    if (this.shouldWriteStateFile) {
      await fs.mkdir(this.stateDir, { recursive: true });
      await fs.writeFile(getStateFilePath(this.stateDir), JSON.stringify(state, null, 2), "utf8");
    }

    return state;
  }

  public async stop(): Promise<void> {
    this.shuttingDown = true;
    this.systemLogger.info("daemon", "daemon.stop", `Daemon stopping (PID ${process.pid})`);
    if (this.removeProcessHooks) {
      this.removeProcessHooks();
      this.removeProcessHooks = undefined;
    }
    for (const client of this.systemLogStreams) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.systemLogStreams.clear();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }

    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    for (const set of this.logStreams.values()) {
      for (const client of set) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
    }
    this.logStreams.clear();

    this.taskQueue.dispose();
    await this.manager.shutdownAll();
    this.logStore.flush();

    if (this.server) {
      const srv = this.server;
      this.server = undefined;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }

    if (this.shouldWriteStateFile) {
      const stateFile = getStateFilePath(this.stateDir);
      try {
        const raw = await fs.readFile(stateFile, "utf8");
        const parsed = JSON.parse(raw) as DaemonStateFile;
        if (parsed.pid === process.pid) {
          await fs.unlink(stateFile);
        }
      } catch {
        // ignore
      }
    }
  }
}
