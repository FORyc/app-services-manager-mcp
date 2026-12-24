#!/usr/bin/env node
import { getAppEnv, LOG_PREFIX, DEFAULT_DAEMON_PORT, resolveStateDir } from "./runtime/appPaths.js";
import { resolveDaemonNode } from "./runtime/daemonNode.js";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { appendSystemLogToDisk } from "./runtime/systemLogger.js";

interface ParsedCliArgs {
  command: "serve" | "daemon" | "list" | "ui" | "stop-daemon" | "scan" | "help";
  projects: string[];
  port?: number;
}

function parseProjectsEnv(): string[] {
  const raw = getAppEnv("PROJECTS");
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
      first === "ui" ||
      first === "stop-daemon" ||
      first === "scan" ||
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

function findOnPath(names: string[]): string | null {
  const dirs = (process.env["PATH"] || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext);
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
        } catch {
          // ignore unreadable PATH entries
        }
      }
    }
  }
  return null;
}

function findChromiumAppBinary(): string | null {
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const pf = process.env["ProgramFiles"] || "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const localApp = process.env["LOCALAPPDATA"] || "";
    candidates.push(
      path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(localApp, "Google", "Chrome", "Application", "chrome.exe")
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/opt/google/chrome/chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
      "/usr/bin/brave-browser"
    );
  }

  for (const bin of candidates) {
    if (bin && fs.existsSync(bin)) return bin;
  }
  if (process.platform === "linux") {
    return findOnPath([
      "google-chrome",
      "google-chrome-stable",
      "chromium",
      "chromium-browser",
      "microsoft-edge",
      "microsoft-edge-stable",
      "brave-browser",
    ]);
  }
  return null;
}

function hasGraphicalDisplay(): boolean {
  if (process.platform !== "linux") return true;
  return Boolean(process.env["DISPLAY"] || process.env["WAYLAND_DISPLAY"]);
}

function printHeadlessHint(url: string, reason: string): void {
  console.log(`${LOG_PREFIX} ${reason}`);
  console.log(`${LOG_PREFIX} Desktop UI is available at: ${url}`);
  console.log(
    LOG_PREFIX + " Open this URL in a browser, or forward the port over SSH (ssh -L 47891:127.0.0.1:47891 <host>)."
  );
}

