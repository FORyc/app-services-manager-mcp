import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DaemonClient } from "../daemon/client.js";
import type { LogLevel } from "../types.js";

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

  async function resolveProjectRoot(
    explicitRoot: string | undefined,
    serviceName: string
  ): Promise<string> {
    if (explicitRoot && explicitRoot.trim()) {
      return path.resolve(explicitRoot.trim());
    }
    await ensureDefaultProjectsRegistered();
    if (defaultProjects.length === 1) {
      return defaultProjects[0];
    }
    const all = await client.listServices();
    const matches = all.filter((s) => s.name === serviceName);
    if (matches.length === 1) {
      return matches[0].projectRoot;
    }
    if (matches.length > 1) {
      const roots = matches.map((m) => m.projectRoot).join(", ");
      throw new Error(
        `Service "${serviceName}" exists in multiple projects (${roots}). Please specify projectRoot.`
      );
    }
    const projects = await client.getProjects();
    if (projects.length === 1) {
      return projects[0];
    }
    throw new Error(
      `projectRoot is required (no single default project configured for service "${serviceName}").`)
    ;
  }

  const server = new McpServer({
    name: "spring-boot-mcp",
    version: "0.1.0",
  });

  // 1. list_services
  server.tool(
    "list_services",
    "List all discovered Spring Boot services in a project root (or all registered projects) with ports, profiles, status (stopped/starting/running/failed/external_running), PID, debugPort, and uptime.",
    {
      projectRoot: z
        .string()
        .optional()
        .describe("Optional path to the Maven/Gradle project root. Omit to list all registered projects."),
    },
    async ({ projectRoot }) => {
      try {
        await ensureDefaultProjectsRegistered();
        const services = await client.listServices(projectRoot);
        return formatJsonResult({
          count: services.length,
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
      serviceName: z.string().describe("Logical service name from list_services."),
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
        const projectRoot = await resolveProjectRoot(args.projectRoot, args.serviceName);
        const result = await client.startService({
          projectRoot,
          serviceName: args.serviceName,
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
      serviceName: z.string().describe("Logical service name from list_services."),
      projectRoot: z
        .string()
        .optional()
        .describe("Project root path (optional if a single default project is configured)."),
    },
    async (args) => {
      try {
        const projectRoot = await resolveProjectRoot(args.projectRoot, args.serviceName);
        const result = await client.stopService(projectRoot, args.serviceName);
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
      serviceName: z.string().describe("Logical service name from list_services."),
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
        const projectRoot = await resolveProjectRoot(args.projectRoot, args.serviceName);
        const result = await client.restartService({
          projectRoot,
          serviceName: args.serviceName,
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
      serviceName: z.string().describe("Logical service name."),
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
    },
    async (args) => {
      try {
        const projectRoot = await resolveProjectRoot(args.projectRoot, args.serviceName);
        const result = await client.getLogs({
          projectRoot,
          serviceName: args.serviceName,
          lines: args.lines,
          level: args.level as LogLevel | undefined,
          keyword: args.keyword,
          startupOnly: args.startupOnly,
        });
        const formattedLines = result.entries.map(
          (e) => `[${e.timestamp}] [${e.level}] [${e.phase}] ${e.message}`
        );
        return formatJsonResult({
          serviceName: result.serviceName,
          totalBuffered: result.totalBuffered,
          matchedCount: result.matchedCount,
          returnedCount: formattedLines.length,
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
      serviceName: z.string().describe("Logical service name."),
      projectRoot: z
        .string()
        .optional()
        .describe("Project root path (optional if a single default project is configured)."),
    },
    async (args) => {
      try {
        const projectRoot = await resolveProjectRoot(args.projectRoot, args.serviceName);
        const result = await client.checkHealth(projectRoot, args.serviceName);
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
