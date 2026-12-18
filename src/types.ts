export type BuildTool = "maven" | "gradle" | "custom";

export type ServiceStatus =
  | "stopped"
  | "starting"
  | "running"
  | "failed"
  | "external_running";

export type LogLevel = "ERROR" | "WARN" | "INFO" | "DEBUG" | "TRACE" | "UNKNOWN";

export type LogStream = "stdout" | "stderr";

export type LogPhase = "startup" | "runtime";

export interface LogEntry {
  timestamp: string;
  stream: LogStream;
  level: LogLevel;
  phase: LogPhase;
  message: string;
}

export interface ReadinessConfig {
  logPattern?: string;
  healthUrl?: string;
  timeoutMs?: number;
}

export interface ServiceConfigOverride {
  name?: string;
  modulePath?: string;
  defaultProfile?: string;
  port?: number;
  managementPort?: number;
  actuatorBasePath?: string;
  jvmArgs?: string[];
  env?: Record<string, string>;
  readiness?: ReadinessConfig;
  dependsOn?: string[];
  command?: string | string[];
}

export interface ProjectConfigFile {
  services?: Record<string, ServiceConfigOverride> | Array<ServiceConfigOverride & { name: string }>;
  groups?: Record<string, string[]>;
}

export interface DiscoveredService {
  /** Logical service name (unique within projectRoot) */
  name: string;
  /** Absolute normalized path to project root */
  projectRoot: string;
  /** Relative path from projectRoot to module directory ("." for single-module root) */
  modulePath: string;
  /** Absolute path to module directory */
  moduleDir: string;
  buildTool: BuildTool;
  port: number;
  managementPort?: number;
  actuatorBasePath: string;
  profiles: string[];
  defaultProfile?: string;
  mainClass?: string;
  jvmArgs?: string[];
  env?: Record<string, string>;
  readiness?: ReadinessConfig;
  dependsOn?: string[];
  command?: string | string[];
}

export interface ExternalProcessInfo {
  pid?: number;
  port: number;
  mainClass?: string;
  source: "port" | "jps" | "port+jps";
}

export interface ServiceRuntimeInfo {
  name: string;
  projectRoot: string;
  modulePath: string;
  buildTool: BuildTool;
  port: number;
  managementPort?: number;
  actuatorBasePath: string;
  profiles: string[];
  activeProfile?: string;
  mainClass?: string;
  status: ServiceStatus;
  pid?: number;
  debugPort?: number;
  startedAt?: string;
  uptimeSeconds?: number;
  lastError?: string;
  externalProcess?: ExternalProcessInfo;
  dependsOn?: string[];
}

export interface StartServiceOptions {
  projectRoot: string;
  serviceName: string;
  profile?: string;
  debug?: boolean;
  debugPort?: number;
  buildUpstream?: boolean;
  jvmArgs?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
  waitForReady?: boolean;
}

export interface StartServiceResult {
  service: ServiceRuntimeInfo;
  ready: boolean;
  startupDurationMs?: number;
  message: string;
  recentErrorLogs?: string[];
}

export interface StopServiceResult {
  serviceName: string;
  projectRoot: string;
  stopped: boolean;
  previousStatus: ServiceStatus;
  message: string;
}

export interface LogQueryOptions {
  projectRoot: string;
  serviceName: string;
  lines?: number;
  level?: LogLevel;
  keyword?: string;
  startupOnly?: boolean;
}

export interface LogQueryResult {
  serviceName: string;
  projectRoot: string;
  totalBuffered: number;
  matchedCount: number;
  entries: LogEntry[];
}

export interface HealthCheckResult {
  serviceName: string;
  projectRoot: string;
  status: ServiceStatus;
  pid?: number;
  processAlive: boolean;
  port: number;
  portListening: boolean;
  actuatorUrl: string;
  actuatorReachable: boolean;
  actuatorStatus?: string;
  actuatorBody?: unknown;
  checkedAt: string;
}

export interface DaemonStateFile {
  pid: number;
  port: number;
  host: string;
  startedAt: string;
  version: string;
}
