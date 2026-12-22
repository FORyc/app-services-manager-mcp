import type { DiscoveredService, LogEntry, LogErrorGroup } from "../types.js";
import { parseLogErrorGroups } from "../runtime/errorParser.js";
import type {
  DiscoveryContext,
  LanguageAdapter,
  LanguageAdapterMetadata,
  ReadinessMatch,
} from "./types.js";
import { JavaLanguageAdapter } from "./adapters/javaAdapter.js";
import { FrontendLanguageAdapter } from "./adapters/frontendAdapter.js";
import { PythonLanguageAdapter } from "./adapters/pythonAdapter.js";
import { GoLanguageAdapter } from "./adapters/goAdapter.js";

export class LanguageAdapterRegistry {
  private readonly adapters = new Map<string, LanguageAdapter>();

  public register(adapter: LanguageAdapter, options?: { replace?: boolean }): this {
    if (this.adapters.has(adapter.id) && !options?.replace) {
      return this;
    }
    this.adapters.set(adapter.id, adapter);
    return this;
  }

  public unregister(id: string): boolean {
    return this.adapters.delete(id);
  }

  public get(id: string): LanguageAdapter | undefined {
    return this.adapters.get(id);
  }

  public list(): LanguageAdapter[] {
    return Array.from(this.adapters.values()).sort(
      (a, b) => a.priority - b.priority || a.id.localeCompare(b.id)
    );
  }

  public listMetadata(): LanguageAdapterMetadata[] {
    return this.list().map((a) => ({
      id: a.id,
      displayName: a.displayName,
      kind: a.kind,
      priority: a.priority,
      supportedBuildTools: [...a.supportedBuildTools],
      capabilities: { ...a.capabilities },
      dependencyConfigFields: a.dependencyConfigFields.map((f) => ({
        ...f,
        ...(f.extensions ? { extensions: [...f.extensions] } : {}),
      })),
    }));
  }

  public findForService(service: DiscoveredService): LanguageAdapter | undefined {
    for (const adapter of this.list()) {
      if (adapter.matchesService(service)) {
        return adapter;
      }
    }
    return undefined;
  }

  /**
   * Run all registered language adapters in priority order and deduplicate colliding service names.
   */
  public async discoverAll(ctx: DiscoveryContext): Promise<DiscoveredService[]> {
    const seenNames = new Set<string>();
    const results: DiscoveredService[] = [];

    for (const adapter of this.list()) {
      const discovered = await adapter.discover(ctx);
      for (const svc of discovered) {
        const copy: DiscoveredService = { ...svc };
        if (seenNames.has(copy.name)) {
          let candidate = `${copy.name}-${adapter.id}`;
          let suffix = 2;
          while (seenNames.has(candidate)) {
            candidate = `${copy.name}-${adapter.id}-${suffix++}`;
          }
          copy.name = candidate;
        }
        seenNames.add(copy.name);
        results.push(copy);
      }
    }

    return results;
  }

  public detectReadiness(service: DiscoveredService, line: string): ReadinessMatch {
    const adapter = this.findForService(service);
    if (adapter) {
      return adapter.detectReadiness(service, line);
    }
    return { ready: false };
  }

  public extractErrors(service: DiscoveredService | undefined, entries: LogEntry[]): LogErrorGroup[] {
    const adapter = service ? this.findForService(service) : undefined;
    if (adapter) {
      return adapter.extractLogErrors(entries);
    }
    return parseLogErrorGroups(entries);
  }
}

export function createDefaultLanguageRegistry(): LanguageAdapterRegistry {
  return new LanguageAdapterRegistry()
    .register(new JavaLanguageAdapter())
    .register(new FrontendLanguageAdapter())
    .register(new PythonLanguageAdapter())
    .register(new GoLanguageAdapter());
}

export const defaultLanguageRegistry = createDefaultLanguageRegistry();
