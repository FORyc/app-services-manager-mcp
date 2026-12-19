import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { LanguageAdapterRegistry } from "../languages/registry.js";
import type { LanguageAdapter } from "../languages/types.js";
import type { SystemLogger } from "../runtime/systemLogger.js";
import type {
  AppPlugin,
  PluginContext,
  PluginDebugProvider,
  PluginEnvInstaller,
  PluginHookHandler,
  PluginHookName,
  PluginLogger,
  PluginLogParser,
  PluginMcpTool,
  PluginSummary,
} from "./types.js";

interface PersistedPluginState {
  enabled: Record<string, boolean>;
  configs: Record<string, Record<string, unknown>>;
}

interface ManagedPluginRecord {
  plugin: AppPlugin;
  source: "builtin" | "external";
  sourcePath?: string;
  enabled: boolean;
  active: boolean;
  error?: string;
  disposers: Array<() => void>;
  counts: {
    languageAdapters: number;
    logParsers: number;
    debugProviders: number;
    envInstallers: number;
    mcpTools: number;
    hooks: number;
  };
  ctx?: PluginContext;
}

export interface PluginManagerOptions {
  stateDir: string;
  languageRegistry?: LanguageAdapterRegistry;
  systemLogger?: SystemLogger;
  persist?: boolean;
  pluginsDir?: string;
}

function emptyCounts() {
  return {
    languageAdapters: 0,
    logParsers: 0,
    debugProviders: 0,
    envInstallers: 0,
    mcpTools: 0,
    hooks: 0,
  };
}

function isValidPlugin(obj: unknown): obj is AppPlugin {
  if (!obj || typeof obj !== "object") return false;
  const p = obj as Partial<AppPlugin>;
  return (
    typeof p.id === "string" &&
    p.id.trim().length > 0 &&
    typeof p.name === "string" &&
    typeof p.version === "string" &&
    typeof p.setup === "function"
  );
}

export class PluginManager {
  public readonly stateDir: string;
  public readonly pluginsDir: string;
  public readonly languageRegistry: LanguageAdapterRegistry;
  private readonly configPath: string;
  private readonly persist: boolean;
  private readonly systemLogger?: SystemLogger;

  private stateLoaded = false;
  private persistedState: PersistedPluginState = { enabled: {}, configs: {} };

  private readonly records = new Map<string, ManagedPluginRecord>();
  private readonly logParsers = new Map<string, PluginLogParser>();
  private readonly debugProviders = new Map<string, PluginDebugProvider>();
  private readonly envInstallers = new Map<string, PluginEnvInstaller>();
  private readonly mcpTools = new Map<string, PluginMcpTool>();
  private readonly hooks = new Map<PluginHookName, Set<PluginHookHandler>>();
  private readonly toolsChangedListeners = new Set<() => void>();

  constructor(options: PluginManagerOptions) {
    this.stateDir = path.resolve(options.stateDir);
    this.pluginsDir = path.resolve(options.pluginsDir ?? path.join(this.stateDir, "plugins"));
    this.configPath = path.join(this.stateDir, "plugins.json");
    this.languageRegistry = options.languageRegistry ?? new LanguageAdapterRegistry();
    this.systemLogger = options.systemLogger;
    this.persist = options.persist ?? true;
  }

