import fsp from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MCP_SERVER_KEY = "app-services-manager";

const names = { cursor: "Cursor", "claude-code": "Claude Code", "claude-desktop": "Claude Desktop", codex: "Codex CLI", vscode: "VS Code", windsurf: "Windsurf", cline: "Cline" };
export type McpClientId = keyof typeof names;
export function isClient(value: unknown): value is McpClientId {
  return typeof value === "string" && Object.hasOwn(names, value);
}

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
  configPath?: string;
  serverName?: string;
  format?: "json" | "toml";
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

function readMcpServers(root: Record<string, unknown>, key = "mcpServers"): Record<string, unknown> {
  const servers = root[key];
  if (servers !== undefined && !isRecord(servers)) throw new McpConfigError("参数或配置格式无效", "JSON_INVALID");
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
  if (!got || !isRecord(existing)) return false;
  if (desired.env && !Object.entries(desired.env).every(([key,value]) => isRecord(existing.env) && existing.env[key] === value)) return false;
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
  const here = path.dirname(fileURLToPath(import.meta.url));
  const installed = path.resolve(here,"..","mcp-stdio.js");
  const entry = fs.existsSync(installed) ? installed : path.resolve(here,"../../dist/mcp-stdio.js");
  return {command: fs.realpathSync.native(process.execPath), args:[entry]};
}

export function getMcpClientConfigPath(id: McpClientId, homeDir = os.homedir()): string {
  const config = process.platform === "win32"
    ? (homeDir === os.homedir() && process.env.APPDATA || path.join(homeDir, "AppData", "Roaming"))
    : path.join(homeDir, process.platform === "darwin" ? "Library/Application Support" : ".config");
  const user = path.join(config, "Code", "User");
  return {
    cursor: path.join(homeDir, ".cursor", "mcp.json"),
    "claude-code": path.join(homeDir, ".claude.json"),
    "claude-desktop": path.join(config, "Claude", "claude_desktop_config.json"),
    codex: path.join(homeDir, ".codex", "config.toml"),
    vscode: path.join(user, "mcp.json"),
    windsurf: path.join(homeDir, ".codeium/windsurf/mcp_config.json"),
    cline: path.join(user, "globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json")
  }[id];
}
export function listMcpClientTargets(homeDir = os.homedir()) {
  return (Object.keys(names) as McpClientId[]).map(id => ({id, name: names[id], configPath: getMcpClientConfigPath(id, homeDir)}));
}

