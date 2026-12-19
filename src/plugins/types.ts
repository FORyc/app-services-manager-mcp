import type { DiscoveredService, LogEntry, LogErrorGroup } from "../types.js";
import type { LanguageAdapter } from "../languages/types.js";

export type PluginCategory = "language" | "devtools" | "logs" | "env" | "mcp" | "custom";

export interface PluginConfigField {
  key: string;
  label: string;
  type: "string" | "number" | "boolean";
  defaultValue?: string | number | boolean;
  description?: string;
}

export type PluginHookName =
  | "beforeServiceStart"
  | "afterServiceStart"
  | "serviceReady"
  | "serviceStop"
  | "logError";

export type PluginHookHandler = (payload: Record<string, unknown>) => Promise<void> | void;

export interface PluginLogParser {
  id: string;
  matches?: (service: DiscoveredService) => boolean;
  parse: (entries: LogEntry[]) => LogErrorGroup[];
}

export interface PluginDebugProvider {
  id: string;
  name: string;
  languageId: string;
  capabilities: string[];
  description?: string;
}

export interface PluginEnvInstaller {
  id: string;
  kind: string;
  name: string;
  install: (version: string, targetDir: string) => Promise<{ installedPath: string }>;
}

export interface PluginMcpTool {
  name: string;
  description: string;
  /** Optional JSON-schema-like object or flat property map describing inputs */
  inputSchema?: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<unknown> | unknown;
}

export interface PluginLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface PluginContext {
  readonly stateDir: string;
  registerLanguageAdapter(adapter: LanguageAdapter): () => void;
  registerLogParser(parser: PluginLogParser): () => void;
  registerDebugProvider(provider: PluginDebugProvider): () => void;
  registerEnvInstaller(installer: PluginEnvInstaller): () => void;
  registerMcpTool(tool: PluginMcpTool): () => void;
  registerHook(hookName: PluginHookName, handler: PluginHookHandler): () => void;
  getConfig<T extends Record<string, unknown> = Record<string, unknown>>(): T;
  readonly logger: PluginLogger;
}

export interface AppPlugin {
  id: string;
  name: string;
  version: string;
  description: string;
  category: PluginCategory;
  builtin?: boolean;
  defaultEnabled?: boolean;
  configSchema?: PluginConfigField[];
  setup(ctx: PluginContext): Promise<void> | void;
  teardown?(ctx: PluginContext): Promise<void> | void;
}

export type PluginStatus = "enabled" | "disabled" | "error";

export interface PluginSummary {
  id: string;
  name: string;
  version: string;
  description: string;
  category: PluginCategory;
  builtin: boolean;
  source: "builtin" | "external";
  sourcePath?: string;
  enabled: boolean;
  status: PluginStatus;
  error?: string;
  configSchema: PluginConfigField[];
  config: Record<string, unknown>;
  counts: {
    languageAdapters: number;
    logParsers: number;
    debugProviders: number;
    envInstallers: number;
    mcpTools: number;
    hooks: number;
  };
}
