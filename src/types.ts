export type BuildTool =
  | "maven"
  | "gradle"
  | "custom"
  | "npm"
  | "pnpm"
  | "yarn"
  | "bun"
  | "uv"
  | "poetry"
  | "pip"
  | "go";

export type ServiceKind = "spring-boot" | "frontend" | "python" | "go";

export type PythonFramework = "fastapi" | "flask" | "django" | "python";
export type PythonRuntime = "uv" | "venv" | "poetry" | "system";

export type FrontendFramework =
  | "vite"
  | "nextjs"
  | "nuxt"
  | "vue-cli"
  | "cra"
  | "angular"
  | "webpack"
  | "astro"
  | "sveltekit"
  | "node-web"
  | "frontend";

export type PackageManager = "pnpm" | "yarn" | "npm" | "bun";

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
  kind?: ServiceKind;
  modulePath?: string;
  defaultProfile?: string;
  script?: string;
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
  javaHome?: string;
  nodeHome?: string;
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
  /** Service kind: Spring Boot, frontend, Python, or Go (default: "spring-boot") */
  kind?: ServiceKind;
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
  /** Frontend-specific metadata */
  framework?: FrontendFramework;
  packageManager?: PackageManager;
  scripts?: string[];
  defaultScript?: string;
  hasNodeModules?: boolean;
  /** Inferred runtime version requirements & optional overrides */
  requiredJavaVersion?: string;
  requiredNodeVersion?: string;
  javaHome?: string;
  nodeHome?: string;
  /** IDEA SHORTEN_COMMAND_LINE (MANIFEST / NONE / CLASSPATH_FILE / ARGS_FILE). */
  shortenCommandLine?: string;
  pythonFramework?: PythonFramework;
  pythonRuntime?: PythonRuntime;
}

export interface ExternalProcessInfo {
  pid?: number;
  port: number;
  mainClass?: string;
  source: "port" | "jps" | "port+jps";
}

export type ResolvedTarget = ReturnType<typeof import("./runtime/targetIdentity.js").targetIdentity>;

export interface RuntimeReadiness {
  processState: Exclude<ServiceStatus, "external_running">;
  readinessState: "ready" | "port_listening" | "pending" | "ownership_suspect" | "unknown";
  readinessEvidence: "health_endpoint" | "port_listening" | "none" | "pid_mismatch" | "unknown";
  readinessDetail: string;
  readinessCheckedAt: string;
  managedPid?: number;
  listenerPid?: number;
  ownershipSuspect?: boolean;
}

export interface ServiceRuntimeInfo extends Partial<RuntimeReadiness>, Partial<ReturnType<import("./runtime/operationHistory.js").OperationHistory["snapshot"]>> {
  progress?: BuildProgress;
  projectId?: string;
  targetId?: string;
  serviceName?: string;
  missingDependencies?: boolean;
  needsBuild?: boolean;
  readinessIssues?: Array<{ code: "missing_dependencies" | "needs_build"; label: string; commandPreview?: string; action: "install" | "full_build" }>;
  name: string;
  kind: ServiceKind;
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
  /** Frontend-specific runtime metadata */
  framework?: FrontendFramework;
  packageManager?: PackageManager;
  scripts?: string[];
  defaultScript?: string;
  activeScript?: string;
  hasNodeModules?: boolean;
  requiredJavaVersion?: string;
  requiredNodeVersion?: string;
  pythonFramework?: PythonFramework;
  pythonRuntime?: PythonRuntime;
  envWarnings?: string[];
  arthasAttached?: boolean;
  arthasHttpPort?: number;
  /** True when a UI parameter override exists in <stateDir>/service-overrides.json. */
  hasOverride?: boolean;
  /** The stored UI override (env values omitted; see envKeys). */
  override?: ServiceParamOverride;
  /** True when overrides were saved while the process is still running. */
  pendingRestart?: boolean;
  /** Upstream service this instance is waiting on during launch-group start. */
  waitingOn?: string;
  waitingForService?: string;
  waitElapsedSec?: number;
  waitTimeoutSec?: number;
  /** Structured occupant when port is held by an unmanaged process. */
  portOccupant?: PortOccupant;
}

/** UI / stateDir overlay for a single service. Never written into the user repo. */
export interface ServiceParamOverride {
  port?: number;
  /** Spring profile, or frontend script when kind is frontend. */
  profile?: string;
  script?: string;
  jvmArgs?: string[];
  programArgs?: string[];
  env?: Record<string, string>;
}

export interface ServiceOverrideRecord extends ServiceParamOverride {
  projectRoot: string;
  serviceName: string;
}

