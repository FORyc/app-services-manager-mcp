import fsp from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MCP_SERVER_KEY = "app-services-manager";

export type McpClientId = "cursor" | "claude-code";

export interface McpStdioServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export class McpConfigError extends Error {
  constructor(
    message: string,
    public readonly code: "JSON_INVALID" | "EACCES" | "WRITE_FAILED"
  ) {
    super(message);
    this.name = "McpConfigError";
  }
}

export interface McpClientProbe {
  id: McpClientId;
  name: string;
  configPath: string;
  configExists: boolean;
  alreadyConfigured: boolean;
  otherServers: string[];
  stale: boolean;
  jsonInvalid: boolean;
  detectedHint: string;
}

export interface McpInstallResult {
  id: McpClientId;
  configPath: string;
  backupPath: string | null;
  action: "created" | "merged" | "unchanged";
  alreadyConfigured: boolean;
  otherServers: string[];
}

export interface McpClientConfigOptions {
  homeDir?: string;
  serveCommand?: McpStdioServer;
  now?: () => Date;
}

function formatStamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    d.getFullYear().toString() +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    "-" +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds()) +
    "-" +
    String(d.getMilliseconds()).padStart(3, "0")
  );
}

function describeJsonRoot(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "数组";
  return typeof v;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function readMcpServers(root: Record<string, unknown>): Record<string, unknown> {
  const servers = root.mcpServers;
  if (isRecord(servers)) return { ...servers };
  return {};
}

function extractStdio(entry: unknown): { command: string; args: string[] } | null {
  if (!isRecord(entry)) return null;
  const command = typeof entry.command === "string" ? entry.command : "";
  const args = Array.isArray(entry.args) ? entry.args.map((a) => String(a)) : [];
  if (!command) return null;
  return { command, args };
}

function sameServeEntry(existing: unknown, desired: McpStdioServer): boolean {
  const got = extractStdio(existing);
  if (!got) return false;
  if (path.normalize(got.command) !== path.normalize(desired.command)) return false;
  if (got.args.length !== desired.args.length) return false;
  return got.args.every((a, i) => path.normalize(a) === path.normalize(desired.args[i] ?? ""));
}

function isStaleServeEntry(existing: unknown, desired: McpStdioServer): boolean {
  const got = extractStdio(existing);
  if (!got) return false;
  const cliArg = got.args.find((a) => /cli\.(js|cjs|mjs|ts)$/i.test(a) || a.includes("app-services-manager-mcp"));
  if (!cliArg) return true;
  try {
    return !fs.existsSync(cliArg);
  } catch {
    return path.normalize(cliArg) !== path.normalize(desired.args[0] ?? "");
  }
}

export function resolveServeCommand(explicit?: McpStdioServer): McpStdioServer {
  if (explicit && explicit.command && explicit.args.length > 0) return explicit;
  const argv1 = process.argv[1] ? path.resolve(process.argv[1]) : "";
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    argv1 && /cli\.(js|cjs|mjs|ts)$/i.test(argv1) ? argv1 : "",
    path.resolve(here, "..", "cli.js"),
    path.resolve(here, "..", "..", "dist", "cli.js"),
    path.resolve(process.cwd(), "dist", "cli.js"),
  ].filter(Boolean);
  const cliJs = candidates.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
  return {
    command: process.execPath,
    args: [cliJs || path.resolve(process.cwd(), "dist", "cli.js"), "serve"],
  };
}

export function getMcpClientConfigPath(id: McpClientId, homeDir = os.homedir()): string {
  if (id === "cursor") return path.join(homeDir, ".cursor", "mcp.json");
  return path.join(homeDir, ".claude.json");
}

