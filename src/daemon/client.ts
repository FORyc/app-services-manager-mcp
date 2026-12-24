import { resolveDaemonNode } from "../runtime/daemonNode.js";
import type { BuildRequest } from "../runtime/projectBuilder.js";
import { getAppEnv } from "../runtime/appPaths.js";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type {
  DaemonStateFile,
  EnvInventory,
  HealthCheckResult,
  LaunchGroup,
  LaunchGroupMember,
  LaunchGroupRunResult,
  LogErrorsResult,
  LogQueryOptions,
  PortOccupant,
  ProjectSummary,
  ResolvedServiceRef,
  TargetSelector,
  LogQueryResult,
  SaveOverrideResult,
  ServiceParamOverride,
  ServiceRuntimeInfo,
  StartServiceOptions,
  StartServiceResult,
  StopServiceResult,
  ArthasDebugRequest,
  ArthasDebugResult,
  CompileServiceOptions,
  CompileServiceResult,
  HotReloadServiceOptions,
  HotReloadServiceResult,
  TaskQueuePublicSnapshot,
  QueueTask,
  MiddlewareStatusSnapshot,
} from "../types.js";
import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  getDefaultStateDir,
  getStateFilePath,
} from "./server.js";

export interface DaemonClientOptions {
  host?: string;
  port?: number;
  stateDir?: string;
  autoStart?: boolean;
}

/** V8 old-space cap (MB) for the long-lived Daemon Node process. */
export const DAEMON_MAX_OLD_SPACE_SIZE_MB = 128;