function spawnDetached(bin: string, args: string[], onError: () => void): void {
  try {
    const child = spawn(bin, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("error", onError);
    child.unref();
  } catch {
    onError();
  }
}

function launchDesktopWindow(url: string): void {
  if (!hasGraphicalDisplay()) {
    printHeadlessHint(url, "No graphical display detected (DISPLAY / WAYLAND_DISPLAY are not set); skipping window launch.");
    return;
  }

  const openInDefaultBrowser = (): void => {
    const fallbackFailed = (): void =>
      printHeadlessHint(url, "Could not launch a browser automatically.");
    if (process.platform === "win32") {
      spawnDetached("cmd.exe", ["/c", "start", "", url], fallbackFailed);
    } else if (process.platform === "darwin") {
      spawnDetached("open", [url], fallbackFailed);
    } else if (findOnPath(["xdg-open"])) {
      spawnDetached("xdg-open", [url], fallbackFailed);
    } else {
      fallbackFailed();
    }
  };

  const appBin = findChromiumAppBinary();
  if (appBin) {
    spawnDetached(appBin, [`--app=${url}`, "--window-size=1320,840"], openInDefaultBrowser);
    return;
  }
  openInDefaultBrowser();
}

function printHelp(): void {
  console.log(`app-services-manager-mcp (asm-mcp) - Agent-friendly multi-language local application service manager & MCP server
(Spring Boot & Frontend are the first built-in service adapters; legacy command alias: spring-mcp)

Usage:
  asm-mcp serve [--project <path>] [--port <daemonPort>]       Run Stdio MCP server (default)
  asm-mcp ui [--port <daemonPort>]                             Open low-memory Desktop UI window
  asm-mcp daemon [--port <daemonPort>] [--project <path>]      Run persistent background daemon
  asm-mcp list [--project <path>] [--port <daemonPort>]        List discovered services & status
  asm-mcp scan --project <path>                                One-shot project scan (used as a short-lived worker)
  asm-mcp stop-daemon [--port <daemonPort>]                    Stop the running daemon

Environment Variables (legacy SPRING_MCP_* names are still accepted):
  APP_SERVICES_MCP_PROJECTS      Comma/semicolon-separated default project root paths
  APP_SERVICES_MCP_DAEMON_PORT   Daemon HTTP port (default: ${DEFAULT_DAEMON_PORT})
  APP_SERVICES_MCP_STATE_DIR     State directory for daemon.json & projects.json
                                 (default: ~/.app-services-manager-mcp, or ~/.spring-mcp if only the legacy directory exists)`)
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));

  if (Number(process.versions.node.split(".")[0]) < 20 || (parsed.command === "daemon" && getAppEnv("NODE"))) {
    const runtime = resolveDaemonNode();
    if (runtime !== fs.realpathSync.native(process.execPath)) {
      const child = spawn(runtime, [...process.execArgv, ...process.argv.slice(1)], { stdio: "inherit", windowsHide: true });
      for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => child.kill(signal));
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code) => { process.exitCode = code ?? 1; resolve(); });
      });
      return;
    }
  }
  if (parsed.command === "help") {
    printHelp();
    return;
  }

  if (parsed.command === "scan") {
    const { runScanWorkerMain } = await import("./discovery/scanWorker.js");
    await runScanWorkerMain(parsed.projects[0]);
    return;
  }

  if (parsed.command === "daemon") {
    const { DaemonServer } = await import("./daemon/server.js");
    const daemon = new DaemonServer({
      port: parsed.port,
      initialProjects: parsed.projects,
    });
    const state = await daemon.start();
    console.error(
      `${LOG_PREFIX} Daemon listening on http://${state.host}:${state.port} (PID ${state.pid})`
    );

    const handleSignal = async () => {
      await daemon.stop();
      process.exit(0);
    };
    process.once("SIGINT", () => void handleSignal());
    process.once("SIGTERM", () => void handleSignal());
    return;
  }

  const { DaemonClient } = await import("./daemon/client.js");
  const client = new DaemonClient({ port: parsed.port });

  if (parsed.command === "stop-daemon") {
    await client.shutdownDaemon();
    console.log("Daemon shutdown requested.");
    return;
  }

  if (parsed.command === "ui") {
    await client.ensureDaemonRunning();
    for (const proj of parsed.projects) {
      await client.registerProject(proj);
    }
    const url = `${client.baseUrl}/`;
    console.log(`${LOG_PREFIX} Opening Desktop UI at ${url}`);
    launchDesktopWindow(url);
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

  // Default: serve (Stdio MCP server). Loaded only for this command so
  // `asm-mcp daemon` does not pull in the MCP SDK or zod.
  const { runStdioMcpServer } = await import("./mcp/server.js");
  await runStdioMcpServer({
    client,
    defaultProjects: parsed.projects,
  });
}

main().catch((err) => {
  console.error(LOG_PREFIX + " Fatal error:", err);
  try {
    const e = err instanceof Error ? err : new Error(String(err));
    const isMcp = !["daemon", "ui", "list", "stop-daemon", "scan"].includes(process.argv[2] ?? "serve");
    appendSystemLogToDisk(resolveStateDir(), {
      level: "ERROR",
      source: isMcp ? "mcp" : "daemon",
      event: "cli.fatal",
      message: e.message,
      stack: e.stack,
      meta: { argv: process.argv.slice(2), pid: process.pid },
    });
  } catch {
    // ignore logging failure
  }
  process.exit(1);
});