export interface PortOccupant {
  port: number;
  pid?: number;
  processName?: string;
  commandLine?: string;
  user?: string;
  canKill: boolean;
  denyReason?: string;
}

export interface PortConflictInfo {
  port: number;
  occupant?: PortOccupant;
}

/** Common local middleware kinds extracted from project config (never includes secrets). */
export type LocalMiddlewareType =
  | "mysql"
  | "redis"
  | "nacos"
  | "postgresql"
  | "rabbitmq"
  | "kafka"
  | "mongodb"
  | "docker-compose";

/**
 * Safe local middleware reference. Only these fields may be persisted or logged.
 * Never include username, password, token, or a full connection string.
 */
export interface LocalMiddlewareRef {
  type: LocalMiddlewareType;
  name: string;
  host: string;
  port: number;
  sourceFile: string;
  serviceName?: string;
}

export interface MiddlewareWarning {
  type: LocalMiddlewareType;
  name: string;
  host: string;
  port: number;
  sourceFile: string;
}

export interface MiddlewareStatusItem extends LocalMiddlewareRef {
  online: boolean;
  /** Present on API snapshots so the UI can scope badges per project. Not persisted. */
  projectRoot?: string;
}

export interface MiddlewareStatusSnapshot {
  projectRoot?: string;
  items: MiddlewareStatusItem[];
  online: number;
  total: number;
  offline: number;
  checkedAt: string | null;
  fromCache: boolean;
}

export interface LaunchGroupMember {
  serviceName: string;
  dependsOn?: string[];
}

export interface LaunchGroup {
  readyTimeoutSec?: number;
  id: string;
  name: string;
  projectRoot: string;
  members: LaunchGroupMember[];
  source: "yaml" | "ui";
  readonly?: boolean;
}

export interface LaunchGroupOutcomeItem {
  serviceName: string;
  status: "started" | "failed" | "skipped";
  reason?: string;
}

export interface LaunchGroupRunResult {
  groupId: string;
  groupName: string;
  projectRoot: string;
  started: string[];
  failed: LaunchGroupOutcomeItem[];
  skipped: LaunchGroupOutcomeItem[];
  cycle?: string;
  message: string;
  /** Offline local middleware noticed before start. Never blocks the group. */
  middlewareWarnings?: MiddlewareWarning[];
}

export interface StartServiceOptions {
  idempotencyKey?: string;
  projectRoot: string;
  serviceName: string;
  profile?: string;
  script?: string;
  debug?: boolean;
  debugPort?: number;
  buildUpstream?: boolean;
  jvmArgs?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
  waitForReady?: boolean;
  /** Explicitly kill the diagnosed occupant (still whitelist-protected). Default false. */
  killOccupant?: boolean;
  /** Occupant PID that the caller confirmed. Must match the live occupant. */
  confirmPid?: number;
}

export interface StartServiceResult {
  failureStage?: "build";
  monitoring?: boolean;
  cancelled?: boolean;
  exitCode?: number | null;
  service: ServiceRuntimeInfo;
  ready: boolean;
  startupDurationMs?: number;
  message: string;
  recentErrorLogs?: string[];
  portConflict?: PortConflictInfo;
  /** Offline local middleware noticed before start. Never blocks the start. */
  middlewareWarnings?: MiddlewareWarning[];
}