  public async loadState(): Promise<void> {
    if (this.stateLoaded) return;
    this.stateLoaded = true;
    if (!this.persist) return;
    try {
      const raw = await fsp.readFile(this.configPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedPluginState>;
      this.persistedState = {
        enabled: parsed?.enabled && typeof parsed.enabled === "object" ? { ...parsed.enabled } : {},
        configs: parsed?.configs && typeof parsed.configs === "object" ? { ...parsed.configs } : {},
      };
    } catch {
      this.persistedState = { enabled: {}, configs: {} };
    }
  }

  private async saveState(): Promise<void> {
    if (!this.persist) return;
    await fsp.mkdir(path.dirname(this.configPath), { recursive: true });
    await fsp.writeFile(this.configPath, JSON.stringify(this.persistedState, null, 2) + "\n", "utf8");
  }

  private resolvePluginConfig(plugin: AppPlugin): Record<string, unknown> {
    const merged: Record<string, unknown> = {};
    for (const field of plugin.configSchema ?? []) {
      if (field.defaultValue !== undefined) {
        merged[field.key] = field.defaultValue;
      }
    }
    const saved = this.persistedState.configs[plugin.id];
    if (saved && typeof saved === "object") {
      Object.assign(merged, saved);
    }
    return merged;
  }

  private createPluginContext(record: ManagedPluginRecord): PluginContext {
    const pluginId = record.plugin.id;
    const logger: PluginLogger = {
      info: (msg, meta) =>
        this.systemLogger?.info("runtime", `plugin.${pluginId}`, msg, meta),
      warn: (msg, meta) =>
        this.systemLogger?.warn("runtime", `plugin.${pluginId}`, msg, meta),
      error: (msg, meta) =>
        this.systemLogger?.error("runtime", `plugin.${pluginId}`, msg, undefined, meta),
    };

    return {
      stateDir: this.stateDir,
      registerLanguageAdapter: (adapter: LanguageAdapter) => {
        this.languageRegistry.register(adapter, { replace: true });
        record.counts.languageAdapters++;
        const dispose = () => {
          this.languageRegistry.unregister(adapter.id);
        };
        record.disposers.push(dispose);
        return dispose;
      },
      registerLogParser: (parser: PluginLogParser) => {
        const key = `${pluginId}::${parser.id}`;
        this.logParsers.set(key, parser);
        record.counts.logParsers++;
        const dispose = () => {
          this.logParsers.delete(key);
        };
        record.disposers.push(dispose);
        return dispose;
      },
      registerDebugProvider: (provider: PluginDebugProvider) => {
        const key = `${pluginId}::${provider.id}`;
        this.debugProviders.set(key, provider);
        record.counts.debugProviders++;
        const dispose = () => {
          this.debugProviders.delete(key);
        };
        record.disposers.push(dispose);
        return dispose;
      },
      registerEnvInstaller: (installer: PluginEnvInstaller) => {
        const key = `${pluginId}::${installer.id}`;
        this.envInstallers.set(key, installer);
        record.counts.envInstallers++;
        const dispose = () => {
          this.envInstallers.delete(key);
        };
        record.disposers.push(dispose);
        return dispose;
      },
      registerMcpTool: (tool: PluginMcpTool) => {
        this.mcpTools.set(tool.name, tool);
        record.counts.mcpTools++;
        this.notifyToolsChanged();
        const dispose = () => {
          if (this.mcpTools.get(tool.name) === tool) {
            this.mcpTools.delete(tool.name);
            this.notifyToolsChanged();
          }
        };
        record.disposers.push(dispose);
        return dispose;
      },
      registerHook: (hookName: PluginHookName, handler: PluginHookHandler) => {
        let set = this.hooks.get(hookName);
        if (!set) {
          set = new Set();
          this.hooks.set(hookName, set);
        }
        set.add(handler);
        record.counts.hooks++;
        const dispose = () => {
          this.hooks.get(hookName)?.delete(handler);
        };
        record.disposers.push(dispose);
        return dispose;
      },
      getConfig: <T extends Record<string, unknown> = Record<string, unknown>>(): T =>
        this.resolvePluginConfig(record.plugin) as T,
      logger,
    };
  }

  private async activateRecord(record: ManagedPluginRecord): Promise<void> {
    if (record.active) return;
    record.error = undefined;
    record.disposers = [];
    record.counts = emptyCounts();
    const ctx = this.createPluginContext(record);
    record.ctx = ctx;
    try {
      await record.plugin.setup(ctx);
      record.active = true;
    } catch (err) {
      // Roll back partial registrations on setup failure
      for (const dispose of record.disposers.splice(0)) {
        try {
          dispose();
        } catch {
          // ignore
        }
      }
      record.counts = emptyCounts();
      record.active = false;
      record.error = err instanceof Error ? err.message : String(err);
      this.systemLogger?.error(
        "runtime",
        "plugin.setup_failed",
        `Plugin "${record.plugin.id}" failed during setup: ${record.error}`
      );
    }
  }

  private async deactivateRecord(record: ManagedPluginRecord): Promise<void> {
    if (!record.active && record.disposers.length === 0) return;
    try {
      if (record.active && record.plugin.teardown && record.ctx) {
        await record.plugin.teardown(record.ctx);
      }
    } catch (err) {
      this.systemLogger?.warn(
        "runtime",
        "plugin.teardown_failed",
        `Plugin "${record.plugin.id}" teardown warning: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    for (const dispose of record.disposers.splice(0)) {
      try {
        dispose();
      } catch {
        // ignore
      }
    }
    record.counts = emptyCounts();
    record.active = false;
    record.ctx = undefined;
  }

  public async register(
    plugin: AppPlugin,
    meta?: { source?: "builtin" | "external"; sourcePath?: string }
  ): Promise<PluginSummary> {
    await this.loadState();
    const existing = this.records.get(plugin.id);
    if (existing) {
      await this.deactivateRecord(existing);
    }

    const persistedEnabled = this.persistedState.enabled[plugin.id];
    const enabled =
      persistedEnabled !== undefined ? persistedEnabled : plugin.defaultEnabled !== false;

    const record: ManagedPluginRecord = {
      plugin,
      source: meta?.source ?? (plugin.builtin ? "builtin" : "external"),
      sourcePath: meta?.sourcePath,
      enabled,
      active: false,
      disposers: [],
      counts: emptyCounts(),
    };
    this.records.set(plugin.id, record);

    if (enabled) {
      await this.activateRecord(record);
    }

    return this.toSummary(record);
  }

  public async enable(id: string): Promise<PluginSummary> {
    return this.toggle(id, true);
  }

  public async disable(id: string): Promise<PluginSummary> {
    return this.toggle(id, false);
  }

  public async toggle(id: string, enabled: boolean): Promise<PluginSummary> {
    await this.loadState();
    const record = this.records.get(id);
    if (!record) {
      throw new Error(`Plugin "${id}" is not registered.`);
    }
    record.enabled = enabled;
    this.persistedState.enabled[id] = enabled;
    await this.saveState();

    if (enabled) {
      await this.activateRecord(record);
    } else {
      record.error = undefined;
      await this.deactivateRecord(record);
    }
    return this.toSummary(record);
  }

  public async updateConfig(id: string, patch: Record<string, unknown>): Promise<PluginSummary> {
    await this.loadState();
    const record = this.records.get(id);
    if (!record) {
      throw new Error(`Plugin "${id}" is not registered.`);
    }
    const prev = this.persistedState.configs[id] ?? {};
    const next: Record<string, unknown> = { ...prev };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      // Coerce according to configSchema if declared
      const schemaField = record.plugin.configSchema?.find((f) => f.key === k);
      if (schemaField?.type === "number") {
        const num = Number(v);
        if (Number.isFinite(num)) next[k] = num;
      } else if (schemaField?.type === "boolean") {
        next[k] = Boolean(v);
      } else {
        next[k] = v;
      }
    }
    this.persistedState.configs[id] = next;
    await this.saveState();

    // Reload plugin so new config takes effect immediately
    if (record.enabled) {
      await this.deactivateRecord(record);
      await this.activateRecord(record);
    }
    return this.toSummary(record);
  }

  /**
   * Scan <stateDir>/plugins/ (or custom dir) for external .mjs/.js plugins or plugin folders.
   * Each plugin is imported with full error isolation so a broken plugin never crashes Daemon.
   */
  public async loadExternalPlugins(dir = this.pluginsDir): Promise<PluginSummary[]> {
    await this.loadState();

    // Deactivate previously loaded external plugins before rescanning
    for (const [id, rec] of Array.from(this.records.entries())) {
      if (rec.source === "external") {
        await this.deactivateRecord(rec);
        this.records.delete(id);
      }
    }

    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }

    const candidates: Array<{ fallbackId: string; entryPath: string }> = [];
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if (e.isFile() && /.(mjs|js)$/i.test(e.name)) {
        candidates.push({
          fallbackId: e.name.replace(/.(mjs|js)$/i, ""),
          entryPath: full,
        });
      } else if (e.isDirectory()) {
        // Check package.json main, then index.mjs, then index.js
        let entryPath: string | undefined;
        const pkgPath = path.join(full, "package.json");
        try {
          const pkg = JSON.parse(await fsp.readFile(pkgPath, "utf8")) as { main?: string };
          if (pkg.main) {
            const p = path.resolve(full, pkg.main);
            await fsp.access(p);
            entryPath = p;
          }
        } catch {
          // ignore
        }
        if (!entryPath) {
          for (const fname of ["index.mjs", "index.js"]) {
            const p = path.join(full, fname);
            try {
              await fsp.access(p);
              entryPath = p;
              break;
            } catch {
              // continue
            }
          }
        }
        if (entryPath) {
          candidates.push({ fallbackId: e.name, entryPath });
        }
      }
    }

    const loaded: PluginSummary[] = [];
    for (const cand of candidates) {
      try {
        const stat = await fsp.stat(cand.entryPath);
        const url = `${pathToFileURL(cand.entryPath).href}?t=${Math.floor(stat.mtimeMs)}`;
        const mod = (await import(url)) as { default?: unknown; plugin?: unknown };
        const exported = mod.default ?? mod.plugin;
        if (!isValidPlugin(exported)) {
          throw new Error(
            "Invalid plugin export: expected default or named 'plugin' object with { id, name, version, setup() }"
          );
        }
        const summary = await this.register(
          { ...exported, builtin: false, category: exported.category ?? "custom", description: exported.description ?? "" },
          { source: "external", sourcePath: cand.entryPath }
        );
        loaded.push(summary);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const errId = `external:${cand.fallbackId}`;
        const failedRecord: ManagedPluginRecord = {
          plugin: {
            id: errId,
            name: cand.fallbackId,
            version: "0.0.0",
            description: `Failed to load plugin from ${cand.entryPath}`,
            category: "custom",
            builtin: false,
            setup: () => {},
          },
          source: "external",
          sourcePath: cand.entryPath,
          enabled: false,
          active: false,
          error: errMsg,
          disposers: [],
          counts: emptyCounts(),
        };
        this.records.set(errId, failedRecord);
        this.systemLogger?.error(
          "runtime",
          "plugin.load_failed",
          `Failed to load external plugin "${cand.entryPath}": ${errMsg}`
        );
        loaded.push(this.toSummary(failedRecord));
      }
    }

    return loaded;
  }

  private toSummary(record: ManagedPluginRecord): PluginSummary {
    const status = record.error ? "error" : record.enabled && record.active ? "enabled" : "disabled";
    return {
      id: record.plugin.id,
      name: record.plugin.name,
      version: record.plugin.version,
      description: record.plugin.description,
      category: record.plugin.category,
      builtin: Boolean(record.plugin.builtin),
      source: record.source,
      ...(record.sourcePath ? { sourcePath: record.sourcePath } : {}),
      enabled: record.enabled,
      status,
      ...(record.error ? { error: record.error } : {}),
      configSchema: record.plugin.configSchema ?? [],
      config: this.resolvePluginConfig(record.plugin),
      counts: { ...record.counts },
    };
  }

  public list(): PluginSummary[] {
    return Array.from(this.records.values())
      .map((r) => this.toSummary(r))
      .sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.id.localeCompare(b.id));
  }

  public get(id: string): PluginSummary | undefined {
    const rec = this.records.get(id);
    return rec ? this.toSummary(rec) : undefined;
  }

  public onToolsChanged(listener: () => void): () => void {
    this.toolsChangedListeners.add(listener);
    return () => {
      this.toolsChangedListeners.delete(listener);
    };
  }

  private notifyToolsChanged(): void {
    for (const fn of Array.from(this.toolsChangedListeners)) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  public getMcpTools(): PluginMcpTool[] {
    return Array.from(this.mcpTools.values());
  }

  public getLogParsers(): PluginLogParser[] {
    return Array.from(this.logParsers.values());
  }

  public getDebugProviders(): PluginDebugProvider[] {
    return Array.from(this.debugProviders.values());
  }

  public getEnvInstallers(): PluginEnvInstaller[] {
    return Array.from(this.envInstallers.values());
  }

  public async emitHook(hookName: PluginHookName, payload: Record<string, unknown>): Promise<void> {
    const handlers = this.hooks.get(hookName);
    if (!handlers || handlers.size === 0) return;
    for (const handler of Array.from(handlers)) {
      try {
        await handler(payload);
      } catch (err) {
        this.systemLogger?.warn(
          "runtime",
          `plugin.hook_error.${hookName}`,
          `Plugin hook "${hookName}" threw: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  public async shutdownAll(): Promise<void> {
    for (const rec of this.records.values()) {
      await this.deactivateRecord(rec);
    }
  }
}
