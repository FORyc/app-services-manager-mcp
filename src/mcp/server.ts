import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DaemonClient } from "../daemon/client.js";
import type { LogLevel, ServiceRuntimeInfo } from "../types.js";

export interface SpringMcpServerOptions {
  client: DaemonClient;
  defaultProjects?: string[];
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

function formatErrorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `Error: ${message}`,
      },
    ],
  };
}

export function createSpringMcpServer(options: SpringMcpServerOptions): McpServer {
  const { client } = options;
  const defaultProjects = (options.defaultProjects ?? []).map((p) => path.resolve(p));

  async function ensureDefaultProjectsRegistered(): Promise<void> {
    for (const proj of defaultProjects) {
      await client.registerProject(proj);
    }
  }

  async function resolveTarget(args: {
    serviceName: string;
    project?: string;
    projectRoot?: string;
  }): Promise<{ projectRoot: string; serviceName: string }> {
    await ensureDefaultProjectsRegistered();
    const ref = await client.resolveService({
      serviceName: args.serviceName,
      project: args.project,
      projectRoot: args.projectRoot,
    });
    return { projectRoot: ref.projectRoot, serviceName: ref.serviceName };
  }

  const server = new McpServer({
    name: "spring-boot-mcp",
    version: "0.2.0",
  });

  // 1. list_services
  server.tool(
    "list_services",
    "List Spring Boot services grouped by project. Every service carries projectName, projectRoot and a unique serviceId '<projectName>/<serviceName>' so identically named services in different projects are never confused. Optionally filter by project (projectName, alias, or project root path).",
    {
      project: z
        .string()
        .optional()
        .describe("Optional project filter: unique projectName, alias, or project root path. Omit to list all registered projects."),
      projectRoot: z
        .string()
        .optional()
        .describe("Backward-compatible alias of 'project' (project root path)."),
    },
    async ({ project, projectRoot }) => {
      try {
        await ensureDefaultProjectsRegistered();
        const filter = project ?? projectRoot;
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
    "Start a Spring Boot service managed by the persistent daemon. Waits for startup readiness by default, detects port conflicts with external processes, and optionally enables JDWP debug or upstream Maven build.",
    {
      serviceName: z
        .string()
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
        .describe("Spring active profile (e.g. dev, local)."),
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
    },
    async (args) => {
      try {
        const { projectRoot, serviceName } = await resolveTarget(args);
        const result = await client.startService({
          projectRoot,
          serviceName,
          profile: args.profile,
          debug: args.debug,
          debugPort: args.debugPort,
          buildUpstream: args.buildUpstream,
          jvmArgs: args.jvmArgs,
          timeoutMs: args.timeoutMs,
          waitForReady: args.waitForReady,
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
    "Safely stop a managed Spring Boot service by terminating its process tree. Refuses to kill external processes not started by spring-mcp.",
    {
      serviceName: z
        .string()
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
        const result = await client.stopService(projectRoot, serviceName);
        return formatJsonResult(result);
      } catch (err) {
        return formatErrorResult(err);
      }
    }
  );

  // 4. restart_service
  server.tool(
    "restart_service",
    "Restart a managed Spring Boot service cleanly (stops managed process tree if running, then starts again with options).",
    {
      serviceName: z
        .string()
        .describe("Service name, either bare ('user-service') or full serviceId ('mall-cloud/user-service'). Bare names that exist in several projects are rejected as ambiguous."),
      project: z
        .string()
        .optional()
        .describe("Project selector: unique projectName, alias, or project root path."),
      projectRoot: z
        .string()
        .optional()
        .describe("Project root path (optional if a single default project is configured)."),
      profile: z.string().optional().describe("Spring active profile."),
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
          projectRoot,
          serviceName,
          profile: args.profile,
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

  // 5. get_logs
  server.tool(
    "get_logs",
    "Fetch filtered, token-compact logs from a service's ring buffer (supports tail lines, log level, keyword/regex, and startup-only phase).",
    {
      serviceName: z
        .string()
        .describe("Service name, either bare ('user-service') or full serviceId ('mall-cloud/user-service'). Bare names that exist in several projects are rejected as ambiguous."),
      project: z
        .string()
        .optional()
        .describe("Project selector: unique projectName, alias, or project root path."),
      projectRoot: z
        .string()
        .optional()
        .describe("Project root path (optional if a single default project is configured)."),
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
    "Check process liveness, TCP port reachability, and Spring Boot Actuator /health endpoint for a service.",
    {
      serviceName: z
        .string()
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

  return server;
}

export async function runStdioMcpServer(options: SpringMcpServerOptions): Promise<void> {
  const server = createSpringMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