export interface SaveOverrideResult {
  override: ServiceParamOverride;
  hasOverride: boolean;
  pendingRestart: boolean;
  message: string;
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

export interface HealthCheckResult extends Partial<RuntimeReadiness>, Pick<ServiceRuntimeInfo, "needsBuild" | "missingDependencies" | "readinessIssues"> {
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
  identity?: string;
  path: string;
  addedAt: string;
  alias?: string;
}

export interface ProjectRegistryFile {
  projects: RegisteredProject[];
}

export interface ProjectSummary {
  unreadyCount?: number;
  missingDepsCount?: number;
  unbuiltCount?: number;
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
  hasPackageJson?: boolean;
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

export type RuntimeSource = "managed" | "env" | "system" | "sdkman" | "nvm" | "fnm" | "volta";

export interface DetectedJdk {
  version: string;
  major: number;
  vendor: string;
  javaHome: string;
  javaBin: string;
  source: RuntimeSource;
}

export interface DetectedBuildTool {
  kind: "maven" | "gradle";
  version: string;
  bin: string;
  home?: string;
  source: RuntimeSource;
}

export interface DetectedNode {
  version: string;
  major: number;
  nodeHome: string;
  nodeBin: string;
  source: RuntimeSource;
}

export interface DetectedPackageManager {
  name: PackageManager;
  version: string;
  bin: string;
  available: boolean;
}

export interface DetectedPython {
  version: string;
  bin: string;
  kind: PythonRuntime;
  source: RuntimeSource | "uv" | "poetry" | "venv";
}

export interface DetectedGo {
  version: string;
  bin: string;
  source: RuntimeSource;
}

export interface EnvMirrorConfig {
  preset?: "official" | "china" | "custom";
  adoptiumBaseUrl?: string;
  mavenBaseUrl?: string;
  nodeBaseUrl?: string;
  npmRegistry?: string;
}

export interface RuntimeOverride {
  // Explicit home / executable paths
  javaHome?: string;
  mavenBin?: string;
  gradleBin?: string;
  nodeHome?: string;
  packageManager?: PackageManager;
  packageManagerBin?: string;
  // Version-based selection (resolved against system + managed runtimes when explicit path isn't set)
  jdkVersion?: string;
  mavenVersion?: string;
  gradleVersion?: string;
  nodeVersion?: string;
  packageManagerVersion?: string;
  // Custom dependency configuration files (absolute or relative to projectRoot)
  mavenSettingsPath?: string;
  mavenLocalRepo?: string;
  gradleInitScript?: string;
  gradleUserHome?: string;
  npmrcPath?: string;
}

export type ProjectEnvOverride = RuntimeOverride;
export type ServiceEnvOverride = RuntimeOverride;

export interface EffectiveProjectConfigSummary {
  jdkVersion?: string;
  mavenVersion?: string;
  gradleVersion?: string;
  nodeVersion?: string;
  packageManager?: PackageManager;
  packageManagerVersion?: string;
  mavenSettingsPath?: string;
  mavenSettingsExists?: boolean;
  mavenLocalRepo?: string;
  mavenLocalRepoExists?: boolean;
  gradleInitScript?: string;
  gradleInitScriptExists?: boolean;
  gradleUserHome?: string;
  gradleUserHomeExists?: boolean;
  npmrcPath?: string;
  npmrcExists?: boolean;
}

export interface EnvConfigFile {
  mirrors: EnvMirrorConfig;
  defaults: RuntimeOverride;
  projects: Record<string, RuntimeOverride>;
  services: Record<string, RuntimeOverride>;
}

export type EnvHealthStatus = "ok" | "warning" | "missing";

export interface ProjectEnvDiagnostic {
  projectRoot: string;
  projectName: string;
  status: EnvHealthStatus;
  hasJavaServices: boolean;
  hasFrontendServices: boolean;
  hasPythonServices?: boolean;
  hasGoServices?: boolean;
  requiredJavaVersion?: string;
  requiredNodeVersion?: string;
  requiredBuildTool?: "maven" | "gradle";
  hasWrapper?: boolean;
  requiredPackageManager?: PackageManager;
  hasNodeModules?: boolean;
  selectedJavaHome?: string;
  selectedMavenBin?: string;
  selectedGradleBin?: string;
  selectedNodeHome?: string;
  selectedPackageManager?: PackageManager;
  override?: RuntimeOverride;
  effectiveConfig?: EffectiveProjectConfigSummary;
  issues: Array<{
    severity: "missing" | "warning";
    kind: "jdk" | "maven" | "gradle" | "node" | "packageManager" | "node_modules" | "config" | "python" | "uv" | "go";
    message: string;
    hint: string;
    installable?: { kind: "jdk" | "maven" | "node"; version: string };
  }>;
}

export interface EnvInstallJob {
  id: string;
  kind: "jdk" | "maven" | "node";
  version: string;
  status: "downloading" | "extracting" | "done" | "failed";
  progress: number;
  message: string;
  startedAt: string;
  finishedAt?: string;
  installedPath?: string;
  error?: string;
}

export interface EnvInventory {
  detectedAt: string;
  platform: NodeJS.Platform;
  arch: string;
  jdks: DetectedJdk[];
  mavens: DetectedBuildTool[];
  gradles: DetectedBuildTool[];
  nodes: DetectedNode[];
  packageManagers: DetectedPackageManager[];
  pythons: DetectedPython[];
  gos: DetectedGo[];
  config: EnvConfigFile;
  projects: ProjectEnvDiagnostic[];
  installJobs: EnvInstallJob[];
}

export type QueueTaskKind = "stop" | "start" | "restart" | "compile" | "hot_reload"
  | "install" | "full_build" | "incremental_build";

export type QueueTaskStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "rejected";

export type QueueTaskSource = "ui" | "mcp" | "api";

export interface QueueTaskSpec {
  retryOf?: string;
  opId?: string;
  kind: QueueTaskKind;
  projectRoot: string;
  serviceName: string;
  projectName?: string;
  serviceId?: string;
  source?: QueueTaskSource;
}

export interface BuildProgress {
  phase: "compiling" | "starting" | "waiting";
  startedAt: number;
  lastOutputAt?: number;
  lastOutput?: string;
  quiet?: boolean;
}

export interface QueueTask {
  retryOf?: string;
  waitingReason?: string;
  progress?: BuildProgress;
  opId: string;
  targetId: string;
  projectId: string;
  state: "queued" | "running" | "cancelling" | "finished";
  outcome?: "completed" | "failed" | "cancelled";
  cancellable: boolean;
  cancelReason?: string;
  id: string;
  kind: QueueTaskKind;
  projectRoot: string;
  serviceName: string;
  projectName?: string;
  serviceId?: string;
  source: QueueTaskSource;
  status: QueueTaskStatus;
  enqueuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  message?: string;
  error?: string;
  /** 1-based position among currently waiting tasks. */
  position?: number;
}

export interface TaskQueueConfig {
  /** Max heavy tasks executing at once (start / restart / compile / hot_reload). */
  concurrency: number;
  /** Max waiting (not yet running) tasks. New submissions are rejected when full. */
  queueMaxSize: number;
  paused: boolean;
}

export interface TaskQueueSnapshot {
  config: TaskQueueConfig;
  running: QueueTask[];
  queued: QueueTask[];
  recent: QueueTask[];
  counts: {
    running: number;
    queued: number;
    recent: number;
  };
}

export interface TaskQueuePublicSnapshot extends TaskQueueSnapshot {
  cpuCount: number;
  recommendedConcurrency: number;
}

export type DaemonEvent =
  | { type: "projects_changed"; timestamp: string; projects: string[] }
  | {
      type: "service_status";
      progress?: BuildProgress;
      needsBuild?: boolean;
      missingDependencies?: boolean;
      readinessIssues?: ServiceRuntimeInfo["readinessIssues"];
      timestamp: string;
      projectRoot: string;
      projectName?: string;
      serviceName: string;
      serviceId?: string;
      status: ServiceStatus;
      pid?: number;
      port?: number;
    }
  | { type: "daemon_stats"; timestamp: string; stats: DaemonStats }
  | { type: "env_install_job"; timestamp: string; job: EnvInstallJob }
  | { type: "queue_update"; timestamp: string; queue: TaskQueuePublicSnapshot }
  | {
      type: "agent_activity";
      timestamp: string;
      activity: AgentActivityEvent;
      recent: AgentActivityEvent[];
    };

export type AgentActivityStatus = "running" | "ok" | "error";

export interface AgentActivityEvent {
  id: string;
  timestamp: string;
  finishedAt?: string;
  tool: string;
  client: string;
  args: unknown;
  status: AgentActivityStatus;
  durationMs?: number;
  resultSummary?: string;
  error?: string;
}

export interface AgentActivityInput {
  id?: string;
  timestamp?: string;
  finishedAt?: string;
  tool?: string;
  client?: string;
  args?: unknown;
  status?: AgentActivityStatus | string;
  durationMs?: number;
  resultSummary?: string;
  error?: string;
  ok?: boolean;
}

export interface ProjectIdentity {
  projectRoot: string;
  projectName: string;
  alias?: string;
  addedAt?: string;
}

export interface TargetSelector {
  targetId?: string;
  projectId?: string;
  project?: string;
  projectRoot?: string;
  serviceId?: string;
  serviceName?: string;
  service?: string;
  name?: string;
}

export interface ResolvedServiceRef {
  projectId: string;
  targetId: string;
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
  nodePath?: string;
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

// ---------------------------------------------------------------------------
// Java Agent-Friendly Debug (Arthas MCP Proxy), Fast Compile & HotSwap Types
// ---------------------------------------------------------------------------

export type ArthasDebugAction =
  | "status"
  | "attach"
  | "detach"
  | "watch"
  | "trace"
  | "stack"
  | "thread"
  | "ognl"
  | "jad"
  | "sc"
  | "sm"
  | "list_tools"
  | "retransform";

export interface ArthasSessionStatus {
  attached: boolean;
  serviceId: string;
  projectRoot: string;
  serviceName: string;
  pid?: number;
  httpPort?: number;
  telnetPort?: number;
  mcpUrl?: string;
  attachedAt?: string;
  lastActivityAt?: string;
  idleTimeoutMs: number;
  arthasJarPath?: string;
  error?: string;
}

export interface ArthasDebugRequest {
  projectRoot: string;
  serviceName: string;
  action: ArthasDebugAction;
  /** Target class pattern (for watch/trace/stack/jad/sc/sm) */
  classPattern?: string;
  /** Target method pattern (for watch/trace/stack/sm) */
  methodPattern?: string;
  /** OGNL expression (for watch express or ognl action) */
  express?: string;
  /** Optional OGNL condition filter (for watch/trace/stack) */
  condition?: string;
  /** Max captured invocations (bounded for Agent safety; default 2, max 20) */
  count?: number;
  /** Max wait timeout in seconds (bounded for Agent safety; default 15, max 60) */
  timeoutSeconds?: number;
  /** Optional thread id or busy thread count (for thread action) */
  threadId?: number;
  busyTopN?: number;
  /** Optional expand depth for watch/ognl object display */
  expandDepth?: number;
  /** Optional class file paths for retransform action */
  classFiles?: string[];
  /** Optional extra raw args merged into Arthas MCP tool arguments */
  extraArgs?: Record<string, unknown>;
}

export interface ArthasDebugResult {
  ok: boolean;
  action: ArthasDebugAction;
  serviceId: string;
  session?: ArthasSessionStatus;
  toolName?: string;
  output?: unknown;
  text?: string;
  durationMs: number;
  message: string;
  error?: string;
}

export interface CompilerDiagnostic {
  file: string;
  line: number;
  column?: number;
  severity: "error" | "warning";
  message: string;
}

export interface CompiledClassInfo {
  className: string;
  classFile: string;
  sourceFile?: string;
}

export type CompileStrategy = "javac-fast" | "mvnd" | "mvn" | "gradle";

export interface CompileServiceOptions {
  idempotencyKey?: string;
  projectRoot: string;
  serviceName: string;
  mode?: "auto" | "fast" | "full";
  files?: string[];
}

export interface CompileServiceResult {
  ok: boolean;
  serviceId: string;
  strategy: CompileStrategy;
  fallbackReason?: string;
  durationMs: number;
  compiledClasses: CompiledClassInfo[];
  errors: CompilerDiagnostic[];
  stdout: string;
  stderr: string;
  message: string;
}

export interface JdwpRedefineClassInput {
  className: string;
  bytecode: Buffer;
}

export interface JdwpRedefineResult {
  ok: boolean;
  redefinedClasses: string[];
  skippedClasses?: string[];
  requiresRestart?: boolean;
  reasonCode?: number;
  reasonName?: string;
  message: string;
  recommendation?: string;
}

export interface HotReloadServiceOptions {
  idempotencyKey?: string;
  projectRoot: string;
  serviceName: string;
  compile?: boolean;
  mode?: "auto" | "fast" | "full";
  files?: string[];
  classes?: string[];
}

export interface HotReloadServiceResult {
  ok: boolean;
  serviceId: string;
  method: "jdwp" | "arthas-retransform" | "none";
  requiresRestart?: boolean;
  reasonCode?: number;
  reasonName?: string;
  recommendation?: string;
  compileResult?: CompileServiceResult;
  reloadedClasses: string[];
  durationMs: number;
  message: string;
}

// ===== Config-Based Theme / Skin System (TODO #10) =====

export type ThemeColorScheme = "dark" | "light";
export type ThemeDensity = "compact" | "comfortable" | "spacious";

export interface ThemeColors {
  bg: string;
  bgElevated: string;
  panel: string;
  border: string;
  text: string;
  textMuted: string;
  accent: string;
  accentHover: string;
  success: string;
  warning: string;
  danger: string;
}

export interface ThemeTypography {
  fontSans: string;
  fontMono: string;
  fontSizeBase: number;
}

export interface ThemeShape {
  radiusSm: number;
  radiusMd: number;
  radiusLg: number;
}

export interface ThemeConfig {
  presetId: string;
  name: string;
  colorScheme: ThemeColorScheme;
  colors: ThemeColors;
  typography: ThemeTypography;
  shape: ThemeShape;
  density: ThemeDensity;
}

export interface ThemePreset extends ThemeConfig {
  id: string;
  description: string;
  builtin: true;
}

export interface ThemeExportEnvelope {
  schemaVersion: 1;
  exportedAt: string;
  theme: ThemeConfig;
}

export interface ThemePatch {
  presetId?: string;
  name?: string;
  colorScheme?: ThemeColorScheme;
  colors?: Partial<ThemeColors>;
  typography?: Partial<ThemeTypography>;
  shape?: Partial<ThemeShape>;
  density?: ThemeDensity;
}
