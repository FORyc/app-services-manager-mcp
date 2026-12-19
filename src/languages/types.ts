import type {
  BuildTool,
  DiscoveredService,
  LogEntry,
  LogErrorGroup,
  ProjectEnvDiagnostic,
  RuntimeOverride,
  ServiceKind,
} from "../types.js";
import type { EffectiveServiceEnv, EnvManager } from "../runtime/envManager.js";

export interface LanguageCapabilities {
  /** Supports on-demand runtime debugging (e.g. JDWP / Arthas / debugpy / delve) */
  debug: boolean;
  /** Supports incremental fast compilation */
  fastCompile: boolean;
  /** Supports runtime hot-reload / HMR / HotSwap */
  hotReload: boolean;
  /** Supports pre-start upstream multi-module build */
  upstreamBuild: boolean;
  /** Supports one-click managed runtime installation */
  managedRuntimeInstall: boolean;
}

export interface DependencyConfigFieldSpec {
  /** Key in RuntimeOverride / env-config.json (or language-specific key) */
  key: keyof RuntimeOverride | string;
  /** Display label shown in Desktop UI / docs */
  label: string;
  /** Input mode for UI picker */
  kind: "file" | "dir" | "version" | "select";
  /** Allowed file extensions when kind === "file" (e.g. [".xml"]) */
  extensions?: string[];
  placeholder?: string;
  description?: string;
}

export interface LanguageAdapterMetadata {
  id: string;
  displayName: string;
  kind: ServiceKind | string;
  priority: number;
  supportedBuildTools: Array<BuildTool | string>;
  capabilities: LanguageCapabilities;
  dependencyConfigFields: DependencyConfigFieldSpec[];
}

export interface DiscoveryContext {
  projectRoot: string;
}

export interface LaunchSpec {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  shell?: boolean;
}

export interface LaunchBuildOptions {
  profile?: string;
  debugPort?: number;
  effectiveEnv?: EffectiveServiceEnv;
}

export interface ReadinessMatch {
  ready: boolean;
  /** Dynamically extracted listening port if present in the log line */
  port?: number;
  reason?: string;
}

export interface DefaultHealthCheckStrategy {
  type: "http" | "tcp";
  path?: string;
  expectedStatuses?: number[];
}

/**
 * Standard Language Adapter contract for App Services Manager MCP.
 * Implementing and registering this interface integrates a new language/runtime into
 * project discovery, environment diagnostics, lifecycle launch/readiness/health,
 * log error aggregation, Desktop UI, and MCP tools.
 */
export interface LanguageAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly kind: ServiceKind | string;
  /** Lower numbers run first during discovery and matching */
  readonly priority: number;
  readonly supportedBuildTools: Array<BuildTool | string>;
  readonly capabilities: LanguageCapabilities;
  readonly dependencyConfigFields: DependencyConfigFieldSpec[];

  /** 1. Determine whether this adapter owns a discovered service */
  matchesService(service: DiscoveredService): boolean;

  /** 2. Discover runnable services under projectRoot */
  discover(ctx: DiscoveryContext): Promise<DiscoveredService[]> | DiscoveredService[];

  /** 3. Optional environment diagnostics & runtime env resolution hooks */
  checkEnvironment?(
    envManager: EnvManager,
    projectRoot: string,
    projectName: string,
    services: DiscoveredService[]
  ): Promise<ProjectEnvDiagnostic>;

  resolveRuntimeEnv?(
    envManager: EnvManager,
    service: DiscoveredService
  ): Promise<EffectiveServiceEnv>;

  /** 4. Optional dependency config injection & pre-start upstream build command */
  applyDependencyConfig?(spec: LaunchSpec, effectiveEnv?: EffectiveServiceEnv): LaunchSpec;

  buildUpstreamCommand?(
    service: DiscoveredService,
    effectiveEnv?: EffectiveServiceEnv
  ): Promise<LaunchSpec | null> | LaunchSpec | null;

  /** 5. Lifecycle: launch spec, readiness detection, and default health check */
  buildLaunchSpec?(
    service: DiscoveredService,
    options: LaunchBuildOptions
  ): Promise<LaunchSpec> | LaunchSpec;

  detectReadiness(service: DiscoveredService, line: string): ReadinessMatch;

  getDefaultHealthCheck(service: DiscoveredService): DefaultHealthCheckStrategy;

  /** 6. Log & exception stack-trace aggregation */
  extractLogErrors(entries: LogEntry[]): LogErrorGroup[];
}
