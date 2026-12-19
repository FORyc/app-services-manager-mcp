import type {
  DiscoveredService,
  LogEntry,
  LogErrorGroup,
  ProjectEnvDiagnostic,
} from "../../types.js";
import type { EffectiveServiceEnv, EnvManager } from "../../runtime/envManager.js";
import { discoverJavaServices } from "../../discovery/scanner.js";
import { parseLogErrorGroups } from "../../runtime/errorParser.js";
import { buildMavenUpstreamArgs } from "../../runtime/serviceManager.js";
import type {
  DefaultHealthCheckStrategy,
  DiscoveryContext,
  LanguageAdapter,
  LaunchSpec,
  ReadinessMatch,
} from "../types.js";

const SPRING_STARTED_RE = /Started\s+.+\s+in\s+[0-9.]+\s+seconds/i;
const SPRING_PORT_RE = /(?:Tomcat|Netty|Undertow|Jetty)\s+started\s+on\s+port(?:s)?:?\s+(\d{2,5})/i;

export class JavaLanguageAdapter implements LanguageAdapter {
  public readonly id = "java";
  public readonly displayName = "Java / Spring Boot";
  public readonly kind = "spring-boot" as const;
  public readonly priority = 10;
  public readonly supportedBuildTools = ["maven", "gradle"] as const as Array<"maven" | "gradle">;
  public readonly capabilities = {
    debug: true,
    fastCompile: true,
    hotReload: true,
    upstreamBuild: true,
    managedRuntimeInstall: true,
  };
  public readonly dependencyConfigFields = [
    {
      key: "mavenSettingsPath" as const,
      label: "Maven settings.xml",
      kind: "file" as const,
      extensions: [".xml"],
      placeholder: "如 ~/.m2/settings-corp.xml 或相对路径",
      description: "自定义 Maven settings.xml（自动注入 -s）",
    },
    {
      key: "mavenLocalRepo" as const,
      label: "Maven 本地仓库",
      kind: "dir" as const,
      placeholder: "自定义 -Dmaven.repo.local 目录",
      description: "自定义 Maven 本地依赖缓存目录",
    },
    {
      key: "gradleInitScript" as const,
      label: "Gradle init.gradle",
      kind: "file" as const,
      extensions: [".gradle", ".kts"],
      placeholder: "如 ~/.gradle/init-corp.gradle",
      description: "自定义 Gradle 初始化脚本（自动注入 --init-script）",
    },
    {
      key: "gradleUserHome" as const,
      label: "GRADLE_USER_HOME",
      kind: "dir" as const,
      placeholder: "自定义 GRADLE_USER_HOME 目录",
      description: "自定义 Gradle 用户缓存主目录",
    },
  ];

  public matchesService(service: DiscoveredService): boolean {
    return (service.kind ?? "spring-boot") === "spring-boot";
  }

  public async discover(ctx: DiscoveryContext): Promise<DiscoveredService[]> {
    return discoverJavaServices(ctx.projectRoot);
  }

  public async checkEnvironment(
    envManager: EnvManager,
    projectRoot: string,
    projectName: string,
    services: DiscoveredService[]
  ): Promise<ProjectEnvDiagnostic> {
    return envManager.diagnoseProject(projectRoot, projectName, services);
  }

  public async resolveRuntimeEnv(
    envManager: EnvManager,
    service: DiscoveredService
  ): Promise<EffectiveServiceEnv> {
    return envManager.resolveEffectiveEnv(service);
  }

  public applyDependencyConfig(spec: LaunchSpec, effectiveEnv?: EffectiveServiceEnv): LaunchSpec {
    if (!effectiveEnv) return spec;
    const args = [...spec.args];
    const env = { ...spec.env };
    if (effectiveEnv.gradleUserHome) {
      env.GRADLE_USER_HOME = effectiveEnv.gradleUserHome;
    }
    return { ...spec, args, env };
  }

  public buildUpstreamCommand(
    service: DiscoveredService,
    effectiveEnv?: EffectiveServiceEnv
  ): LaunchSpec | null {
    if (service.buildTool !== "maven" || service.modulePath === ".") {
      return null;
    }
    const isWin = process.platform === "win32";
    const mvn = effectiveEnv?.mavenBin || (isWin ? "mvn.cmd" : "mvn");
    const args = buildMavenUpstreamArgs(service.modulePath, {
      mavenSettingsPath: effectiveEnv?.mavenSettingsPath,
      mavenLocalRepo: effectiveEnv?.mavenLocalRepo,
    });
    return {
      command: mvn,
      args,
      cwd: service.projectRoot,
      env: effectiveEnv?.env ?? process.env,
      shell: isWin,
    };
  }

  public detectReadiness(_service: DiscoveredService, line: string): ReadinessMatch {
    const portMatch = SPRING_PORT_RE.exec(line);
    const extractedPort = portMatch ? Number.parseInt(portMatch[1], 10) : undefined;
    if (SPRING_STARTED_RE.test(line)) {
      return {
        ready: true,
        ...(extractedPort ? { port: extractedPort } : {}),
        reason: "Matched Spring Boot startup log line",
      };
    }
    return {
      ready: false,
      ...(extractedPort ? { port: extractedPort } : {}),
    };
  }

  public getDefaultHealthCheck(service: DiscoveredService): DefaultHealthCheckStrategy {
    const base = service.actuatorBasePath || "/actuator";
    const normalized = base.startsWith("/") ? base : `/${base}`;
    return {
      type: "http",
      path: `${normalized.replace(/\/$/, "")}/health`,
      expectedStatuses: [200],
    };
  }

  public extractLogErrors(entries: LogEntry[]): LogErrorGroup[] {
    return parseLogErrorGroups(entries);
  }
}