export function listMcpClientTargets(homeDir = os.homedir()): Array<{
  id: McpClientId;
  name: string;
  configPath: string;
}> {
  return [
    { id: "cursor", name: "Cursor", configPath: getMcpClientConfigPath("cursor", homeDir) },
    { id: "claude-code", name: "Claude Code", configPath: getMcpClientConfigPath("claude-code", homeDir) },
  ];
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "EACCES" || code === "EPERM") {
      throw new McpConfigError(`没有权限读取 ${filePath}`, "EACCES");
    }
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) {
      throw new McpConfigError(
        `${filePath} 根节点不是 JSON 对象（得到 ${describeJsonRoot(parsed)}），已停止写入以免覆盖原文件。请改用手动复制 JSON。`,
        "JSON_INVALID"
      );
    }
    return parsed;
  } catch (err) {
    if (err instanceof McpConfigError) throw err;
    throw new McpConfigError(
      `${filePath} JSON 语法损坏，已停止写入以免覆盖原文件。请先修复或改用手动复制 JSON。`,
      "JSON_INVALID"
    );
  }
}

export async function probeMcpClients(options: McpClientConfigOptions = {}): Promise<{
  serveCommand: McpStdioServer;
  clients: McpClientProbe[];
}> {
  const homeDir = options.homeDir ?? os.homedir();
  const serveCommand = resolveServeCommand(options.serveCommand);
  const clients: McpClientProbe[] = [];
  for (const target of listMcpClientTargets(homeDir)) {
    let existing: Record<string, unknown> | null = null;
    let jsonInvalid = false;
    try {
      existing = await readJsonObject(target.configPath);
    } catch (err) {
      if (err instanceof McpConfigError && err.code === "JSON_INVALID") {
        jsonInvalid = true;
      } else {
        throw err;
      }
    }
    const servers = existing ? readMcpServers(existing) : {};
    const ours = servers[MCP_SERVER_KEY];
    const alreadyConfigured = sameServeEntry(ours, serveCommand);
    const otherServers = Object.keys(servers).filter((k) => k !== MCP_SERVER_KEY);
    const stale = Boolean(ours) && !alreadyConfigured && isStaleServeEntry(ours, serveCommand);
    let detectedHint = "未检测到配置文件";
    if (jsonInvalid) {
      detectedHint = "配置文件 JSON 损坏，写入已禁用，请修复或手动复制 JSON";
    } else if (existing) {
      detectedHint = alreadyConfigured
        ? "已接入（命令路径匹配）"
        : ours
          ? stale
            ? "已有条目但 CLI 路径失效，可增量更新"
            : "已有条目，可增量更新命令路径"
          : otherServers.length
            ? "已有其他 MCP 服务，将增量合并"
            : "配置文件为空，将写入本服务";
    } else {
      try {
        const parent = path.dirname(target.configPath);
        await fsp.access(parent);
        detectedHint = "客户端目录存在，尚未配置 MCP";
      } catch {
        detectedHint = "未检测到客户端目录，仍可创建配置文件";
      }
    }
    clients.push({
      id: target.id,
      name: target.name,
      configPath: target.configPath,
      configExists: existing !== null || jsonInvalid,
      alreadyConfigured,
      otherServers,
      stale,
      jsonInvalid,
      detectedHint,
    });
  }
  return { serveCommand, clients };
}

async function uniqueBackupPath(filePath: string, stamp: string): Promise<string> {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  let candidate = path.join(dir, `${base}.bak.${stamp}`);
  let n = 2;
  while (true) {
    try {
      await fsp.access(candidate);
      candidate = path.join(dir, `${base}.bak.${stamp}-${n}`);
      n += 1;
    } catch {
      return candidate;
    }
  }
}

async function backupFile(filePath: string, stamp: string): Promise<string> {
  const backupPath = await uniqueBackupPath(filePath, stamp);
  await fsp.copyFile(filePath, backupPath);
  return backupPath;
}

