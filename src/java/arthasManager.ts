import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { getAppEnv } from "../runtime/appPaths.js";
import type { EnvManager } from "../runtime/envManager.js";
import type {
  ArthasDebugAction,
  ArthasDebugRequest,
  ArthasDebugResult,
  ArthasSessionStatus,
} from "../types.js";

export const DEFAULT_ARTHAS_VERSION = "4.1.2";
export const DEFAULT_ARTHAS_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_ARTHAS_ACTION_COUNT = 2;
export const MAX_ARTHAS_ACTION_COUNT = 20;
export const DEFAULT_ARTHAS_ACTION_TIMEOUT_SEC = 15;
export const MAX_ARTHAS_ACTION_TIMEOUT_SEC = 60;

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

/**
 * Parse a Streamable HTTP SSE body (text/event-stream) and extract the JSON-RPC
 * response matching the given request id (or the last JSON-RPC message with result/error).
 */
export function parseSseJsonRpcResponse(sseText: string, expectedId: number): JsonRpcResponse | null {
  const lines = sseText.split(/\r?\n/);
  const dataChunks: string[] = [];
  const messages: JsonRpcResponse[] = [];

  const flushChunk = (): void => {
    if (dataChunks.length === 0) return;
    const raw = dataChunks.join("\n").trim();
    dataChunks.length = 0;
    if (!raw || raw === "[DONE]") return;
    try {
      const parsed = JSON.parse(raw) as JsonRpcResponse;
      if (parsed && typeof parsed === "object") {
        messages.push(parsed);
      }
    } catch {
      // ignore non-JSON SSE keepalive/comments
    }
  };

  for (const line of lines) {
    if (line.trim() === "") {
      flushChunk();
      continue;
    }
    if (line.startsWith("data:")) {
      dataChunks.push(line.slice(5).trimStart());
    }
  }
  flushChunk();

  const exact = messages.find((m) => m.id === expectedId && (m.result !== undefined || m.error !== undefined));
  if (exact) return exact;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].result !== undefined || messages[i].error !== undefined) {
      return messages[i];
    }
  }
  return messages.length > 0 ? messages[messages.length - 1] : null;
}

/**
 * Extract readable text from an MCP tool call result ({ content: [{ type: "text", text }] }).
 */
function extractMcpText(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const r = result as { content?: Array<{ type?: string; text?: string }> };
  if (Array.isArray(r.content)) {
    const texts = r.content
      .filter((c) => c && c.type === "text" && typeof c.text === "string")
      .map((c) => c.text as string);
    if (texts.length > 0) return texts.join("\n");
  }
  return undefined;
}

/**
 * Native MCP Streamable HTTP JSON-RPC 2.0 client for Arthas MCP Server.
 * Supports application/json and text/event-stream (SSE) responses + Mcp-Session-Id.
 */
export class ArthasMcpHttpClient {
  public readonly endpointUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly authToken?: string;
  private sessionId?: string;
  private initialized = false;
  private nextId = 1;

  constructor(options: {
    endpointUrl: string;
    authToken?: string;
    fetchImpl?: typeof fetch;
  }) {
    this.endpointUrl = options.endpointUrl;
    this.authToken = options.authToken;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public get currentSessionId(): string | undefined {
    return this.sessionId;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
    }
    if (this.authToken) {
      headers["authorization"] = `Bearer ${this.authToken}`;
    }
    return headers;
  }

