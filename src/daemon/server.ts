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
  StartServiceOptions,
} from "../types.js";
import { ServiceManager } from "../runtime/serviceManager.js";
import { ProjectRegistry } from "../runtime/projectRegistry.js";
import { ServiceLogStore } from "../runtime/logStore.js";
import { VersionManager } from "../runtime/versionManager.js";
import { browseDirectory, pickNativeFolder } from "../runtime/fsBrowser.js";

export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PORT = 47891;
export const DAEMON_VERSION = "0.2.0";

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
    "cache-control": "no-store",
  });
  res.end(body);
}

const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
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
  maxRotatedLogs?: number;
  initialProjects?: string[];
}

export class DaemonServer {
  public readonly manager: ServiceManager;
  public readonly registry: ProjectRegistry;
  public readonly logStore: ServiceLogStore;
  public readonly versionManager: VersionManager;
  private readonly host: string;
  private requestedPort: number;
  private actualPort: number;
  private readonly stateDir: string;
  private readonly shouldWriteStateFile: boolean;
  private readonly startedAt: number;
  private readonly sseClients = new Set<http.ServerResponse>();
  private readonly logStreams = new Map<string, Set<http.ServerResponse>>();
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private uiPublicDir?: string;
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

    this.manager = new ServiceManager(options.initialProjects ?? [], {
      registry: this.registry,
      logStore: this.logStore,
      callbacks: {
        onStatusChange: (info) => {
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
        const [projects, services] = await Promise.all([
          this.manager.getProjectSummaries(),
          this.manager.listServices(),
        ]);
        const initialState = {
          projects,
          services,
          stats: this.getStats(),
          version: {
            currentVersion: this.versionManager.version,
            nodeVersion: process.version,
            platform: process.platform,
            arch: process.arch,
          },
        };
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
          pathname === "/favicon.svg")
      ) {
        const served = await this.serveStaticAsset(pathname, res);
        if (served) return;
      }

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
        req.once("close", () => {
          this.sseClients.delete(res);
        });
        return;
      }

      if (method === "GET" && pathname === "/api/stats") {
        sendJson(res, 200, this.getStats());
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

      // Log Management APIs (errors, clear, download, real-time SSE stream)
      if (method === "GET" && pathname === "/api/logs/errors") {
        const projectRoot = reqUrl.searchParams.get("projectRoot");
        const serviceName = reqUrl.searchParams.get("serviceName");
        if (!projectRoot || !serviceName) {
          sendJson(res, 400, { error: "projectRoot and serviceName are required" });
          return;
        }
        const result = await this.manager.getLogErrors(projectRoot, serviceName);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/logs/clear") {
        const body = await readJsonBody<{ projectRoot?: string; serviceName?: string }>(req);
        if (!body.projectRoot || !body.serviceName) {
          sendJson(res, 400, { error: "projectRoot and serviceName are required" });
          return;
        }
        const result = await this.manager.clearLogs(body.projectRoot, body.serviceName);
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/logs/download") {
        const projectRoot = reqUrl.searchParams.get("projectRoot");
        const serviceName = reqUrl.searchParams.get("serviceName");
        if (!projectRoot || !serviceName) {
          sendJson(res, 400, { error: "projectRoot and serviceName are required" });
          return;
        }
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
        const projectRoot = reqUrl.searchParams.get("projectRoot");
        const serviceName = reqUrl.searchParams.get("serviceName");
        if (!projectRoot || !serviceName) {
          sendJson(res, 400, { error: "projectRoot and serviceName are required" });
          return;
        }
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

      // Persistent Project Management APIs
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
        const result = await browseDirectory(target);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/resolve") {
        const body = await readJsonBody<{ serviceName?: string; project?: string; projectRoot?: string }>(req);
        if (!body.serviceName) {
          sendJson(res, 400, { error: "serviceName is required" });
          return;
        }
        const ref = await this.manager.resolveServiceRef({
          serviceName: body.serviceName,
          project: body.project,
          projectRoot: body.projectRoot,
        });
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

    await this.manager.loadPersistedProjects();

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
