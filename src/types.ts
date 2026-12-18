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
  programArgs?: string[];
  workingDirectory?: string;
  env?: Record<string, string>;
  readiness?: ReadinessConfig;
  dependsOn?: string[];
  command?: string | string[];
  configSource?: "idea" | "scan" | "spring-mcp-yaml";
  ideaConfigName?: string;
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
  programArgs?: string[];
  workingDirectory?: string;
  env?: Record<string, string>;
  readiness?: ReadinessConfig;
  dependsOn?: string[];
  command?: string | string[];
  configSource?: "idea" | "scan" | "spring-mcp-yaml";
  ideaConfigName?: string;
}

export interface ExternalProcessInfo {
  pid?: number;
  port: number;
  mainClass?: string;
  source: "port" | "jps" | "port+jps";
}

export interface ServiceRuntimeInfo {
  name: string;
  /** Unique display/lookup name of the owning project (alias or auto-disambiguated folder name) */
  projectName: string;
  /** Composite identity "${projectName}/${name}" — unique across all registered projects */
  serviceId: string;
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
  configSource?: "idea" | "scan" | "spring-mcp-yaml";
  ideaConfigName?: string;
  jvmArgs?: string[];
  programArgs?: string[];
  envKeys?: string[];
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
  projectName?: string;
  serviceId?: string;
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
  projectName?: string;
  serviceId?: string;
  projectRoot: string;
  totalBuffered: number;
  matchedCount: number;
  entries: LogEntry[];
}

export interface HealthCheckResult {
  serviceName: string;
  projectName?: string;
  serviceId?: string;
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

export interface RegisteredProject {
  path: string;
  addedAt: string;
  alias?: string;
}

export interface ProjectRegistryFile {
  projects: RegisteredProject[];
}

export interface ProjectSummary {
  path: string;
  projectRoot: string;
  alias?: string;
  /** Unique project name (alias or auto-disambiguated folder basename) */
  projectName: string;
  name: string;
  addedAt: string;
  totalServices: number;
  running: number;
  starting: number;
  stopped: number;
  failed: number;
  externalRunning: number;
  buildTools: BuildTool[];
}

export interface BrowseEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  hasPomXml: boolean;
  hasGradle: boolean;
  hasSpringMcpConfig: boolean;
  hasIdea: boolean;
}

export interface BrowseResult {
  currentPath: string;
  parentPath: string | null;
  entries: BrowseEntry[];
  roots?: string[];
}

export interface PickFolderResult {
  path?: string;
  canceled?: boolean;
  error?: string;
}

export interface DaemonStats {
  pid: number;
  port: number;
  host: string;
  version: string;
  uptimeSec: number;
  memoryRssMB: number;
  heapUsedMB: number;
  projectCount: number;
  serviceCounts: {
    total: number;
    running: number;
    starting: number;
    stopped: number;
    failed: number;
    externalRunning: number;
  };
}

export type DaemonEvent =
  | { type: "projects_changed"; timestamp: string; projects: string[] }
  | {
      type: "service_status";
      timestamp: string;
      projectRoot: string;
      projectName?: string;
      serviceName: string;
      serviceId?: string;
      status: ServiceStatus;
      pid?: number;
      port?: number;
    }
  | { type: "daemon_stats"; timestamp: string; stats: DaemonStats };

export interface ProjectIdentity {
  projectRoot: string;
  projectName: string;
  alias?: string;
  addedAt?: string;
}

export interface ResolvedServiceRef {
  projectRoot: string;
  projectName: string;
  serviceName: string;
  serviceId: string;
}

export interface LogErrorGroup {
  id: string;
  timestamp: string;
  exceptionType: string;
  message: string;
  rootCause?: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  lines: string[];
  lineIndex: number;
}

export interface LogFileStats {
  filePath: string;
  sizeBytes: number;
  rotatedFiles: number;
  exists: boolean;
}

export interface LogErrorsResult {
  serviceName: string;
  projectName?: string;
  serviceId?: string;
  projectRoot: string;
  totalErrors: number;
  uniqueErrors: number;
  groups: LogErrorGroup[];
  fileStats?: LogFileStats;
}

export interface VersionInfo {
  currentVersion: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  updateRepo: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  releaseNotes: string | null;
  checkedAt: string | null;
  checkStatus: "ok" | "unconfigured" | "offline" | "error";
  errorMessage?: string;
}