export function daemonNodeHeapArgs(): string[] {
  return [`--max-old-space-size=${DAEMON_MAX_OLD_SPACE_SIZE_MB}`];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class DaemonClient {
  private host: string;
  private port: number;
  private readonly stateDir: string;
  private readonly autoStart: boolean;

  constructor(options: DaemonClientOptions = {}) {
    this.host = options.host ?? DEFAULT_DAEMON_HOST;
    this.port =
      options.port ??
      (getAppEnv("DAEMON_PORT")
        ? Number.parseInt(getAppEnv("DAEMON_PORT") as string, 10)
        : DEFAULT_DAEMON_PORT);
    this.stateDir = options.stateDir ?? getDefaultStateDir();
    this.autoStart = options.autoStart ?? true;
  }

  public get stateDirectory(): string {
    return this.stateDir;
  }

  /**
   * Fire-and-forget style POST that never auto-starts the daemon and never throws.
   * Returns true when the daemon accepted the payload.
   */
  public async postIfReachable(endpoint: string, body: unknown, timeoutMs = 1500): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}${endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  public get baseUrl(): string {
    return `http://${this.host}:${this.port}`;
  }

  public async ping(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/ping`, {
        signal: AbortSignal.timeout(1000),
      });
      if (!res.ok) return false;
      const info = await res.json() as { protocolVersion?: number };
      if (info.protocolVersion !== undefined && info.protocolVersion !== 1) throw new RangeError("Daemon 协议不兼容，请使用匹配版本");
      return true;
    } catch (error) {
      if (error instanceof RangeError) throw error;
      return false;
    }
  }

  private async tryLoadStateFile(): Promise<DaemonStateFile | undefined> {
    try {
      const raw = await fs.readFile(getStateFilePath(this.stateDir), "utf8");
      const parsed = JSON.parse(raw) as DaemonStateFile;
      if (parsed && typeof parsed.port === "number" && parsed.host) {
        return parsed;
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  public async ensureDaemonRunning(): Promise<void> {
    if (this.connecting) return this.connecting;
    this.connecting = this.connectDaemon().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private connecting?: Promise<void>;

  private async connectDaemon(): Promise<void> {
    if (await this.ping()) return;

    // Check if daemon is running on a port recorded in state file
    const state = await this.tryLoadStateFile();
    if (state && (state.port !== this.port || state.host !== this.host)) {
      const prevHost = this.host;
      const prevPort = this.port;
      this.host = state.host;
      this.port = state.port;
      if (await this.ping()) return;
      this.host = prevHost;
      this.port = prevPort;
    }

    if (!this.autoStart) {
      throw new Error(`Spring MCP daemon is not reachable at ${this.baseUrl}`);
    }

    // Spawn detached daemon process
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const cliJs = path.resolve(currentDir, "..", "cli.js");
    const cliTs = path.resolve(currentDir, "..", "cli.ts");

    const command = resolveDaemonNode();
    let args: string[];

    try {
      await fs.access(cliJs);
      args = [...daemonNodeHeapArgs(), cliJs, "daemon", "--port", String(this.port)];
    } catch {
      // Running from tsx / source during development
      args = [...daemonNodeHeapArgs(), "--import", "tsx", cliTs, "daemon", "--port", String(this.port)];
    }

    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        APP_SERVICES_MCP_DAEMON_PORT: String(this.port),
        SPRING_MCP_DAEMON_PORT: String(this.port),
        APP_SERVICES_MCP_STATE_DIR: this.stateDir,
        SPRING_MCP_STATE_DIR: this.stateDir,
      },
    });
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", resolve);
    });
    child.unref();

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (await this.ping()) return;
      await sleep(150);
    }

    throw new Error(`Timed out waiting for Spring MCP daemon to start at ${this.baseUrl}`);
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    endpoint: string,
    body?: unknown
  ): Promise<T> {
    await this.ensureDaemonRunning();
    const res = await fetch(`${this.baseUrl}${endpoint}`, {
      method,
      headers: {
        "x-asm-client": "mcp",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json()) as T & { error?: string };
    if (!res.ok) {
      throw Object.assign(new Error(data.error || `Daemon HTTP ${res.status} on ${method} ${endpoint}`), data);
    }
    return data;
  }

  public async registerProject(projectRoot: string): Promise<string> {
    const res = await this.requestJson<{ projectRoot: string }>("POST", "/projects", {
      projectRoot,
    });
    return res.projectRoot;
  }

  public async getProjects(): Promise<string[]> {
    const res = await this.requestJson<{ projects: string[] }>("GET", "/projects");
    return res.projects;
  }

  public async getProjectSummaries(): Promise<ProjectSummary[]> {
    const res = await this.requestJson<{ projects: ProjectSummary[] }>("GET", "/api/projects");
    return res.projects;
  }

  public async resolveService(input: TargetSelector): Promise<ResolvedServiceRef> {
    return this.requestJson<ResolvedServiceRef>("POST", "/api/resolve", input);
  }

  public async listServices(projectRoot?: string): Promise<ServiceRuntimeInfo[]> {
    const qs = projectRoot ? `?projectRoot=${encodeURIComponent(projectRoot)}` : "";
    const res = await this.requestJson<{ services: ServiceRuntimeInfo[] }>(
      "GET",
      `/services${qs}`
    );
    return res.services;
  }

  public async startService(options: StartServiceOptions): Promise<StartServiceResult> {
    return this.requestJson<StartServiceResult>("POST", "/services/start", options);
  }

  public async stopService(projectRoot: string, serviceName: string, idempotencyKey?: string): Promise<StopServiceResult> {
    return this.requestJson<StopServiceResult>("POST", "/services/stop", {
      idempotencyKey,
      projectRoot,
      serviceName,
    });
  }

  public async restartService(options: StartServiceOptions): Promise<StartServiceResult> {
    return this.requestJson<StartServiceResult>("POST", "/services/restart", options);
  }

  public async readAuditLogs(agent: boolean, limit: number) {
    return this.requestJson("GET", "/api/system-logs" + (agent ? "/agent-calls" : "") + "?limit=" + limit);
  }

  public async getOperationLogs(projectRoot: string, serviceName: string, opId: string | undefined, cursor = 0, limit = 80) {
    const params = new URLSearchParams({ projectRoot, serviceName, ...(opId ? { opId } : {}), cursor: String(cursor), limit: String(limit) });
    return this.requestJson("GET", `/services/logs?${params}`);
  }

  public async getLogs(
    options: LogQueryOptions & { errorsOnly?: boolean }
  ): Promise<LogQueryResult> {
    const params = new URLSearchParams({
      projectRoot: options.projectRoot,
      serviceName: options.serviceName,
    });
    if (options.lines !== undefined) params.set("lines", String(options.lines));
    if (options.level) params.set("level", options.level);
    if (options.keyword) params.set("keyword", options.keyword);
    if (options.startupOnly) params.set("startupOnly", "true");
    if (options.errorsOnly) params.set("errorsOnly", "true");

    return this.requestJson<LogQueryResult>("GET", `/services/logs?${params.toString()}`);
  }

  public async getLogErrors(
    projectRoot: string,
    serviceName: string
  ): Promise<LogErrorsResult> {
    const params = new URLSearchParams({ projectRoot, serviceName });
    return this.requestJson<LogErrorsResult>("GET", `/api/logs/errors?${params.toString()}`);
  }

  public async checkHealth(projectRoot: string, serviceName: string): Promise<HealthCheckResult> {
    const params = new URLSearchParams({ projectRoot, serviceName });
    return this.requestJson<HealthCheckResult>("GET", `/services/health?${params.toString()}`);
  }

  public async getEnvironment(refresh = false): Promise<EnvInventory> {
    const qs = refresh ? "?refresh=1" : "";
    return this.requestJson<EnvInventory>("GET", `/api/env${qs}`);
  }

  public async debugJavaService(
    serviceIdOrName: string,
    req: ArthasDebugRequest
  ): Promise<ArthasDebugResult> {
    const id = encodeURIComponent(serviceIdOrName);
    return this.requestJson<ArthasDebugResult>("POST", `/api/services/${id}/debug/exec`, req);
  }

  public async compileService(
    serviceIdOrName: string,
    options: CompileServiceOptions
  ): Promise<CompileServiceResult> {
    const id = encodeURIComponent(serviceIdOrName);
    return this.requestJson<CompileServiceResult>("POST", `/api/services/${id}/compile`, options);
  }

  public async hotReloadService(
    serviceIdOrName: string,
    options: HotReloadServiceOptions
  ): Promise<HotReloadServiceResult> {
    const id = encodeURIComponent(serviceIdOrName);
    return this.requestJson<HotReloadServiceResult>("POST", `/api/services/${id}/hot-reload`, options);
  }

  public async checkMiddlewareStatus(options?: {
    projectRoot?: string;
    refresh?: boolean;
  }): Promise<MiddlewareStatusSnapshot> {
    const params = new URLSearchParams();
    if (options?.projectRoot) params.set("projectRoot", options.projectRoot);
    if (options?.refresh) params.set("refresh", "1");
    const qs = params.toString();
    return this.requestJson<MiddlewareStatusSnapshot>("GET", `/api/middleware${qs ? `?${qs}` : ""}`);
  }

  public async listLaunchGroups(): Promise<LaunchGroup[]> {
    const res = await this.requestJson<{ groups: LaunchGroup[] }>("GET", "/api/launch-groups");
    return res.groups ?? [];
  }

  public async startLaunchGroup(groupId: string): Promise<LaunchGroupRunResult> {
    return this.requestJson<LaunchGroupRunResult>(
      "POST",
      `/api/launch-groups/${encodeURIComponent(groupId)}/start`
    );
  }

  public async stopLaunchGroup(groupId: string): Promise<LaunchGroupRunResult> {
    return this.requestJson<LaunchGroupRunResult>(
      "POST",
      `/api/launch-groups/${encodeURIComponent(groupId)}/stop`
    );
  }

  public async saveLaunchGroup(input: {
    id?: string;
    name: string;
    projectRoot: string;
    members: LaunchGroupMember[];
  }): Promise<LaunchGroup> {
    if (input.id) {
      const res = await this.requestJson<{ group: LaunchGroup }>(
        "PUT",
        `/api/launch-groups/${encodeURIComponent(input.id)}`,
        input
      );
      return res.group;
    }
    const res = await this.requestJson<{ group: LaunchGroup }>("POST", "/api/launch-groups", input);
    return res.group;
  }

  public async getServiceOverride(
    projectRoot: string,
    serviceName: string
  ): Promise<{ override: ServiceParamOverride; hasOverride: boolean; pendingRestart: boolean }> {
    const params = new URLSearchParams({ projectRoot, serviceName });
    return this.requestJson("GET", `/api/overrides?${params.toString()}`);
  }

  public async saveServiceOverride(
    projectRoot: string,
    serviceName: string,
    override: ServiceParamOverride
  ): Promise<SaveOverrideResult> {
    return this.requestJson<SaveOverrideResult>("PUT", "/api/overrides", {
      projectRoot,
      serviceName,
      override,
    });
  }

  public async diagnosePortOccupant(options: {
    port?: number;
    projectRoot?: string;
    serviceName?: string;
  }): Promise<PortOccupant | null> {
    const params = new URLSearchParams();
    if (options.port != null) params.set("port", String(options.port));
    if (options.projectRoot) params.set("projectRoot", options.projectRoot);
    if (options.serviceName) params.set("serviceName", options.serviceName);
    const res = await this.requestJson<{ occupant: PortOccupant | null }>(
      "GET",
      `/api/ports/diagnose?${params.toString()}`
    );
    return res.occupant ?? null;
  }

  public async runBuild(scope: "services" | "projects", operation: "install" | "build", body: BuildRequest) {
    return this.requestJson<{ projectRoot: string; serviceName: string; message: string }>("POST", `/api/${scope}/${operation}`, body);
  }

  public async getTaskQueue(): Promise<TaskQueuePublicSnapshot> {
    return this.requestJson<TaskQueuePublicSnapshot>("GET", "/api/queue");
  }

  public async cancelQueuedTask(taskId: string): Promise<{ task: QueueTask; queue: TaskQueuePublicSnapshot }> {
    const id = encodeURIComponent(taskId);
    return this.requestJson<{ task: QueueTask; queue: TaskQueuePublicSnapshot }>(
      "POST",
      `/api/queue/${id}/cancel`
    );
  }

  public async cancelAllQueuedTasks(): Promise<{ cancelled: number; queue: TaskQueuePublicSnapshot }> {
    return this.requestJson<{ cancelled: number; queue: TaskQueuePublicSnapshot }>(
      "POST",
      "/api/queue/cancel-all"
    );
  }

  public async listPluginMcpTools(): Promise<
    Array<{ name: string; description: string; inputSchema?: Record<string, unknown> }>
  > {
    const res = await this.requestJson<{
      tools?: Array<{ name: string; description: string; inputSchema?: Record<string, unknown> }>;
    }>("GET", "/api/plugins/tools");
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  public async callPluginMcpTool(
    toolName: string,
    args: Record<string, unknown> = {}
  ): Promise<unknown> {
    const id = encodeURIComponent(toolName);
    const res = await this.requestJson<{ ok: boolean; result?: unknown; error?: string }>(
      "POST",
      `/api/plugins/tools/${id}/call`,
      { arguments: args }
    );
    if (!res.ok) {
      throw new Error(res.error || `Plugin MCP tool ${toolName} failed`);
    }
    return res.result;
  }

  public async shutdownDaemon(): Promise<void> {
    if (!(await this.ping())) return;
    await fetch(`${this.baseUrl}/shutdown`, { method: "POST" }).catch(() => undefined);
  }
}
