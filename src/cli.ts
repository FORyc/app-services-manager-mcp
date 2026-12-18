#!/usr/bin/env node
import path from "node:path";
import { DaemonServer, DEFAULT_DAEMON_PORT } from "./daemon/server.js";
import { DaemonClient } from "./daemon/client.js";
import { runStdioMcpServer } from "./mcp/server.js";

interface ParsedCliArgs {
  command: "serve" | "daemon" | "list" | "stop-daemon" | "help";
  projects: string[];
  port?: number;
}

function parseProjectsEnv(): string[] {
  const raw = process.env.SPRING_MCP_PROJECTS;
  if (!raw) return [];
  return raw
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => path.resolve(p));
}

function parseArgs(argv: string[]): ParsedCliArgs {
  const args = [...argv];
  let command: ParsedCliArgs["command"] = "serve";

  if (args.length > 0 && !args[0].startsWith("-")) {
    const first = args.shift()!;
    if (
      first === "serve" ||
      first === "daemon" ||
      first === "list" ||
      first === "stop-daemon" ||
      first === "help"
    ) {
      command = first;
    } else {
      console.error(`Unknown command: ${first}`);
      command = "help";
    }
  }

  const projects: string[] = [...parseProjectsEnv()];
  let port: number | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--project" || arg === "-p") {
      const val = args[++i];
      if (val) {
        for (const item of val.split(",").map((s) => s.trim()).filter(Boolean)) {
          const resolved = path.resolve(item);
          if (!projects.includes(resolved)) projects.push(resolved);
        }
      }
    } else if (arg.startsWith("--project=")) {
      const val = arg.slice("--project=".length);
      for (const item of val.split(",").map((s) => s.trim()).filter(Boolean)) {
        const resolved = path.resolve(item);
        if (!projects.includes(resolved)) projects.push(resolved);
      }
    } else if (arg === "--port") {
      const val = args[++i];
      if (val) port = Number.parseInt(val, 10);
    } else if (arg.startsWith("--port=")) {
      port = Number.parseInt(arg.slice("--port=".length), 10);
    } else if (arg === "--help" || arg === "-h") {
      command = "help";
    }
  }

  return { command, projects, port };
}

function printHelp(): void {
  console.log(`spring-mcp - AI-friendly local Spring Boot service manager & MCP server

Usage:
  spring-mcp serve [--project <path>] [--port <daemonPort>]       Run Stdio MCP server (default)
  spring-mcp daemon [--port <daemonPort>] [--project <path>]      Run persistent background daemon
  spring-mcp list [--project <path>] [--port <daemonPort>]        List discovered services & status
  spring-mcp stop-daemon [--port <daemonPort>]                    Stop the running daemon

Environment Variables:
  SPRING_MCP_PROJECTS      Comma/semicolon-separated default project root paths
  SPRING_MCP_DAEMON_PORT   Daemon HTTP port (default: ${DEFAULT_DAEMON_PORT})
  SPRING_MCP_STATE_DIR     State directory for daemon.json (default: ~/.spring-mcp)
`);
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));

  if (parsed.command === "help") {
    printHelp();
    return;
  }

  if (parsed.command === "daemon") {
    const daemon = new DaemonServer({
      port: parsed.port,
      initialProjects: parsed.projects,
    });
    const state = await daemon.start();
    console.error(
      `[spring-mcp] Daemon listening on http://${state.host}:${state.port} (PID ${state.pid})`
    );

    const handleSignal = async () => {
      await daemon.stop();
      process.exit(0);
    };
    process.once("SIGINT", () => void handleSignal());
    process.once("SIGTERM", () => void handleSignal());
    return;
  }

  const client = new DaemonClient({ port: parsed.port });

  if (parsed.command === "stop-daemon") {
    await client.shutdownDaemon();
    console.log("Daemon shutdown requested.");
    return;
  }

  if (parsed.command === "list") {
    for (const proj of parsed.projects) {
      await client.registerProject(proj);
    }
    const services = await client.listServices(
      parsed.projects.length === 1 ? parsed.projects[0] : undefined
    );
    console.log(JSON.stringify(services, null, 2));
    return;
  }

  // Default: serve (Stdio MCP server)
  await runStdioMcpServer({
    client,
    defaultProjects: parsed.projects,
  });
}

main().catch((err) => {
  console.error("[spring-mcp] Fatal error:", err);
  process.exit(1);
});
