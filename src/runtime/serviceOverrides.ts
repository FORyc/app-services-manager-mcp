import fs from "node:fs/promises";
import path from "node:path";
import type { DiscoveredService, ServiceOverrideRecord, ServiceParamOverride } from "../types.js";
import { parseJvmArgs } from "./jvmArgs.js";

export const SERVICE_OVERRIDES_FILENAME = "service-overrides.json";

export function getServiceOverridesPath(stateDir: string): string {
  return path.join(stateDir, SERVICE_OVERRIDES_FILENAME);
}

export function overrideStorageKey(projectRoot: string, serviceName: string): string {
  return `${path.resolve(projectRoot)}::${serviceName}`;
}

export function isOverrideEmpty(ov: ServiceParamOverride | undefined | null): boolean {
  if (!ov) return true;
  if (typeof ov.port === "number" && Number.isFinite(ov.port)) return false;
  if (typeof ov.profile === "string" && ov.profile.trim()) return false;
  if (typeof ov.script === "string" && ov.script.trim()) return false;
  if (Array.isArray(ov.jvmArgs) && ov.jvmArgs.length > 0) return false;
  if (Array.isArray(ov.programArgs) && ov.programArgs.length > 0) return false;
  if (ov.env && Object.keys(ov.env).length > 0) return false;
  return true;
}

export function sanitizeOverride(input: ServiceParamOverride | undefined | null): ServiceParamOverride {
  const out: ServiceParamOverride = {};
  if (!input || typeof input !== "object") return out;
  if (typeof input.port === "number" && Number.isFinite(input.port) && input.port > 0 && input.port <= 65535) {
    out.port = Math.floor(input.port);
  }
  if (typeof input.profile === "string" && input.profile.trim()) out.profile = input.profile.trim();
  if (typeof input.script === "string" && input.script.trim()) out.script = input.script.trim();
  const rawJvm = (input as { jvmArgs?: unknown }).jvmArgs;
  if (typeof rawJvm === "string") {
    const parsed = parseJvmArgs(rawJvm);
    if (parsed.length > 0) out.jvmArgs = parsed;
  } else if (Array.isArray(rawJvm)) {
    const parsed = parseJvmArgs(input.jvmArgs);
    if (parsed.length > 0) out.jvmArgs = parsed;
  }
  if (Array.isArray(input.programArgs)) {
    out.programArgs = input.programArgs.map((a) => String(a)).filter((a) => a.length > 0);
  }
  if (input.env && typeof input.env === "object" && !Array.isArray(input.env)) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.env)) {
      const key = String(k).trim();
      if (!key) continue;
      env[key] = v == null ? "" : String(v);
    }
    if (Object.keys(env).length > 0) out.env = env;
  }
  return out;
}

/** Env values must never appear in logs — keys only. */
export function envKeysOnly(env?: Record<string, string>): string[] {
  return env ? Object.keys(env) : [];
}

export function redactEnvValues(env?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!env) return out;
  for (const k of Object.keys(env)) out[k] = "***";
  return out;
}

/**
 * Apply UI overlay on top of a discovered service.
 * Priority: UI override > .app-services-mcp.yaml > IDEA > scan defaults
 * (yaml/IDEA/scan are already merged into `service` by the scanner).
 */
export function applyServiceOverride(
  service: DiscoveredService,
  override?: ServiceParamOverride | null
): DiscoveredService {
  const ov = sanitizeOverride(override ?? undefined);
  if (isOverrideEmpty(ov)) return service;
  const next: DiscoveredService = { ...service };
  if (ov.port != null) {
    next.port = ov.port;
    const restJvm = (next.jvmArgs ?? []).filter((a) => !/^-Dserver\.port=/.test(a));
    next.jvmArgs = [...restJvm, `-Dserver.port=${ov.port}`];
    next.env = { ...(next.env ?? {}), SERVER_PORT: String(ov.port), PORT: String(ov.port) };
  }
  if (ov.profile) {
    next.defaultProfile = ov.profile;
    if (!next.profiles.includes(ov.profile)) next.profiles = [...next.profiles, ov.profile];
  }
  if (ov.script) {
    next.defaultScript = ov.script;
    if (next.scripts && !next.scripts.includes(ov.script)) next.scripts = [...next.scripts, ov.script];
  }
  if (ov.jvmArgs) {
    const portArg = ov.port != null ? `-Dserver.port=${ov.port}` : undefined;
    const filtered = ov.jvmArgs.filter((a) => !/^-Dserver\.port=/.test(a));
    next.jvmArgs = portArg ? [...filtered, portArg] : [...filtered];
  }
  if (ov.programArgs) next.programArgs = [...ov.programArgs];
  if (ov.env) next.env = { ...(next.env ?? {}), ...ov.env };
  return next;
}

interface OverridesFile {
  overrides?: ServiceOverrideRecord[];
}

export class ServiceOverrideStore {
  private cache: Map<string, ServiceOverrideRecord> | null = null;

  constructor(private readonly stateDir: string) {}

  public async get(projectRoot: string, serviceName: string): Promise<ServiceParamOverride | undefined> {
    const all = await this.loadMap();
    const rec = all.get(overrideStorageKey(projectRoot, serviceName));
    if (!rec) return undefined;
    const { projectRoot: _p, serviceName: _n, ...ov } = rec;
    return isOverrideEmpty(ov) ? undefined : ov;
  }

  public async has(projectRoot: string, serviceName: string): Promise<boolean> {
    return !isOverrideEmpty(await this.get(projectRoot, serviceName));
  }

  public async set(
    projectRoot: string,
    serviceName: string,
    patch: ServiceParamOverride
  ): Promise<ServiceParamOverride> {
    const sanitized = sanitizeOverride(patch);
    const all = await this.loadMap();
    const key = overrideStorageKey(projectRoot, serviceName);
    if (isOverrideEmpty(sanitized)) {
      all.delete(key);
    } else {
      all.set(key, {
        projectRoot: path.resolve(projectRoot),
        serviceName,
        ...sanitized,
      });
    }
    await this.persist(all);
    return sanitized;
  }

  public async clear(projectRoot: string, serviceName: string): Promise<void> {
    const all = await this.loadMap();
    all.delete(overrideStorageKey(projectRoot, serviceName));
    await this.persist(all);
  }

  private async loadMap(): Promise<Map<string, ServiceOverrideRecord>> {
    if (this.cache) return this.cache;
    const map = new Map<string, ServiceOverrideRecord>();
    try {
      const raw = await fs.readFile(getServiceOverridesPath(this.stateDir), "utf8");
      const parsed = JSON.parse(raw) as OverridesFile;
      if (parsed && Array.isArray(parsed.overrides)) {
        for (const rec of parsed.overrides) {
          if (!rec || typeof rec.projectRoot !== "string" || typeof rec.serviceName !== "string") continue;
          const sanitized = sanitizeOverride(rec);
          if (isOverrideEmpty(sanitized)) continue;
          map.set(overrideStorageKey(rec.projectRoot, rec.serviceName), {
            projectRoot: path.resolve(rec.projectRoot),
            serviceName: rec.serviceName,
            ...sanitized,
          });
        }
      }
    } catch {
      // missing or invalid -> empty
    }
    this.cache = map;
    return map;
  }

  private async persist(map: Map<string, ServiceOverrideRecord>): Promise<void> {
    this.cache = map;
    const file = getServiceOverridesPath(this.stateDir);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const payload: OverridesFile = { overrides: [...map.values()] };
    const tmp = file + "." + process.pid + ".tmp";
    await fs.writeFile(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
    await fs.rename(tmp, file);
  }
}
