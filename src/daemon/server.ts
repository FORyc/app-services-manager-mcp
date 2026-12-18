import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { DaemonStateFile, LogLevel, StartServiceOptions } from "../types.js";
import { ServiceManager } from "../runtime/serviceManager.js";

export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PORT = 47891;
export const DAEMON_VERSION = "0.1.0";

export function getDefaultStateDir(): string {
  return process.env.SPRING_MCP_STATE_DIR || path.join(os.homedir(), ".spring-mcp");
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

function sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  stateDir?: string;
  writeStateFile?: boolean;
  initialProjects?: string[];
}

export class DaemonServer {
  public readonly manager: ServiceManager;
  private readonly host: string;
  private requestedPort: number;
  private actualPort: number;
  private readonly stateDir: string;
  private readonly shouldWriteStateFile: boolean;
  private readonly startedAt: number;
  private server?: http.Server;

  constructor(options: DaemonServerOptions = {}) {
    this.host = options.host ?? DEFAULT_DAEMON_HOST;
    this.requestedPort =
      options.port ??
      (process.env.SPRING_MCP_DAEMON_PORT
        ? Number.parseInt(process.env.SPRING_MCP_DAEMON_PORT, 10)
        : DEFAULT_DAEMON_PORT);
    this.actualPort = this.requestedPort;
    this.stateDir = options.stateDir ?? getDefaultStateDir();
    this.shouldWriteStateFile = options.writeStateFile ?? true;
    this.manager = new ServiceManager(options.initialProjects ?? []);
    this.startedAt = Date.now();
  }

  public get port(): number {
    return this.actualPort;
  }

  public get url(): string {
    return `http://${this.host}:${this.actualPort}`;
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const reqUrl = new URL(req.url ?? "/", `http://${this.host}:${this.actualPort}`);
    const pathname = reqUrl.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    try {
      if (method === "GET" && pathname === "/ping") {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          host: this.host,
          port: this.actualPort,
          version: DAEMON_VERSION,
          uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
        });
        return;
      }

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
        sendJson(res, 200, { projectRoot: registered });
        return;
      }

      if (method === "GET" && pathname === "/services") {
        const projectRoot = reqUrl.searchParams.get("projectRoot") || undefined;
        const services = await this.manager.listServices(projectRoot);
        sendJson(res, 200, { services });
        return;
      }

      if (method === "POST" && pathname === "/services/start") {
        const body = await readJsonBody<StartServiceOptions>(req);
        if (!body.projectRoot || !body.serviceName) {
          sendJson(res, 400, { error: "projectRoot and serviceName are required" });
          return;
        }
        const result = await this.manager.startService(body);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/services/stop") {
        const body = await readJsonBody<{ projectRoot?: string; serviceName?: string }>(req);
        if (!body.projectRoot || !body.serviceName) {
          sendJson(res, 400, { error: "projectRoot and serviceName are required" });
          return;
        }
        const result = await this.manager.stopService(body.projectRoot, body.serviceName);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/services/restart") {
        const body = await readJsonBody<StartServiceOptions>(req);
        if (!body.projectRoot || !body.serviceName) {
          sendJson(res, 400, { error: "projectRoot and serviceName are required" });
          return;
        }
        const result = await this.manager.restartService(body);
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/services/logs") {
        const projectRoot = reqUrl.searchParams.get("projectRoot");
        const serviceName = reqUrl.searchParams.get("serviceName");
        if (!projectRoot || !serviceName) {
          sendJson(res, 400, { error: "projectRoot and serviceName are required" });
          return;
        }
        const linesParam = reqUrl.searchParams.get("lines");
        const levelParam = reqUrl.searchParams.get("level") as LogLevel | null;
        const keywordParam = reqUrl.searchParams.get("keyword") || undefined;
        const startupOnly = reqUrl.searchParams.get("startupOnly") === "true";

        const result = await this.manager.getLogs({
          projectRoot,
          serviceName,
          lines: linesParam ? Number.parseInt(linesParam, 10) : undefined,
          level: levelParam || undefined,
          keyword: keywordParam,
          startupOnly,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/services/health") {
        const projectRoot = reqUrl.searchParams.get("projectRoot");
        const serviceName = reqUrl.searchParams.get("serviceName");
        if (!projectRoot || !serviceName) {
          sendJson(res, 400, { error: "projectRoot and serviceName are required" });
          return;
        }
        const result = await this.manager.checkHealth(projectRoot, serviceName);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/shutdown") {
        sendJson(res, 200, { ok: true, message: "Shutting down daemon" });
        setTimeout(() => {
          void this.stop();
        }, 50);
        return;
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: message });
    }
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

    const addr = this.server.address() as AddressInfo | null;
    if (addr && typeof addr.port === "number") {
      this.actualPort = addr.port;
    }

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
    await this.manager.shutdownAll();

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