  private async rpcRequest(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    isNotification = false
  ): Promise<unknown> {
    const id = isNotification ? undefined : this.nextId++;
    const payload: Record<string, unknown> = {
      jsonrpc: "2.0",
      method,
    };
    if (!isNotification) payload.id = id;
    if (params !== undefined) payload.params = params;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    let res: Response;
    try {
      res = await this.fetchImpl(this.endpointUrl, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Arthas MCP request (${method}) failed: ${msg}`);
    } finally {
      clearTimeout(timer);
    }

    const sid = res.headers.get("mcp-session-id") || res.headers.get("Mcp-Session-Id");
    if (sid) this.sessionId = sid;

    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      throw new Error(
        `Arthas MCP HTTP ${res.status} on ${method}: ${bodyText.slice(0, 300) || res.statusText}`
      );
    }

    if (isNotification || res.status === 202 || res.status === 204) {
      return undefined;
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    const rawBody = await res.text();
    if (!rawBody.trim()) return undefined;

    let parsed: JsonRpcResponse | null = null;
    if (contentType.includes("text/event-stream")) {
      parsed = parseSseJsonRpcResponse(rawBody, id as number);
    } else {
      try {
        parsed = JSON.parse(rawBody) as JsonRpcResponse;
      } catch {
        // Some servers omit text/event-stream header even when sending SSE data: lines
        if (rawBody.includes("data:")) {
          parsed = parseSseJsonRpcResponse(rawBody, id as number);
        } else {
          throw new Error(`Arthas MCP returned non-JSON body on ${method}: ${rawBody.slice(0, 200)}`);
        }
      }
    }

    if (!parsed) {
      throw new Error(`Arthas MCP returned empty response for ${method}`);
    }
    if (parsed.error) {
      throw new Error(
        `Arthas MCP JSON-RPC error (${parsed.error.code ?? -1}) on ${method}: ${parsed.error.message ?? "Unknown error"}`
      );
    }
    return parsed.result;
  }

  public async initialize(timeoutMs = 5000): Promise<unknown> {
    const result = await this.rpcRequest(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: {
          name: "app-services-manager-mcp",
          version: "0.2.0",
        },
      },
      timeoutMs
    );
    this.initialized = true;
    // Send notifications/initialized (best-effort; some stateless servers ignore it)
    await this.rpcRequest("notifications/initialized", {}, 3000, true).catch(() => undefined);
    return result;
  }

  public async listTools(timeoutMs = 8000): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>> {
    if (!this.initialized) {
      await this.initialize(timeoutMs);
    }
    const result = (await this.rpcRequest("tools/list", {}, timeoutMs)) as
      | { tools?: Array<{ name: string; description?: string; inputSchema?: unknown }> }
      | undefined;
    return Array.isArray(result?.tools) ? result.tools : [];
  }

  public async callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs = 25000
  ): Promise<{ raw: unknown; text?: string; isError?: boolean }> {
    if (!this.initialized) {
      await this.initialize(Math.min(timeoutMs, 5000));
    }
    const result = await this.rpcRequest(
      "tools/call",
      {
        name,
        arguments: args,
      },
      timeoutMs
    );
    const isError =
      Boolean(result && typeof result === "object" && (result as { isError?: boolean }).isError);
    return {
      raw: result,
      text: extractMcpText(result),
      isError,
    };
  }
}

interface ArthasSession {
  key: string;
  serviceId: string;
  projectRoot: string;
  serviceName: string;
  pid: number;
  httpPort: number;
  telnetPort: number;
  mcpUrl: string;
  arthasJarPath: string;
  attachedAt: string;
  lastActivityAt: string;
  client: ArthasMcpHttpClient;
  idleTimer?: NodeJS.Timeout;
}

export interface ArthasAttachTarget {
  serviceId: string;
  projectRoot: string;
  serviceName: string;
  pid: number;
  javaBin?: string;
}

export interface ArthasManagerOptions {
  stateDir: string;
  envManager?: EnvManager;
  idleTimeoutMs?: number;
  arthasVersion?: string;
  fetchImpl?: typeof fetch;
  onSessionChange?: (projectRoot: string, serviceName: string, attached: boolean, httpPort?: number) => void;
  /** Optional custom launcher for unit tests */
  customAttacher?: (target: ArthasAttachTarget, jarPath: string) => Promise<{
    httpPort: number;
    telnetPort: number;
    mcpUrl: string;
    authToken?: string;
  }>;
}

async function allocateFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Failed to allocate free local TCP port"));
        return;
      }
      const port = addr.port;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function fileExists(p: string): Promise<boolean> {
  try {
    const st = await fsp.stat(p);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Build curated Arthas MCP tool name & bounded arguments from an Agent debug request.
 */
export function mapDebugActionToArthasTool(req: ArthasDebugRequest): {
  toolName: string;
  args: Record<string, unknown>;
  timeoutMs: number;
} {
  const count = clampInt(req.count, DEFAULT_ARTHAS_ACTION_COUNT, 1, MAX_ARTHAS_ACTION_COUNT);
  const timeoutSec = clampInt(
    req.timeoutSeconds,
    DEFAULT_ARTHAS_ACTION_TIMEOUT_SEC,
    1,
    MAX_ARTHAS_ACTION_TIMEOUT_SEC
  );
  const timeoutMs = (timeoutSec + 8) * 1000;
  const extra = req.extraArgs && typeof req.extraArgs === "object" ? req.extraArgs : {};

  switch (req.action) {
    case "watch": {
      if (!req.classPattern || !req.methodPattern) {
        throw new Error('Action "watch" requires both classPattern and methodPattern.');
      }
      const args: Record<string, unknown> = {
        classPattern: req.classPattern,
        methodPattern: req.methodPattern,
        express: req.express || "{params,returnObj,throwExp}",
        numberOfLimit: count,
        expand: clampInt(req.expandDepth, 2, 1, 4),
        ...extra,
      };
      if (req.condition) args.conditionExpress = req.condition;
      return { toolName: "watch", args, timeoutMs };
    }
    case "trace": {
      if (!req.classPattern || !req.methodPattern) {
        throw new Error('Action "trace" requires both classPattern and methodPattern.');
      }
      const args: Record<string, unknown> = {
        classPattern: req.classPattern,
        methodPattern: req.methodPattern,
        numberOfLimit: count,
        ...extra,
      };
      if (req.condition) args.conditionExpress = req.condition;
      return { toolName: "trace", args, timeoutMs };
    }
    case "stack": {
      if (!req.classPattern) {
        throw new Error('Action "stack" requires classPattern.');
      }
      const args: Record<string, unknown> = {
        classPattern: req.classPattern,
        numberOfLimit: count,
        ...extra,
      };
      if (req.methodPattern) args.methodPattern = req.methodPattern;
      if (req.condition) args.conditionExpress = req.condition;
      return { toolName: "stack", args, timeoutMs };
    }
    case "thread": {
      const args: Record<string, unknown> = { ...extra };
      if (typeof req.threadId === "number") args.id = req.threadId;
      else args.n = clampInt(req.busyTopN, 5, 1, 30);
      return { toolName: "thread", args, timeoutMs };
    }
    case "ognl": {
      if (!req.express) {
        throw new Error('Action "ognl" requires express (OGNL expression).');
      }
      const args: Record<string, unknown> = {
        express: req.express,
        expand: clampInt(req.expandDepth, 2, 1, 4),
        ...extra,
      };
      return { toolName: "ognl", args, timeoutMs };
    }
    case "jad": {
      if (!req.classPattern) {
        throw new Error('Action "jad" requires classPattern.');
      }
      const args: Record<string, unknown> = {
        classPattern: req.classPattern,
        sourceOnly: true,
        ...extra,
      };
      if (req.methodPattern) args.methodName = req.methodPattern;
      return { toolName: "jad", args, timeoutMs };
    }
    case "sc": {
      if (!req.classPattern) {
        throw new Error('Action "sc" requires classPattern.');
      }
      const args: Record<string, unknown> = {
        classPattern: req.classPattern,
        detail: true,
        ...extra,
      };
      return { toolName: "sc", args, timeoutMs };
    }
    case "sm": {
      if (!req.classPattern) {
        throw new Error('Action "sm" requires classPattern.');
      }
      const args: Record<string, unknown> = {
        classPattern: req.classPattern,
        ...extra,
      };
      if (req.methodPattern) args.methodPattern = req.methodPattern;
      return { toolName: "sm", args, timeoutMs };
    }
    case "retransform": {
      const files = req.classFiles?.filter(Boolean) ?? [];
      if (files.length === 0) {
        throw new Error('Action "retransform" requires classFiles (at least one .class path).');
      }
      return {
        toolName: "retransform",
        args: {
          classFilePaths: files,
          ...extra,
        },
        timeoutMs: Math.max(timeoutMs, 20000),
      };
    }
    default:
      throw new Error(`Action "${req.action}" does not map directly to an Arthas MCP tool.`);
  }
}

export class ArthasManager {
  private readonly stateDir: string;
  private readonly envManager?: EnvManager;
  private readonly idleTimeoutMs: number;
  private readonly arthasVersion: string;
  private readonly fetchImpl: typeof fetch;
  private readonly onSessionChange?: ArthasManagerOptions["onSessionChange"];
  private readonly customAttacher?: ArthasManagerOptions["customAttacher"];
  private readonly sessions = new Map<string, ArthasSession>();

  constructor(options: ArthasManagerOptions) {
    this.stateDir = options.stateDir;
    this.envManager = options.envManager;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_ARTHAS_IDLE_TIMEOUT_MS;
    this.arthasVersion = options.arthasVersion ?? DEFAULT_ARTHAS_VERSION;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onSessionChange = options.onSessionChange;
    this.customAttacher = options.customAttacher;
  }

  private sessionKey(projectRoot: string, serviceName: string): string {
    return `${path.resolve(projectRoot)}::${serviceName}`;
  }

  public getToolsDir(): string {
    return path.join(this.stateDir, "tools", "arthas");
  }

  public getSessionStatus(
    projectRoot: string,
    serviceName: string,
    serviceId?: string
  ): ArthasSessionStatus {
    const key = this.sessionKey(projectRoot, serviceName);
    const session = this.sessions.get(key);
    if (!session) {
      return {
        attached: false,
        serviceId: serviceId ?? serviceName,
        projectRoot: path.resolve(projectRoot),
        serviceName,
        idleTimeoutMs: this.idleTimeoutMs,
      };
    }
    return {
      attached: true,
      serviceId: session.serviceId,
      projectRoot: session.projectRoot,
      serviceName: session.serviceName,
      pid: session.pid,
      httpPort: session.httpPort,
      telnetPort: session.telnetPort,
      mcpUrl: session.mcpUrl,
      attachedAt: session.attachedAt,
      lastActivityAt: session.lastActivityAt,
      idleTimeoutMs: this.idleTimeoutMs,
      arthasJarPath: session.arthasJarPath,
    };
  }

  public isAttached(projectRoot: string, serviceName: string): { attached: boolean; httpPort?: number } {
    const session = this.sessions.get(this.sessionKey(projectRoot, serviceName));
    return session ? { attached: true, httpPort: session.httpPort } : { attached: false };
  }

  /**
   * Locate existing arthas-boot.jar or download it automatically from Maven Central / Aliyun mirror.
   */
  public async ensureArthasJar(): Promise<string> {
    // 1. Explicit env var override
    const fromEnv = getAppEnv("ARTHAS_JAR");
    if (fromEnv && (await fileExists(fromEnv))) {
      return path.resolve(fromEnv);
    }

    // 2. Managed tools directory
    const toolsDir = this.getToolsDir();
    const directBoot = path.join(toolsDir, "arthas-boot.jar");
    if (await fileExists(directBoot)) {
      return directBoot;
    }

    // Check unpacked arthas-packaging-* directory
    try {
      const entries = await fsp.readdir(toolsDir, { withFileTypes: true });
      for (const e of entries) {
        if (e.isDirectory() && e.name.startsWith("arthas")) {
          const nested = path.join(toolsDir, e.name, "arthas-boot.jar");
          if (await fileExists(nested)) return nested;
        }
      }
    } catch {
      // dir doesn't exist yet
    }

    // 3. Auto-download arthas-boot.jar with official + Aliyun mirror fallback
    await fsp.mkdir(toolsDir, { recursive: true });
    const ver = this.arthasVersion;
    const aliyunUrl = `https://maven.aliyun.com/repository/public/com/taobao/arthas/arthas-boot/${ver}/arthas-boot-${ver}.jar`;
    const mavenCentralUrl = `https://repo1.maven.org/maven2/com/taobao/arthas/arthas-boot/${ver}/arthas-boot-${ver}.jar`;

    const isChinaMirror = (await this.envManager?.loadConfig())?.mirrors.preset === "china";
    const urls = isChinaMirror ? [aliyunUrl, mavenCentralUrl] : [mavenCentralUrl, aliyunUrl];

    const errors: string[] = [];
    for (const url of urls) {
      try {
        const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(45000) });
        if (!res.ok) {
          errors.push(`${url} -> HTTP ${res.status}`);
          continue;
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 1024) {
          errors.push(`${url} -> response too small (${buf.length} bytes)`);
          continue;
        }
        const tmpPath = `${directBoot}.${process.pid}.tmp`;
        await fsp.writeFile(tmpPath, buf);
        await fsp.rename(tmpPath, directBoot);
        return directBoot;
      } catch (err) {
        errors.push(`${url} -> ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    throw new Error(
      `Could not locate or download arthas-boot.jar (v${ver}). Tried: ${errors.join("; ")}. ` +
        `You can manually place arthas-boot.jar at "${directBoot}" or set APP_SERVICES_MCP_ARTHAS_JAR.`
    );
  }

  private resetIdleTimer(session: ArthasSession): void {
    session.lastActivityAt = new Date().toISOString();
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (this.idleTimeoutMs <= 0) return;
    session.idleTimer = setTimeout(() => {
      void this.detach(session.projectRoot, session.serviceName);
    }, this.idleTimeoutMs);
    session.idleTimer.unref?.();
  }

  /**
   * Attach Arthas on-demand to a running Java PID with MCP Streamable HTTP enabled on 127.0.0.1.
   */
  public async attach(target: ArthasAttachTarget): Promise<ArthasSessionStatus> {
    const key = this.sessionKey(target.projectRoot, target.serviceName);
    const existing = this.sessions.get(key);
    if (existing && existing.pid === target.pid) {
      this.resetIdleTimer(existing);
      return this.getSessionStatus(target.projectRoot, target.serviceName, target.serviceId);
    }
    if (existing) {
      await this.detach(target.projectRoot, target.serviceName);
    }

    const jarPath = this.customAttacher ? "custom-arthas-test" : await this.ensureArthasJar();

    let httpPort: number;
    let telnetPort: number;
    let mcpUrl: string;
    let authToken: string | undefined;

    if (this.customAttacher) {
      const attached = await this.customAttacher(target, jarPath);
      httpPort = attached.httpPort;
      telnetPort = attached.telnetPort;
      mcpUrl = attached.mcpUrl;
      authToken = attached.authToken;
    } else {
      httpPort = await allocateFreeLocalPort();
      telnetPort = await allocateFreeLocalPort();
      if (telnetPort === httpPort) telnetPort = await allocateFreeLocalPort();
      mcpUrl = `http://127.0.0.1:${httpPort}/mcp`;

      const javaBin = target.javaBin || "java";
      const args = [
        "-jar",
        jarPath,
        "--attach-only",
        "--target-ip",
        "127.0.0.1",
        "--telnet-port",
        String(telnetPort),
        "--http-port",
        String(httpPort),
        "--mcp-endpoint",
        "/mcp",
      ];
      if ((await this.envManager?.loadConfig())?.mirrors.preset === "china") {
        args.push("--repo-mirror", "aliyun");
      }
      args.push(String(target.pid));

      const attachOut = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(javaBin, args, {
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          });
          let stdout = "";
          let stderr = "";
          const timer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
            reject(new Error(`Arthas attach timed out after 30s for PID ${target.pid}`));
          }, 30000);
          timer.unref?.();

          child.stdout?.on("data", (d: Buffer) => {
            stdout += d.toString("utf8");
          });
          child.stderr?.on("data", (d: Buffer) => {
            stderr += d.toString("utf8");
          });
          child.once("error", (err) => {
            clearTimeout(timer);
            reject(new Error(`Failed to spawn Arthas (${javaBin}): ${err.message}`));
          });
          child.once("exit", (code) => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
          });
        }
      );

      const combined = `${attachOut.stdout}\n${attachOut.stderr}`;
      if (
        attachOut.code !== 0 ||
        /unrecognized option.*mcp-endpoint|unknown option.*mcp-endpoint/i.test(combined)
      ) {
        if (/mcp-endpoint/i.test(combined)) {
          throw new Error(
            `The configured Arthas version at "${jarPath}" does not support --mcp-endpoint. ` +
              `Arthas 4.1+ is required for MCP Server support. Remove the older jar or set APP_SERVICES_MCP_ARTHAS_JAR to Arthas 4.1+.`
          );
        }
        throw new Error(
          `Arthas failed to attach to PID ${target.pid} (exit ${attachOut.code}): ${combined.trim().slice(0, 600)}`
        );
      }
    }

    const client = new ArthasMcpHttpClient({
      endpointUrl: mcpUrl,
      authToken,
      fetchImpl: this.fetchImpl,
    });

    // Wait for Arthas MCP Streamable HTTP endpoint to become ready
    let lastInitErr: unknown;
    const deadline = Date.now() + 10000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        await client.initialize(3000);
        ready = true;
        break;
      } catch (err) {
        lastInitErr = err;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    if (!ready) {
      throw new Error(
        `Arthas attached to PID ${target.pid}, but MCP endpoint ${mcpUrl} did not respond: ` +
          `${lastInitErr instanceof Error ? lastInitErr.message : String(lastInitErr)}`
      );
    }

    const nowIso = new Date().toISOString();
    const session: ArthasSession = {
      key,
      serviceId: target.serviceId,
      projectRoot: path.resolve(target.projectRoot),
      serviceName: target.serviceName,
      pid: target.pid,
      httpPort,
      telnetPort,
      mcpUrl,
      arthasJarPath: jarPath,
      attachedAt: nowIso,
      lastActivityAt: nowIso,
      client,
    };
    this.sessions.set(key, session);
    this.resetIdleTimer(session);
    this.onSessionChange?.(session.projectRoot, session.serviceName, true, session.httpPort);

    return this.getSessionStatus(target.projectRoot, target.serviceName, target.serviceId);
  }

  public async detach(projectRoot: string, serviceName: string): Promise<boolean> {
    const key = this.sessionKey(projectRoot, serviceName);
    const session = this.sessions.get(key);
    if (!session) return false;

    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    this.sessions.delete(key);

    // Best-effort Arthas stop tool call so the agent unloads cleanly from target JVM
    await session.client.callTool("stop", {}, 3000).catch(() => undefined);
    this.onSessionChange?.(session.projectRoot, session.serviceName, false, undefined);
    return true;
  }

  public async onServiceStopped(projectRoot: string, serviceName: string): Promise<void> {
    const key = this.sessionKey(projectRoot, serviceName);
    const session = this.sessions.get(key);
    if (!session) return;
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    this.sessions.delete(key);
    this.onSessionChange?.(session.projectRoot, session.serviceName, false, undefined);
  }

  public async shutdownAll(): Promise<void> {
    const keys = Array.from(this.sessions.values());
    await Promise.all(keys.map((s) => this.detach(s.projectRoot, s.serviceName)));
  }

  /**
   * Execute a curated Agent debug action against a Java service.
   * Automatically attaches Arthas on-demand for diagnostic actions (zero resident memory when unused).
   */
  public async execAction(
    target: ArthasAttachTarget | null,
    req: ArthasDebugRequest
  ): Promise<ArthasDebugResult> {
    const started = Date.now();
    const serviceId = target?.serviceId ?? req.serviceName;

    if (req.action === "status") {
      const status = this.getSessionStatus(req.projectRoot, req.serviceName, serviceId);
      return {
        ok: true,
        action: "status",
        serviceId,
        session: status,
        durationMs: Date.now() - started,
        message: status.attached
          ? `Arthas MCP is attached to ${serviceId} (PID ${status.pid}) on ${status.mcpUrl}.`
          : `Arthas is not attached to ${serviceId} (zero resident debug overhead).`,
      };
    }

    if (req.action === "detach") {
      const wasAttached = await this.detach(req.projectRoot, req.serviceName);
      const status = this.getSessionStatus(req.projectRoot, req.serviceName, serviceId);
      return {
        ok: true,
        action: "detach",
        serviceId,
        session: status,
        durationMs: Date.now() - started,
        message: wasAttached
          ? `Detached Arthas from ${serviceId}.`
          : `Arthas was not attached to ${serviceId}.`,
      };
    }

    if (!target || !target.pid) {
      return {
        ok: false,
        action: req.action,
        serviceId,
        durationMs: Date.now() - started,
        message: `Service "${serviceId}" is not running with a known Java PID. Start the service first.`,
        error: "SERVICE_NOT_RUNNING",
      };
    }

    try {
      const status = await this.attach(target);
      if (req.action === "attach") {
        return {
          ok: true,
          action: "attach",
          serviceId,
          session: status,
          durationMs: Date.now() - started,
          message: `Attached Arthas MCP to ${serviceId} (PID ${target.pid}) at ${status.mcpUrl}.`,
        };
      }

      const session = this.sessions.get(this.sessionKey(target.projectRoot, target.serviceName))!;
      this.resetIdleTimer(session);

      if (req.action === "list_tools") {
        const tools = await session.client.listTools();
        return {
          ok: true,
          action: "list_tools",
          serviceId,
          session: this.getSessionStatus(target.projectRoot, target.serviceName, serviceId),
          output: tools,
          durationMs: Date.now() - started,
          message: `Arthas MCP exposes ${tools.length} tool(s).`,
        };
      }

      const mapped = mapDebugActionToArthasTool(req);
      const res = await session.client.callTool(mapped.toolName, mapped.args, mapped.timeoutMs);
      this.resetIdleTimer(session);

      return {
        ok: !res.isError,
        action: req.action,
        serviceId,
        session: this.getSessionStatus(target.projectRoot, target.serviceName, serviceId),
        toolName: mapped.toolName,
        output: res.raw,
        text: res.text,
        durationMs: Date.now() - started,
        message: res.isError
          ? `Arthas tool "${mapped.toolName}" returned an error.`
          : `Executed Arthas "${mapped.toolName}" on ${serviceId} in ${Date.now() - started}ms.`,
        error: res.isError ? res.text || "Arthas tool error" : undefined,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        action: req.action,
        serviceId,
        session: this.getSessionStatus(req.projectRoot, req.serviceName, serviceId),
        durationMs: Date.now() - started,
        message,
        error: message,
      };
    }
  }
}