export async function installMcpClient(
  id: McpClientId,
  options: McpClientConfigOptions = {}
): Promise<McpInstallResult> {
  const homeDir = options.homeDir ?? os.homedir();
  const serveCommand = resolveServeCommand(options.serveCommand);
  const configPath = getMcpClientConfigPath(id, homeDir);
  const stamp = formatStamp(options.now ? options.now() : new Date());

  await fsp.mkdir(path.dirname(configPath), { recursive: true });
  let existing: Record<string, unknown> | null;
  try {
    existing = await readJsonObject(configPath);
  } catch (err) {
    if (err instanceof McpConfigError) throw err;
    throw err;
  }
  const root: Record<string, unknown> = existing ? { ...existing } : {};
  const servers = readMcpServers(root);
  const otherServers = Object.keys(servers).filter((k) => k !== MCP_SERVER_KEY);
  const ours = servers[MCP_SERVER_KEY];

  if (sameServeEntry(ours, serveCommand)) {
    return {
      id,
      configPath,
      backupPath: null,
      action: "unchanged",
      alreadyConfigured: true,
      otherServers,
    };
  }

  let backupPath: string | null = null;
  if (existing !== null) {
    backupPath = await backupFile(configPath, stamp);
  }

  const nextEntry: Record<string, unknown> = {
    ...(isRecord(ours) ? ours : {}),
    command: serveCommand.command,
    args: [...serveCommand.args],
  };
  if (serveCommand.env) nextEntry.env = serveCommand.env;
  servers[MCP_SERVER_KEY] = nextEntry;
  root.mcpServers = servers;

  const tmp = configPath + ".tmp." + stamp;
  try {
    await fsp.writeFile(tmp, JSON.stringify(root, null, 2) + "\n", "utf8");
    await fsp.rename(tmp, configPath);
  } catch (err) {
    await fsp.unlink(tmp).catch(() => undefined);
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") {
      throw new McpConfigError(`没有权限写入 ${configPath}`, "EACCES");
    }
    throw new McpConfigError(`写入 ${configPath} 失败: ${(err as Error).message}`, "WRITE_FAILED");
  }

  return {
    id,
    configPath,
    backupPath,
    action: existing === null ? "created" : "merged",
    alreadyConfigured: true,
    otherServers,
  };
}

export function getManualMcpSnippet(serveCommand?: McpStdioServer): string {
  const cmd = resolveServeCommand(serveCommand);
  return JSON.stringify(
    {
      mcpServers: {
        [MCP_SERVER_KEY]: {
          command: cmd.command,
          args: cmd.args,
        },
      },
    },
    null,
    2
  );
}

export async function testMcpClient(
  id: McpClientId,
  options: McpClientConfigOptions = {}
): Promise<{
  ok: boolean;
  configPath: string;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
}> {
  const homeDir = options.homeDir ?? os.homedir();
  const serveCommand = resolveServeCommand(options.serveCommand);
  const configPath = getMcpClientConfigPath(id, homeDir);
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
  let existing: Record<string, unknown> | null = null;
  try {
    existing = await readJsonObject(configPath);
    checks.push({
      name: "配置文件",
      ok: existing !== null,
      detail: existing ? configPath : "尚未创建",
    });
  } catch (err) {
    checks.push({
      name: "配置文件",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, configPath, checks };
  }
  const servers = existing ? readMcpServers(existing) : {};
  const ours = servers[MCP_SERVER_KEY];
  const configured = sameServeEntry(ours, serveCommand);
  checks.push({
    name: "app-services-manager 条目",
    ok: configured,
    detail: configured ? "命令路径匹配" : ours ? "条目存在但命令路径不一致" : "尚未写入本服务",
  });
  const cliPath = serveCommand.args[0] || "";
  let cliOk = false;
  try {
    cliOk = Boolean(cliPath) && fs.existsSync(cliPath);
  } catch {
    cliOk = false;
  }
  checks.push({
    name: "serve CLI",
    ok: cliOk,
    detail: cliOk ? cliPath : `找不到 ${cliPath || "cli.js"}`,
  });
  return { ok: checks.every((c) => c.ok), configPath, checks };
}
