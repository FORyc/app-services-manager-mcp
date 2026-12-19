import type {
  DiscoveredService,
  LogEntry,
  LogErrorGroup,
} from "../../types.js";
import { parseLogErrorGroups } from "../../runtime/errorParser.js";
import type {
  DefaultHealthCheckStrategy,
  DiscoveryContext,
  LanguageAdapter,
  LaunchBuildOptions,
  LaunchSpec,
  ReadinessMatch,
} from "../types.js";

const READY_RE = /(?:listening on|started on|running on|ready in).*:?(\d{2,5})?/i;

export class __PASCAL_NAME__LanguageAdapter implements LanguageAdapter {
  public readonly id = "__ID__";
  public readonly displayName = "__DISPLAY_NAME__";
  public readonly kind = "__ID__";
  public readonly priority = 50;
  public readonly supportedBuildTools = ["__ID__"];
  public readonly capabilities = {
    debug: false,
    fastCompile: false,
    hotReload: false,
    upstreamBuild: false,
    managedRuntimeInstall: false,
  };
  public readonly dependencyConfigFields = [
    // Example:
    // {
    //   key: "__CAMEL_NAME__ConfigPath",
    //   label: "__DISPLAY_NAME__ 依赖配置文件",
    //   kind: "file" as const,
    //   extensions: [".toml", ".conf"],
    //   placeholder: "可选配置文件路径",
    // },
  ];

  public matchesService(service: DiscoveredService): boolean {
    return (service.kind as string) === this.kind;
  }

  public async discover(_ctx: DiscoveryContext): Promise<DiscoveredService[]> {
    // TODO: Scan _ctx.projectRoot for __DISPLAY_NAME__ services and return DiscoveredService[]
    return [];
  }

  public buildLaunchSpec(service: DiscoveredService, options: LaunchBuildOptions): LaunchSpec {
    return {
      command: "__ID__",
      args: [],
      cwd: service.workingDirectory ?? service.moduleDir,
      env: { ...(options.effectiveEnv?.env ?? process.env), ...(service.env ?? {}) },
      shell: false,
    };
  }

  public detectReadiness(_service: DiscoveredService, line: string): ReadinessMatch {
    const match = READY_RE.exec(line);
    if (!match) return { ready: false };
    const port = match[1] ? Number.parseInt(match[1], 10) : undefined;
    return {
      ready: true,
      ...(port && port > 0 && port <= 65535 ? { port } : {}),
      reason: "Matched __DISPLAY_NAME__ readiness log line",
    };
  }

  public getDefaultHealthCheck(): DefaultHealthCheckStrategy {
    return {
      type: "http",
      path: "/health",
      expectedStatuses: [200],
    };
  }

  public extractLogErrors(entries: LogEntry[]): LogErrorGroup[] {
    // TODO: Add __DISPLAY_NAME__-specific stack trace parsing, or fall back to generic parser
    return parseLogErrorGroups(entries);
  }
}
