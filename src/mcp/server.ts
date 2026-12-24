import { getAppEnv } from "../runtime/appPaths.js";
import path from "node:path";
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { PluginManager } from "../plugins/pluginManager.js";
import type { PluginMcpTool } from "../plugins/types.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DaemonClient } from "../daemon/client.js";
import type { LogLevel, ServiceRuntimeInfo, TargetSelector } from "../types.js";
import {
  appendAgentCallToDisk,
  appendSystemLogToDisk,
  installProcessErrorHooks,
  sanitizeForLog,
  type AgentCallInput,
  type SystemLogInput,
} from "../runtime/systemLogger.js";

export interface SpringMcpServerOptions {
  client: DaemonClient;
  defaultProjects?: string[];
  pluginManager?: PluginManager;
}

function formatJsonResult(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function mirrorUrlForResponse(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return value;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "[REDACTED]";
    const sensitiveKeys = [...url.searchParams.keys()].filter(key =>
      /token|secret|password|passwd|credential|signature|api[-_]?key|access[-_]?key|authorization/i.test(key) ||
      /(?:^|[-_.])(?:auth(?:entication|key)?|key|sig|pwd|pass|user(?:name)?|session(?:[-_]?id)?|cookie|code|jwt|bearer)(?:$|[-_.])/i.test(key)
    );
    if (!url.username && !url.password && !sensitiveKeys.length) return value;
    url.username = "";
    url.password = "";
    for (const key of sensitiveKeys) url.searchParams.delete(key);
    return url.href;
  } catch {
    return "[REDACTED]";
  }
}

function formatErrorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: err instanceof Error && "opId" in err ? JSON.stringify({ ...err, error: message }) : err instanceof Error && "candidates" in err ? JSON.stringify({ code: "AMBIGUOUS_TARGET", candidates: err.candidates, error: message }) : `Error: ${message}`,
      },
    ],
  };
}

type ToolResultLike = {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
};

function summarizeToolResult(result: ToolResultLike | undefined): { ok: boolean; summary: string; error?: string } {
  const text = (result?.content ?? [])
    .filter((c) => c && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text as string)
    .join("\n");
  if (result?.isError) {
    return { ok: false, summary: "error", error: text.replace(/^Error:\s*/, "").slice(0, 2000) };
  }
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof data.opId === "string" && data.resolvedTarget) {
      parts.push("opId=" + data.opId, "targetId=" + (data.resolvedTarget as { targetId: string }).targetId);
    }
    if (typeof data.count === "number") parts.push(`services=${data.count}`);
    if (typeof data.projectCount === "number") parts.push(`projects=${data.projectCount}`);
    const svc = data.service as Record<string, unknown> | undefined;
    const sid = (data.serviceId as string) ?? (svc?.serviceId as string) ?? (data.serviceName as string);
    if (sid) parts.push(`service=${sid}`);
    const status = (svc?.status as string) ?? (data.status as string);
    if (status) parts.push(`status=${status}`);
    if (typeof data.ready === "boolean") parts.push(`ready=${data.ready}`);
    if (typeof data.stopped === "boolean") parts.push(`stopped=${data.stopped}`);
    if (typeof data.returnedCount === "number") parts.push(`lines=${data.returnedCount}`);
    const es = data.errorSummary as { uniqueErrors?: number } | undefined;
    if (es && typeof es.uniqueErrors === "number") parts.push(`uniqueErrors=${es.uniqueErrors}`);
    if (typeof data.message === "string") parts.push(data.message.slice(0, 200));
    const summary = parts.length ? parts.join(", ") : text.slice(0, 200);
    if (data.status === "failed") {
      const errText =
        (typeof data.message === "string" && data.message) ||
        (typeof data.error === "string" && data.error) ||
        "status=failed";
      return { ok: false, summary, error: errText.slice(0, 2000) };
    }
    if (data.ready === false) {
      const errText =
        (typeof data.message === "string" && data.message) ||
        (typeof data.error === "string" && data.error) ||
        "ready=false";
      if (data.monitoring || data.cancelled || /without waiting/i.test(errText)) {
        return { ok: true, summary };
      }
      return { ok: false, summary, error: errText.slice(0, 2000) };
    }
    return { ok: true, summary };
  } catch {
    return { ok: true, summary: text.slice(0, 200) };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function activityTimeoutMs(rawArgs: unknown, toolName: string): number {
  const args = rawArgs && typeof rawArgs === "object" ? (rawArgs as { timeoutMs?: number }) : {};
  if (typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)) {
    return Math.max(1000, Math.min(600_000, Math.floor(args.timeoutMs) + 5_000));
  }
  if (toolName === "start_service" || toolName === "restart_service" || toolName === "start_launch_group") {
    return 95_000;
  }
  return 120_000;
}

/** Report an MCP-internal error to the Daemon, falling back to a direct disk write. */
export async function reportMcpSystemLog(client: DaemonClient, input: SystemLogInput): Promise<void> {
  const payload = { ...input, source: "mcp" };
  const delivered = await client.postIfReachable("/api/system-logs/report", payload);
  if (!delivered) appendSystemLogToDisk(client.stateDirectory, payload);
}

async function reportAgentCall(client: DaemonClient, entry: AgentCallInput): Promise<void> {
  const delivered = await client.postIfReachable("/api/system-logs/agent-call", entry);
  if (!delivered) appendAgentCallToDisk(client.stateDirectory, entry);
}

