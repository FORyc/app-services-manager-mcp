import type {
  DiscoveredService,
  LogEntry,
  LogErrorGroup,
  ProjectEnvDiagnostic,
} from "../../types.js";
import type { EffectiveServiceEnv, EnvManager } from "../../runtime/envManager.js";
import { discoverFrontendServices } from "../../discovery/frontendDiscovery.js";
import { parseLogErrorGroups } from "../../runtime/errorParser.js";
import type {
  DefaultHealthCheckStrategy,
  DiscoveryContext,
  LanguageAdapter,
  LaunchSpec,
  ReadinessMatch,
} from "../types.js";

const FRONTEND_READY_RE =
  /(?:Local:\s+https?:\/\/|Ready in\s+[0-9.]+|Compiled successfully|webpack compiled|listening on|server running at|started server on|http:\/\/(?:localhost|127\.0\.0\.1):\d+)/i;
const FRONTEND_PORT_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})/i;

export class FrontendLanguageAdapter implements LanguageAdapter {
  public readonly id = "frontend";
  public readonly displayName = "Frontend / Node.js";
  public readonly kind = "frontend" as const;
  public readonly priority = 20;
  public readonly supportedBuildTools = ["npm", "pnpm", "yarn", "bun"] as const as Array<
    "npm" | "pnpm" | "yarn" | "bun"
  >;
  public readonly capabilities = {
    debug: false,
    fastCompile: false,
    hotReload: true,
    upstreamBuild: false,
    managedRuntimeInstall: true,
  };
  public readonly dependencyConfigFields = [
    {
      key: "npmrcPath" as const,
      label: "前端 .npmrc",
      kind: "file" as const,
      extensions: [".npmrc"],
      placeholder: "如 ./.npmrc 或 ~/.npmrc-corp",
      description: "自定义前端包管理器 .npmrc（自动注入 NPM_CONFIG_USERCONFIG）",
    },
  ];

  public matchesService(service: DiscoveredService): boolean {
    return service.kind === "frontend";
  }

  public async discover(ctx: DiscoveryContext): Promise<DiscoveredService[]> {
    return discoverFrontendServices(ctx.projectRoot);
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
    if (!effectiveEnv?.npmrcPath) return spec;
    return {
      ...spec,
      env: {
        ...spec.env,
        NPM_CONFIG_USERCONFIG: effectiveEnv.npmrcPath,
        npm_config_userconfig: effectiveEnv.npmrcPath,
      },
    };
  }

  public detectReadiness(_service: DiscoveredService, line: string): ReadinessMatch {
    const portMatch = FRONTEND_PORT_RE.exec(line);
    const extractedPort = portMatch ? Number.parseInt(portMatch[1], 10) : undefined;
    if (FRONTEND_READY_RE.test(line)) {
      return {
        ready: true,
        ...(extractedPort ? { port: extractedPort } : {}),
        reason: "Matched frontend dev server readiness log line",
      };
    }
    return { ready: false };
  }

  public getDefaultHealthCheck(): DefaultHealthCheckStrategy {
    return {
      type: "http",
      path: "/",
      expectedStatuses: [200, 301, 302, 304],
    };
  }

  public extractLogErrors(entries: LogEntry[]): LogErrorGroup[] {
    return parseLogErrorGroups(entries);
  }
}