async function readJsonObject(filePath: string, toml = false): Promise<Record<string, unknown> | null> {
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
    const parsed = toml ? await readToml(raw) : JSON.parse(raw) as unknown;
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
      `${filePath} 配置语法损坏，已停止写入以免覆盖原文件。请先修复或改用手动复制 JSON。`,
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
      existing = await readJsonObject(target.configPath, target.id === "codex");
    } catch (err) {
      if (err instanceof McpConfigError && err.code === "JSON_INVALID") {
        jsonInvalid = true;
      } else {
        throw err;
      }
    }
    if (existing) {
      const section = existing[target.id === "codex" ? "mcp_servers" : target.id === "vscode" ? "servers" : "mcpServers"];
      if (section !== undefined && !isRecord(section)) jsonInvalid = true;
    }
    const servers = existing && !jsonInvalid ? readMcpServers(existing, target.id === "codex" ? "mcp_servers" : target.id === "vscode" ? "servers" : "mcpServers") : {};
    const ours = servers[MCP_SERVER_KEY];
    const alreadyConfigured = sameServeEntry(ours, serveCommand);
    const otherServers = Object.keys(servers).filter((k) => k !== MCP_SERVER_KEY);
    const stale = Boolean(ours) && !alreadyConfigured && isStaleServeEntry(ours, serveCommand);
    let detectedHint = "未检测到配置文件";
    if (jsonInvalid) {
      detectedHint = "配置文件格式损坏，写入已禁用，请修复或手动复制 JSON";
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

const pendingWrites = new Map<string,Promise<McpInstallResult>>();

export async function installMcpClient(id: McpClientId, options: McpClientConfigOptions = {}): Promise<McpInstallResult> {
  const configPath = path.resolve(options.configPath ?? getMcpClientConfigPath(id,options.homeDir));
  const key = process.platform === "win32" ? configPath.toLowerCase() : configPath;
  const previous = pendingWrites.get(key);
  const write = (previous ?? Promise.resolve()).catch(()=>undefined).then(()=>writeClientConfig(id,configPath,options));
  pendingWrites.set(key,write);
  try { return await write; }
  finally { if (pendingWrites.get(key) === write) pendingWrites.delete(key); }
}

async function writeClientConfig(id: McpClientId, configPath: string, options: McpClientConfigOptions): Promise<McpInstallResult> {
  const serveCommand = resolveServeCommand(options.serveCommand);
  const name = options.serverName ?? MCP_SERVER_KEY;
  const toml = options.format ? options.format === "toml" : configPath.endsWith(".toml");
  const key = toml ? "mcp_servers" : id === "vscode" ? "servers" : "mcpServers";
  const stamp = formatStamp(options.now ? options.now() : new Date());

  await fsp.mkdir(path.dirname(configPath), { recursive: true });
  const existing = await readJsonObject(configPath, toml);
  const root: Record<string, unknown> = existing ? { ...existing } : {};
  const servers = readMcpServers(root, key);
  const otherServers = Object.keys(servers).filter((k) => k !== name);
  const ours = servers[name];

  if (!/^[\w-]+$/.test(name) || ["__proto__", "constructor", "prototype"].includes(name)) throw new McpConfigError("无效的服务名称","WRITE_FAILED");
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
  if (serveCommand.env) nextEntry.env = { ...(isRecord(nextEntry.env) ? nextEntry.env : {}), ...serveCommand.env };
  servers[name] = nextEntry;
  root[key] = servers;

  const tmp = configPath + ".tmp." + stamp;
  try {
    await fsp.writeFile(tmp, toml ? await mergeToml(existing ? await fsp.readFile(configPath,"utf8") : "", name, {...serveCommand,...(serveCommand.env ? {env:nextEntry.env as Record<string,string>} : {})}) : JSON.stringify(root, null, 2) + "\n", { encoding:"utf8", flag:"wx", mode: existing ? (await fsp.stat(configPath)).mode : 0o600 });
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
    existing = await readJsonObject(configPath, id === "codex");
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
  const servers = existing ? readMcpServers(existing, id === "codex" ? "mcp_servers" : id === "vscode" ? "servers" : "mcpServers") : {};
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

async function readToml(raw: string) {
  const { parseTOML, getStaticTOMLValue } = await import("toml-eslint-parser");
  return getStaticTOMLValue(parseTOML(raw));
}
async function mergeToml(raw: string, name: string, cmd: McpStdioServer) {
  const { parseTOML } = await import("toml-eslint-parser");
  const table = parseTOML(raw).body[0].body.find(t => t.type === "TOMLTable" && JSON.stringify(t.resolvedKey) === JSON.stringify(["mcp_servers", name]));
  const fields = Object.entries(cmd).filter(([key]) => ["command","args","env"].includes(key)).map(([key,value]) => [key,key === "env"
    ? "{ " + Object.entries(value).map(([k,v]) => JSON.stringify(k)+" = "+JSON.stringify(v)).join(", ") + " }"
    : JSON.stringify(value)] as const);
  if (table?.type === "TOMLTable") {
    const edits: Array<[number, number, string]> = [];
    for (const [key, value] of fields) {
      const node = table.body.find(n => n.key.keys.length === 1 && raw.slice(...n.key.range).replace(/["']/g, "") === key);
      if (node) edits.push([...node.value.range, value]);
      else {
        const end = raw.indexOf("\n",table.range[1]);
        const pos = end < 0 ? raw.length : end + 1;
        edits.push([pos,pos,(end < 0 ? "\n" : "") + key + " = " + value + "\n"]);
      }
    }
    for (const [start,end,value] of edits.sort((a,b) => b[0]-a[0])) raw = raw.slice(0,start)+value+raw.slice(end);
  } else {
    raw += "\n[mcp_servers." + name + "]\n" + fields.map(([k,v]) => k + " = " + v).join("\n") + "\n";
  }
  parseTOML(raw);
  return raw;
}