async function reportAgentActivity(
  client: DaemonClient,
  entry: {
    id: string;
    timestamp: string;
    tool: string;
    client: string;
    args: unknown;
    status: "running" | "ok" | "error";
    durationMs?: number;
    resultSummary?: string;
    error?: string;
  }
): Promise<void> {
  await client.postIfReachable("/api/agent-activity", entry);
}

export function createSpringMcpServer(options: SpringMcpServerOptions): McpServer {
  const { client } = options;
  const defaultProjects = (options.defaultProjects ?? []).map((p) => path.resolve(p));

  const registered = new Set<string>();
  async function ensureDefaultProjectsRegistered(): Promise<void> {
    for (const proj of defaultProjects) {
      if (registered.has(proj)) continue;
      await client.registerProject(proj);
      registered.add(proj);
    }
  }

  async function resolveTarget(args: TargetSelector): Promise<{ projectRoot: string; serviceName: string }> {
    await ensureDefaultProjectsRegistered();
    const ref = await client.resolveService({
      targetId: args.targetId, projectId: args.projectId, project: args.project, projectRoot: args.projectRoot,
      serviceId: args.serviceId, serviceName: args.serviceName, service: args.service, name: args.name,
    });
    return { projectRoot: ref.projectRoot, serviceName: ref.serviceName };
  }

  const server = new McpServer({
    name: "app-services-manager-mcp",
    version: "0.12.0",
  });

  // Agent call audit: wrap every registered tool handler to record who called what, with which
  // (sanitized) arguments, how long it took, and whether it succeeded.
  const pendingAudits = new Set<Promise<void>>();
  const resolveClientName = (): string => {
    const clientEnv = getAppEnv("CLIENT")?.trim();
    const info = server.server.getClientVersion();
    const name = clientEnv || info?.name || "未知客户端";
    const known = /claude/i.test(name) ? "Claude Code" : /codex/i.test(name) ? "Codex" : /^(pi|pi-coding-agent)(?:$|[ /])/i.test(name) ? "Pi" : name;
    return info?.version && !clientEnv ? known + "/" + info.version : known;
  };
  const originalTool = server.tool.bind(server) as (...a: unknown[]) => unknown;
  (server as unknown as { tool: (...a: unknown[]) => unknown }).tool = (...toolArgs: unknown[]) => {
    const toolName = String(toolArgs[0]);
    const idx = toolArgs.length - 1;
    const handler = toolArgs[idx];
    if (typeof handler === "function") {
      toolArgs[idx] = async (...callArgs: unknown[]) => {
        const started = Date.now();
        const timestamp = new Date(started).toISOString();
        const rawArgs = callArgs.length > 0 && callArgs[0] && typeof callArgs[0] === "object" ? callArgs[0] : {};
        const activityId =
          "act-" + started.toString(36) + "-" + Math.random().toString(36).slice(2, 8);
        const sanitizedArgs = sanitizeForLog(rawArgs);
        await reportAgentActivity(client, {
          id: activityId,
          timestamp,
          tool: toolName,
          client: resolveClientName(),
          args: sanitizedArgs,
          status: "running",
        }).catch(() => undefined);
        let receipt: Pick<AgentCallInput, "opId" | "targetId"> = {};
        const finish = (ok: boolean, summary: string, error?: string, stack?: string) => {
          const entry: AgentCallInput = {
            ...receipt,
            timestamp,
            tool: toolName,
            client: resolveClientName(),
            args: sanitizedArgs,
            durationMs: Date.now() - started,
            ok,
            resultSummary: summary,
            error,
            stack,
          };
          const p = reportAgentCall(client, entry).catch(() => undefined);
          pendingAudits.add(p);
          void p.finally(() => pendingAudits.delete(p));
          const pAct = reportAgentActivity(client, {
            id: activityId,
            timestamp,
            tool: toolName,
            client: resolveClientName(),
            args: sanitizedArgs,
            status: ok ? "ok" : "error",
            durationMs: Date.now() - started,
            resultSummary: summary,
            error,
          }).catch(() => undefined);
          pendingAudits.add(pAct);
          void pAct.finally(() => pendingAudits.delete(pAct));
          return { p, pAct };
        };
        let finished = false;
        let lastAudit: { p: Promise<void>; pAct: Promise<void> } | undefined;
        const guardedFinish = async (ok: boolean, summary: string, error?: string, stack?: string) => {
          if (finished) return lastAudit;
          finished = true;
          lastAudit = finish(ok, summary, error, stack);
          return lastAudit;
        };
        const waitForAudit = async () => {
          if (!lastAudit) return;
          await Promise.race([Promise.allSettled([lastAudit.pAct, lastAudit.p]), sleep(1500)]);
        };
        const timeoutMs = activityTimeoutMs(rawArgs, toolName);
        const timer = setTimeout(() => {
          void guardedFinish(false, "timeout", `MCP tool ${toolName} timed out after ${timeoutMs}ms while still running`);
        }, timeoutMs);
        try {
          const result = (await (handler as (...a: unknown[]) => Promise<ToolResultLike>)(...callArgs)) as ToolResultLike;
          const payload = result.content?.[0]?.text;
          if (typeof payload === "string" && payload.includes('"opId"')) {
            try {
              const data = JSON.parse(payload);
              if (typeof data.opId === "string" && typeof data.resolvedTarget?.targetId === "string") {
                receipt = { opId: data.opId, targetId: data.resolvedTarget.targetId };
              }
            } catch { /* 普通文本结果不含操作回执 */ }
          }
          const s = summarizeToolResult(result);
          await guardedFinish(s.ok, s.summary, s.error);
          await waitForAudit();
          return result;
        } catch (err) {
          const e = err instanceof Error ? err : new Error(String(err));
          await guardedFinish(false, "exception", e.message, e.stack);
          await waitForAudit();
          void reportMcpSystemLog(client, {
            level: "ERROR",
            event: "mcp.tool_exception",
            message: `Tool ${toolName} threw: ${e.message}`,
            stack: e.stack,
            meta: { tool: toolName },
          });
          return formatErrorResult(err);
        } finally {
          clearTimeout(timer);
        }
      };
    }
    return originalTool(...toolArgs);
  };

  const projectFields = { idempotencyKey: z.string().min(1).optional(), requestId: z.string().optional(), projectId: z.string().optional(), project: z.string().optional(), projectRoot: z.string().optional(), projectName: z.string().optional() };
  const serviceFields = { targetId: z.string().optional(), service: z.string().optional(), name: z.string().optional(), serviceId: z.string().optional(), serviceName: z.string().optional() };
  const buildFields = { mode: z.enum(["full", "incremental"]).optional(), clean: z.boolean().optional(), skipTests: z.boolean().optional() };
  function boundBuild<T extends TargetSelector>(args: T) {
    if (defaultProjects.length !== 1) return args;
    const root = defaultProjects[0];
    if (args.projectRoot && path.resolve(args.projectRoot) !== root) throw new Error("请求目录与 MCP 绑定工作树不一致");
    return { ...args, projectRoot: root };
  }

  server.tool("get_system_logs", "查询系统日志", { limit: z.number().int().min(1).max(200).default(50) },
    async ({ limit }) => formatJsonResult(await client.readAuditLogs(false, limit)));
  server.tool("get_agent_calls", "查询已脱敏的 Agent 请求记录", { limit: z.number().int().min(1).max(200).default(50) },
    async ({ limit }) => formatJsonResult(await client.readAuditLogs(true, limit)));
  server.tool("install_dependencies", "安装项目或服务依赖", { ...projectFields, ...serviceFields }, async args => {
    await ensureDefaultProjectsRegistered();
    return formatJsonResult(await client.runBuild(args.targetId || args.service || args.name || args.serviceId || args.serviceName ? "services" : "projects", "install", boundBuild(args)));
  });
  server.tool("build_project", "全量或增量编译项目", { ...projectFields, targetId: z.string().optional(), ...buildFields }, async args => {
    await ensureDefaultProjectsRegistered();
    return formatJsonResult(await client.runBuild("projects", "build", boundBuild(args)));
  });
  server.tool("build_service", "全量或增量编译服务", { ...projectFields, ...serviceFields, ...buildFields }, async args => {
    await ensureDefaultProjectsRegistered();
    return formatJsonResult(await client.runBuild("services", "build", boundBuild(args)));
  });

  // 1. list_services
  server.tool(
    "list_services",
    "List local application services (Java/Spring Boot, frontend, Python, Go) grouped by project. Every service carries projectName, projectRoot and a unique serviceId '<projectName>/<serviceName>' so identically named services in different projects are never confused. Optionally filter by project (projectName, alias, or project root path).",
    {
      projectId: z.string().optional(),
      project: z
        .string()
        .optional()
        .describe("Optional project filter: unique projectName, alias, or project root path. Omit to list all registered projects."),
      projectRoot: z
        .string()
        .optional()
        .describe("Backward-compatible alias of 'project' (project root path)."),
    },
    async ({ projectId, project, projectRoot }) => {
      try {
        await ensureDefaultProjectsRegistered();
        const filter = projectId ?? project ?? projectRoot;
        const [summaries, services] = await Promise.all([
          client.getProjectSummaries(),
          client.listServices(filter),
        ]);
        const byRoot = new Map<string, ServiceRuntimeInfo[]>();
        for (const svc of services) {
          const list = byRoot.get(svc.projectRoot) ?? [];
          list.push(svc);
          byRoot.set(svc.projectRoot, list);
        }
        const projects = summaries
          .filter((p) => byRoot.has(p.path) || (!filter && true))
          .filter((p) => !filter || byRoot.has(p.path))
          .map((p) => ({
            projectName: p.projectName,
            projectRoot: p.path,
            alias: p.alias,
            unreadyCount: p.unreadyCount,
            missingDepsCount: p.missingDepsCount,
            unbuiltCount: p.unbuiltCount,
            totalServices: p.totalServices,
            running: p.running,
            starting: p.starting,
            failed: p.failed,
            externalRunning: p.externalRunning,
            services: byRoot.get(p.path) ?? [],
          }));
        return formatJsonResult({
          count: services.length,
          projectCount: projects.length,
          projects,
          services,
        });
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );

  // 2. start_service
  server.tool(
    "start_service",
    "Start a local application service (Spring Boot, frontend dev server, etc.) managed by the persistent daemon. Waits in the Daemon task queue (desktop-configured concurrency / queue size; see list_task_queue). Waits for startup readiness by default, detects port conflicts with external processes, and optionally enables JDWP debug or upstream Maven build.",
    {
      idempotencyKey: z.string().min(1).optional(),
      targetId: z.string().optional(), projectId: z.string().optional(), serviceId: z.string().optional(),
      service: z.string().optional(), name: z.string().optional(),
      serviceName: z
        .string().default("")
        .describe("Service name, either bare ('user-service') or full serviceId ('mall-cloud/user-service'). Bare names that exist in several projects are rejected as ambiguous."),
      project: z
        .string()
        .optional()
        .describe("Project selector: unique projectName, alias, or project root path."),
      projectRoot: z
        .string()
        .optional()
        .describe("Project root path (optional if a single default project is configured)."),
      profile: z
        .string()
        .optional()
        .describe("Spring active profile (e.g. dev, local), or frontend npm script name."),
      script: z
        .string()
        .optional()
        .describe("Frontend package.json script to run (e.g. dev, start, preview)."),
      debug: z
        .boolean()
        .optional()
        .describe("Enable JDWP remote debugging on an auto-allocated port."),
      debugPort: z
        .number()
        .int()
        .min(1)
        .max(65535)
        .optional()
        .describe("Explicit JDWP debug port (implies debug=true)."),
      buildUpstream: z
        .boolean()
        .optional()
        .describe("For multi-module Maven projects, run incremental upstream compile (-am test-compile) before starting."),
      jvmArgs: z
        .array(z.string())
        .optional()
        .describe("Additional JVM arguments (e.g. ['-Xmx512m'])."),
      timeoutMs: z
        .number()
        .int()
        .min(1000)
        .max(600000)
        .optional()
        .describe("Startup readiness timeout in milliseconds (default 90000)."),
      waitForReady: z
        .boolean()
        .optional()
        .describe("Whether to wait until startup log or Actuator health is ready (default true)."),
      killOccupant: z
        .boolean()
        .optional()
        .describe(
          "If the listen port is occupied by an unmanaged process, explicitly request to terminate it. Default false — never auto-kills external processes. Still blocked by the process whitelist (Daemon, desktop shell, PID 0/1/4, systemd/init/launchd/csrss/lsass, other users)."
        ),
      confirmPid: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Occupant PID that the caller confirmed. Required with killOccupant; must match the live occupant."),
    },
    async (args) => {
      try {
        const { projectRoot, serviceName } = await resolveTarget(args);
        const result = await client.startService({
          idempotencyKey: args.idempotencyKey,
          projectRoot,
          serviceName,
          profile: args.profile,
          script: args.script,
          debug: args.debug,
          debugPort: args.debugPort,
          buildUpstream: args.buildUpstream,
          jvmArgs: args.jvmArgs,
          timeoutMs: args.timeoutMs,
          waitForReady: args.waitForReady,
          killOccupant: args.killOccupant,
          confirmPid: args.confirmPid,
        });
        return formatJsonResult(result);
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );

  // 3. stop_service
  server.tool(
    "stop_service",
    "Safely stop a managed local application service by terminating its process tree. Refuses to kill external processes not started by app-services-manager-mcp.",
    {
      idempotencyKey: z.string().min(1).optional(),
      targetId: z.string().optional(), projectId: z.string().optional(), serviceId: z.string().optional(),
      service: z.string().optional(), name: z.string().optional(),
      serviceName: z
        .string().default("")
        .describe("Service name, either bare ('user-service') or full serviceId ('mall-cloud/user-service'). Bare names that exist in several projects are rejected as ambiguous."),
      project: z
        .string()
        .optional()
        .describe("Project selector: unique projectName, alias, or project root path."),
      projectRoot: z
        .string()
        .optional()
        .describe("Project root path (optional if a single default project is configured)."),
    },
    async (args) => {
      try {
        const { projectRoot, serviceName } = await resolveTarget(args);
        const result = await client.stopService(projectRoot, serviceName, args.idempotencyKey);
        return formatJsonResult(result);
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );

  // 4. restart_service
  server.tool(
    "restart_service",
    "Restart a managed local application service cleanly (stops managed process tree if running, then starts again with options).",
    {
      idempotencyKey: z.string().min(1).optional(),
      targetId: z.string().optional(), projectId: z.string().optional(), serviceId: z.string().optional(),
      service: z.string().optional(), name: z.string().optional(),
      serviceName: z
        .string().default("")
        .describe("Service name, either bare ('user-service') or full serviceId ('mall-cloud/user-service'). Bare names that exist in several projects are rejected as ambiguous."),
      project: z
        .string()
        .optional()
        .describe("Project selector: unique projectName, alias, or project root path."),
      projectRoot: z
        .string()
        .optional()
        .describe("Project root path (optional if a single default project is configured)."),
      profile: z.string().optional().describe("Spring active profile or frontend script."),
      script: z.string().optional().describe("Frontend package.json script to run."),
      debug: z.boolean().optional().describe("Enable JDWP remote debugging."),
      debugPort: z.number().int().min(1).max(65535).optional().describe("Explicit JDWP debug port."),
      buildUpstream: z
        .boolean()
        .optional()
        .describe("Run incremental upstream Maven compile before starting."),
      jvmArgs: z.array(z.string()).optional().describe("Additional JVM arguments."),
      timeoutMs: z.number().int().min(1000).max(600000).optional().describe("Readiness timeout in ms."),
    },
    async (args) => {
      try {
        const { projectRoot, serviceName } = await resolveTarget(args);
        const result = await client.restartService({
          idempotencyKey: args.idempotencyKey,
          projectRoot,
          serviceName,
          profile: args.profile,
          script: args.script,
          debug: args.debug,
          debugPort: args.debugPort,
          buildUpstream: args.buildUpstream,
          jvmArgs: args.jvmArgs,
          timeoutMs: args.timeoutMs,
        });
        return formatJsonResult(result);
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );

  for (const toolName of ["get_logs", "get_service_logs"]) server.tool(
    toolName,
    "Fetch filtered, token-compact logs from a service's ring buffer (supports tail lines, log level, keyword/regex, and startup-only phase).",
    {
      targetId: z.string().optional(), projectId: z.string().optional(), serviceId: z.string().optional(),
      service: z.string().optional(), name: z.string().optional(),
      serviceName: z
        .string().default("")
        .describe("Service name, either bare ('user-service') or full serviceId ('mall-cloud/user-service'). Bare names that exist in several projects are rejected as ambiguous."),
      project: z
        .string()
        .optional()
        .describe("Project selector: unique projectName, alias, or project root path."),
      projectRoot: z
        .string()
        .optional()
        .describe("Project root path (optional if a single default project is configured)."),
      opId: z.string().optional(),
      cursor: z.number().int().nonnegative().optional(),
      limit: z.number().int().positive().optional(),
      lines: z
        .number()
        .int()
        .min(1)
        .max(2000)
        .optional()
        .describe("Max number of recent matching lines to return (default 100)."),
      level: z
        .enum(["ERROR", "WARN", "INFO", "DEBUG", "TRACE", "UNKNOWN"])
        .optional()
        .describe("Filter by inferred log level."),
      keyword: z
        .string()
        .optional()
        .describe("Filter by substring or case-insensitive regex."),
      startupOnly: z
        .boolean()
        .optional()
        .describe("Only return logs captured during the startup phase."),
      errorsOnly: z
        .boolean()
        .optional()
        .describe("Only return ERROR / stderr log lines and aggregated Java/Spring exception summaries."),
    },
    async (args) => {
      try {
        const { projectRoot, serviceName } = await resolveTarget(args);
        if (args.opId || args.cursor !== undefined || args.limit !== undefined) return formatJsonResult(await client.getOperationLogs(projectRoot, serviceName, args.opId, args.cursor, args.limit));
        const [result, errorReport] = await Promise.all([
          client.getLogs({
            projectRoot,
            serviceName,
            lines: args.lines,
            level: args.level as LogLevel | undefined,
            keyword: args.keyword,
            startupOnly: args.startupOnly,
            errorsOnly: args.errorsOnly,
          }),
          client.getLogErrors(projectRoot, serviceName).catch(() => null),
        ]);
        const formattedLines = result.entries.map(
          (e) => `[${e.timestamp}] [${e.level}] [${e.phase}] ${e.message}`
        );
        return formatJsonResult({
          serviceId: result.serviceId,
          projectName: result.projectName,
          projectRoot: result.projectRoot,
          serviceName: result.serviceName,
          totalBuffered: result.totalBuffered,
          matchedCount: result.matchedCount,
          returnedCount: formattedLines.length,
          errorSummary: errorReport
            ? {
                totalErrors: errorReport.totalErrors,
                uniqueErrors: errorReport.uniqueErrors,
                topErrors: errorReport.groups.slice(0, 5).map((g) => ({
                  exceptionType: g.exceptionType,
                  message: g.message,
                  rootCause: g.rootCause,
                  count: g.count,
                  lastSeen: g.lastSeen,
                })),
              }
            : undefined,
          logs: formattedLines,
        });
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );

  // 6. check_health
  server.tool(
    "check_health",
    "Check process liveness, TCP port reachability, and Spring Boot Actuator /health endpoint (or HTTP root for frontend services).",
    {
      targetId: z.string().optional(), projectId: z.string().optional(), serviceId: z.string().optional(),
      service: z.string().optional(), name: z.string().optional(),
      serviceName: z
        .string().default("")
        .describe("Service name, either bare ('user-service') or full serviceId ('mall-cloud/user-service'). Bare names that exist in several projects are rejected as ambiguous."),
      project: z
        .string()
        .optional()
        .describe("Project selector: unique projectName, alias, or project root path."),
      projectRoot: z
        .string()
        .optional()
        .describe("Project root path (optional if a single default project is configured)."),
    },
    async (args) => {
      try {
        const { projectRoot, serviceName } = await resolveTarget(args);
        const result = await client.checkHealth(projectRoot, serviceName);
        return formatJsonResult(result);
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );

  // 7. check_environment
  server.tool(
    "check_environment",
    "Inspect local development runtimes (JDKs, Maven, Gradle, Node.js, npm/pnpm/yarn/bun), mirror configuration, and per-project missing dependencies or version mismatches with actionable install hints.",
    {
      refresh: z
        .boolean()
        .optional()
        .describe("Force re-scanning local JDK/Maven/Gradle/Node runtimes instead of using cached inventory."),
      project: z
        .string()
        .optional()
        .describe("Optional project filter (projectName or project root path)."),
    },
    async ({ refresh, project }) => {
      try {
        await ensureDefaultProjectsRegistered();
        const inv = await client.getEnvironment(Boolean(refresh));
        const projects = project
          ? inv.projects.filter(
              (p) =>
                p.projectName === project ||
                path.resolve(p.projectRoot) === path.resolve(project)
            )
          : inv.projects;
        const missingCount = projects.reduce(
          (acc, p) => acc + p.issues.filter((i) => i.severity === "missing").length,
          0
        );
        return formatJsonResult({
          platform: inv.platform,
          arch: inv.arch,
          detectedAt: inv.detectedAt,
          summary: {
            jdkCount: inv.jdks.length,
            mavenCount: inv.mavens.length,
            gradleCount: inv.gradles.length,
            nodeCount: inv.nodes.length,
            missingIssueCount: missingCount,
          },
          jdks: inv.jdks.map((j) => ({ major: j.major, version: j.version, vendor: j.vendor, javaHome: j.javaHome, source: j.source })),
          mavens: inv.mavens,
          gradles: inv.gradles,
          nodes: inv.nodes.map((n) => ({ major: n.major, version: n.version, nodeHome: n.nodeHome, source: n.source })),
          packageManagers: inv.packageManagers,
          mirrors: {
            preset: inv.config.mirrors.preset,
            adoptiumBaseUrl: mirrorUrlForResponse(inv.config.mirrors.adoptiumBaseUrl),
            mavenBaseUrl: mirrorUrlForResponse(inv.config.mirrors.mavenBaseUrl),
            nodeBaseUrl: mirrorUrlForResponse(inv.config.mirrors.nodeBaseUrl),
            npmRegistry: mirrorUrlForResponse(inv.config.mirrors.npmRegistry),
          },
          projects,
        });
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );

  // 8. debug_java_service (Arthas MCP on-demand proxy, zero resident memory when unused)
  server.tool(
    "debug_java_service",
    "Run Agent-friendly Java diagnostics against a running Java service via on-demand Arthas MCP (zero resident memory when unused; auto-detaches after idle timeout). Supports status, attach, detach, watch, trace, stack, thread, ognl, jad, sc, sm, list_tools.",
    {
      targetId: z.string().optional(), projectId: z.string().optional(), serviceId: z.string().optional(),
      service: z.string().optional(), name: z.string().optional(),
      serviceName: z
        .string().default("")
        .describe("Service name or composite serviceId '<projectName>/<serviceName>'."),
      project: z
        .string()
        .optional()
        .describe("Optional projectName (folder name or alias) to disambiguate."),
      projectRoot: z
        .string()
        .optional()
        .describe("Optional project root path."),
      action: z
        .enum([
          "status",
          "attach",
          "detach",
          "watch",
          "trace",
          "stack",
          "thread",
          "ognl",
          "jad",
          "sc",
          "sm",
          "list_tools",
        ])
        .describe("Curated Arthas diagnostic action."),
      classPattern: z
        .string()
        .optional()
        .describe("Class pattern (e.g. 'com.example.OrderService') for watch/trace/stack/jad/sc/sm."),
      methodPattern: z
        .string()
        .optional()
        .describe("Method pattern (e.g. 'createOrder' or '*') for watch/trace/stack/sm/jad."),
      express: z
        .string()
        .optional()
        .describe("OGNL expression (for watch return/params expression or ognl evaluation)."),
      condition: z
        .string()
        .optional()
        .describe("Optional OGNL condition filter for watch/trace/stack."),
      count: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("Max captured invocations (default 2, max 20 for safe non-blocking execution)."),
      timeoutSeconds: z
        .number()
        .int()
        .min(1)
        .max(60)
        .optional()
        .describe("Max wait timeout in seconds (default 15, max 60)."),
      threadId: z.number().int().optional().describe("Thread ID for 'thread' action."),
      busyTopN: z.number().int().min(1).max(30).optional().describe("Top N busiest threads for 'thread' action."),
      expandDepth: z.number().int().min(1).max(4).optional().describe("Object expansion depth (1-4) for watch/ognl."),
    },
    async (args) => {
      try {
        const target = await resolveTarget(args);
        const result = await client.debugJavaService(args.serviceName, {
          projectRoot: target.projectRoot,
          serviceName: target.serviceName,
          action: args.action,
          classPattern: args.classPattern,
          methodPattern: args.methodPattern,
          express: args.express,
          condition: args.condition,
          count: args.count,
          timeoutSeconds: args.timeoutSeconds,
          threadId: args.threadId,
          busyTopN: args.busyTopN,
          expandDepth: args.expandDepth,
        });
        return formatJsonResult(result);
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );

  // 9. compile_service (Hybrid Fast Incremental Compiler: javac-fast -> mvnd -> mvn / Gradle)
  server.tool(
    "compile_service",
    "Fast incremental compile for a Java (Maven/Gradle) service. Uses zero-resident-memory javac-fast when 1-5 Java files changed and pom.xml is unchanged, automatically falling back to mvnd/mvn or Gradle incremental compile. Returns structured compiler diagnostics and compiled .class files.",
    {
      idempotencyKey: z.string().min(1).optional(),
      targetId: z.string().optional(), projectId: z.string().optional(), serviceId: z.string().optional(),
      service: z.string().optional(), name: z.string().optional(),
      serviceName: z
        .string().default("")
        .describe("Service name or composite serviceId '<projectName>/<serviceName>'."),
      project: z.string().optional().describe("Optional projectName to disambiguate."),
      projectRoot: z.string().optional().describe("Optional project root path."),
      mode: z
        .enum(["auto", "fast", "full"])
        .optional()
        .describe("'auto' (default: javac-fast with fallback), 'fast', or 'full' (force Maven/Gradle compile)."),
      files: z
        .array(z.string())
        .optional()
        .describe("Optional list of changed .java file paths to compile."),
    },
    async (args) => {
      try {
        const target = await resolveTarget(boundBuild(args));
        const result = await client.compileService(target.serviceName, {
          idempotencyKey: args.idempotencyKey,
          projectRoot: target.projectRoot,
          serviceName: target.serviceName,
          mode: args.mode,
          files: args.files,
        });
        return formatJsonResult(result);
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );

  // 10. hot_reload_service (Dual-path Standard JVM HotSwap: JDWP RedefineClasses or Arthas retransform)
  server.tool(
    "hot_reload_service",
    "Hot-reload modified Java classes into a running service without a full restart. Compiles changes by default, then uses Standard JVM JDWP RedefineClasses if debugPort is active, or falls back to Arthas retransform. Detects structural changes (add/delete method/field) and returns requiresRestart=true with guidance.",
    {
      idempotencyKey: z.string().min(1).optional(),
      targetId: z.string().optional(), projectId: z.string().optional(), serviceId: z.string().optional(),
      service: z.string().optional(), name: z.string().optional(),
      serviceName: z
        .string().default("")
        .describe("Service name or composite serviceId '<projectName>/<serviceName>'."),
      project: z.string().optional().describe("Optional projectName to disambiguate."),
      projectRoot: z.string().optional().describe("Optional project root path."),
      compile: z
        .boolean()
        .optional()
        .describe("Run compile_service first before reloading classes (default true)."),
      mode: z
        .enum(["auto", "fast", "full"])
        .optional()
        .describe("Compile mode when compile=true (default 'auto')."),
      files: z
        .array(z.string())
        .optional()
        .describe("Optional list of changed .java or .class file paths."),
      classes: z
        .array(z.string())
        .optional()
        .describe("Optional explicit class names (e.g. 'com.example.OrderService') to reload."),
    },
    async (args) => {
      try {
        const target = await resolveTarget(boundBuild(args));
        const result = await client.hotReloadService(target.serviceName, {
          idempotencyKey: args.idempotencyKey,
          projectRoot: target.projectRoot,
          serviceName: target.serviceName,
          compile: args.compile,
          mode: args.mode,
          files: args.files,
          classes: args.classes,
        });
        return formatJsonResult(result);
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );

  // 11. list_task_queue — inspect the heavy-task call queue (start/restart/compile/hot_reload)
  server.tool(
    "list_task_queue",
    "List the Daemon call queue used to limit concurrent compile/start load. Returns concurrency, queue capacity, paused flag, running/queued tasks and recent history. start_service, restart_service, compile_service and hot_reload_service all wait in this queue.",
    {
      includeRecent: z
        .boolean()
        .optional()
        .describe("Include recently finished tasks (default true). Set false for a compact snapshot."),
    },
    async (args) => {
      try {
        const queue = await client.getTaskQueue();
        if (args.includeRecent === false) {
          return formatJsonResult({ ...queue, recent: [] });
        }
        return formatJsonResult(queue);
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );

  // 13. list_launch_groups
  server.tool(
    "list_launch_groups",
    "List launch groups: YAML groups from .app-services-mcp.yaml plus UI groups persisted in <stateDir>/groups.json. Each group has members and dependsOn.",
    {
      project: z.string().optional().describe("Optional project filter (projectName, alias, or path)."),
    },
    async (args) => {
      try {
        await ensureDefaultProjectsRegistered();
        let groups = await client.listLaunchGroups();
        if (args.project) {
          const summaries = await client.getProjectSummaries();
          const match = summaries.find(
            (p) =>
              p.path === args.project ||
              p.projectName === args.project ||
              p.alias === args.project
          );
          const root = match?.path ?? args.project;
          groups = groups.filter((g) => g.projectRoot === root);
        }
        return formatJsonResult({ count: groups.length, groups });
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );

  // 14. start_launch_group
  server.tool(
    "start_launch_group",
    "Start a launch group in topological order. Waits for upstream health/ready before starting downstream. Circular dependsOn is rejected with the cycle path. Upstream failure or timeout skips remaining members.",
    {
      groupId: z.string().describe("Launch group id from list_launch_groups."),
    },
    async (args) => {
      try {
        await ensureDefaultProjectsRegistered();
        const result = await client.startLaunchGroup(args.groupId);
        return formatJsonResult(result);
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );

  // 15. stop_launch_group
  server.tool(
    "stop_launch_group",
    "Stop a launch group in reverse topological order. Refuses to kill unmanaged external processes.",
    {
      groupId: z.string().describe("Launch group id from list_launch_groups."),
    },
    async (args) => {
      try {
        await ensureDefaultProjectsRegistered();
        const result = await client.stopLaunchGroup(args.groupId);
        return formatJsonResult(result);
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );

  // 16. check_middleware_status
  server.tool(
    "check_middleware_status",
    "On-demand TCP probe of local middleware extracted from the project (MySQL, Redis, Nacos, PostgreSQL, RabbitMQ, Kafka, MongoDB, docker-compose published ports). Uses an 8s memory cache. Never polls in the background. Does not return usernames, passwords, tokens, or connection strings.",
    {
      project: z.string().optional().describe("Project selector: unique projectName, alias, or project root path."),
      projectRoot: z
        .string()
        .optional()
        .describe("Project root path. Omit to check all registered projects."),
      refresh: z.boolean().optional().describe("Bypass the 8s cache and re-probe now."),
    },
    async (args) => {
      try {
        await ensureDefaultProjectsRegistered();
        let root = args.projectRoot;
        if (!root && args.project) {
          const summaries = await client.getProjectSummaries();
          const match = summaries.find(
            (p) =>
              p.path === args.project ||
              p.projectName === args.project ||
              p.alias === args.project
          );
          root = match?.path ?? args.project;
        }
        const snapshot = await client.checkMiddlewareStatus({
          projectRoot: root,
          refresh: args.refresh,
        });
        return formatJsonResult(snapshot);
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );

  // 12. cancel_queued_task — cancel a waiting (not yet running) queue item
  server.tool(
    "cancel_queued_task",
    "取消指定的排队任务或正在运行的安装、构建任务。省略任务 ID 时取消所有排队任务。",
    {
      taskId: z
        .string()
        .optional()
        .describe("Queue task id from list_task_queue. Omit to cancel all waiting tasks."),
    },
    async (args) => {
      try {
        if (!args.taskId) {
          const result = await client.cancelAllQueuedTasks();
          return formatJsonResult(result);
        }
        const result = await client.cancelQueuedTask(args.taskId);
        return formatJsonResult(result);
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );


  const buildZodShape = (schema?: Record<string, unknown>): Record<string, z.ZodTypeAny> => {
    if (!schema || typeof schema !== "object") return {};
    const props = (schema.properties && typeof schema.properties === "object"
      ? schema.properties
      : schema) as Record<string, unknown>;
    const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
    const shape: Record<string, z.ZodTypeAny> = {};
    for (const [key, def] of Object.entries(props)) {
      if (key === "type" || key === "properties" || key === "required") continue;
      const d = (def && typeof def === "object" ? def : {}) as { type?: string; description?: string };
      let field: z.ZodTypeAny =
        d.type === "number" || d.type === "integer"
          ? z.number()
          : d.type === "boolean"
            ? z.boolean()
            : d.type === "array"
              ? z.array(z.any())
              : d.type === "object"
                ? z.record(z.any())
                : z.string();
      if (d.description) field = field.describe(d.description);
      if (!required.has(key)) field = field.optional();
      shape[key] = field;
    }
    return shape;
  };

  // Dynamic plugin MCP tools:
  // 1) In-process PluginManager mode (tests or embedded usage)
  // 2) Remote Daemon mode (default `cli.js serve` stdio server): syncs tools from Daemon HTTP API
  if (options.pluginManager) {
    const pm = options.pluginManager;
    const registeredPluginTools = new Map<string, { tool: PluginMcpTool; handle: RegisteredTool }>();

    const syncPluginTools = () => {
      const current = new Map(pm.getMcpTools().map((t) => [t.name, t]));
      for (const [name, entry] of Array.from(registeredPluginTools.entries())) {
        if (!current.has(name) || current.get(name) !== entry.tool) {
          try {
            entry.handle.remove();
          } catch {
            // ignore
          }
          registeredPluginTools.delete(name);
        }
      }
      for (const [name, tool] of current.entries()) {
        if (registeredPluginTools.has(name)) continue;
        const shape = buildZodShape(tool.inputSchema);
        const handle = server.tool(
          tool.name,
          tool.description,
          shape,
          async (args: Record<string, unknown>) => {
            try {
              const out = await tool.handler(args ?? {});
              return formatJsonResult(out);
            } catch (err) {
              return formatErrorResult(err);
            }
          }
        );
        registeredPluginTools.set(name, { tool, handle });
      }
    };

    syncPluginTools();
    pm.onToolsChanged(syncPluginTools);
  } else {
    const registeredRemoteTools = new Map<string, { signature: string; handle: RegisteredTool }>();

    const syncRemotePluginTools = async (): Promise<void> => {
      try {
        const remoteTools = await client.listPluginMcpTools();
        const current = new Map(
          remoteTools.map((t) => [
            t.name,
            {
              tool: t,
              signature: JSON.stringify({ d: t.description, s: t.inputSchema ?? {} }),
            },
          ])
        );
        for (const [name, entry] of Array.from(registeredRemoteTools.entries())) {
          const next = current.get(name);
          if (!next || next.signature !== entry.signature) {
            try {
              entry.handle.remove();
            } catch {
              // ignore
            }
            registeredRemoteTools.delete(name);
          }
        }
        for (const [name, { tool, signature }] of current.entries()) {
          if (registeredRemoteTools.has(name)) continue;
          const shape = buildZodShape(tool.inputSchema);
          const handle = server.tool(
            tool.name,
            tool.description,
            shape,
            async (args: Record<string, unknown>) => {
              try {
                const out = await client.callPluginMcpTool(tool.name, args ?? {});
                return formatJsonResult(out);
              } catch (err) {
                return formatErrorResult(err);
              }
            }
          );
          registeredRemoteTools.set(name, { signature, handle });
        }
      } catch {
        // Daemon may not be reachable yet; keep built-in tools working
      }
    };

    // Intercept tools/list and tools/call so newly enabled/reloaded Daemon plugin tools
    // are always visible immediately without restarting the MCP stdio client.
    const lowLevel = server.server as unknown as {
      _requestHandlers?: Map<string, (req: unknown, extra: unknown) => Promise<unknown>>;
    };
    const origListHandler = lowLevel._requestHandlers?.get("tools/list");
    if (origListHandler) {
      server.server.setRequestHandler(ListToolsRequestSchema, async (req, extra) => {
        await syncRemotePluginTools();
        return (await origListHandler(req, extra)) as Record<string, unknown>;
      });
    }
    const origCallHandler = lowLevel._requestHandlers?.get("tools/call");
    if (origCallHandler) {
      server.server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
        const requestedName = (req as { params?: { name?: string } })?.params?.name;
        if (requestedName && !registeredRemoteTools.has(requestedName)) {
          await syncRemotePluginTools();
        }
        return (await origCallHandler(req, extra)) as Record<string, unknown>;
      });
    }

    (server as unknown as { syncRemotePluginTools?: () => Promise<void> }).syncRemotePluginTools =
      syncRemotePluginTools;
  }

  return server;
}

export async function runStdioMcpServer(options: SpringMcpServerOptions): Promise<void> {
  installProcessErrorHooks("mcp", (entry) => reportMcpSystemLog(options.client, entry));
  void reportMcpSystemLog(options.client, {
    level: "INFO",
    event: "mcp.start",
    message: `Stdio MCP server started (PID ${process.pid})`,
    meta: { pid: process.pid, nodeVersion: process.version },
  });
  const server = createSpringMcpServer(options);
  const syncFn = (server as unknown as { syncRemotePluginTools?: () => Promise<void> })
    .syncRemotePluginTools;
  if (syncFn) {
    await syncFn().catch(() => undefined);
  }
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
