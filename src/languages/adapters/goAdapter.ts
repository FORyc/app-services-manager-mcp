import type {
  DiscoveredService,
  LogEntry,
  LogErrorGroup,
  ProjectEnvDiagnostic,
} from "../../types.js";
import type { EffectiveServiceEnv, EnvManager } from "../../runtime/envManager.js";
import { buildGoLaunchArgs, discoverGoServices } from "../../discovery/goDiscovery.js";
import { parseLogErrorGroups } from "../../runtime/errorParser.js";
import type {
  DefaultHealthCheckStrategy,
  DiscoveryContext,
  LanguageAdapter,
  LaunchBuildOptions,
  LaunchSpec,
  ReadinessMatch,
} from "../types.js";

const GO_READY_RE =
  /(?:listening on|listen(?:ing)? (?:and serving )?(?:on )?(?:http:\/\/)?|started server on|serving on).*?(?::|port\s+)(\d{2,5})/i;
const GO_PORT_RE = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})/i;
const PANIC_RE = /^panic:\s*(.*)$/;
const GOROUTINE_RE = /^goroutine \d+ \[/;

export class GoLanguageAdapter implements LanguageAdapter {
  public readonly id = "go";
  public readonly displayName = "Go";
  public readonly kind = "go" as const;
  public readonly priority = 40;
  public readonly supportedBuildTools = ["go"] as const as Array<"go">;
  public readonly capabilities = {
    debug: false,
    fastCompile: false,
    hotReload: false,
    upstreamBuild: false,
    managedRuntimeInstall: false,
  };
  public readonly dependencyConfigFields = [];

  public matchesService(service: DiscoveredService): boolean {
    return service.kind === "go";
  }

  public async discover(ctx: DiscoveryContext): Promise<DiscoveredService[]> {
    return discoverGoServices(ctx.projectRoot);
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

  public buildLaunchSpec(service: DiscoveredService, options: LaunchBuildOptions): LaunchSpec {
    const built = buildGoLaunchArgs(service);
    const goBin = options.effectiveEnv?.goBin;
    return {
      command: goBin && built.command === "go" ? goBin : built.command,
      args: built.args,
      cwd: built.cwd,
      env: {
        ...(options.effectiveEnv?.env ?? process.env),
        ...(service.env ?? {}),
      },
      shell: built.shell,
    };
  }

  public detectReadiness(_service: DiscoveredService, line: string): ReadinessMatch {
    const m = GO_READY_RE.exec(line);
    if (m) {
      const port = Number.parseInt(m[1], 10);
      return {
        ready: true,
        ...(port > 0 && port <= 65535 ? { port } : {}),
        reason: "Matched Go readiness log line",
      };
    }
    const p = GO_PORT_RE.exec(line);
    if (p && /listen|serving|started|http/i.test(line)) {
      return {
        ready: true,
        port: Number.parseInt(p[1], 10),
        reason: "Matched Go HTTP bind log line",
      };
    }
    return { ready: false };
  }

  public getDefaultHealthCheck(): DefaultHealthCheckStrategy {
    return {
      type: "http",
      path: "/",
      expectedStatuses: [200, 301, 302, 304, 404],
    };
  }

  public extractLogErrors(entries: LogEntry[]): LogErrorGroup[] {
    const grouped = new Map<string, LogErrorGroup>();
    let seq = 1;
    let i = 0;
    while (i < entries.length) {
      const panic = PANIC_RE.exec(entries[i].message.trim());
      if (panic) {
        const start = entries[i];
        const startIndex = i;
        const sample: string[] = [entries[i].message];
        i += 1;
        while (
          i < entries.length &&
          (GOROUTINE_RE.test(entries[i].message) ||
            /^\s+/.test(entries[i].message) ||
            /^created by /.test(entries[i].message))
        ) {
          sample.push(entries[i].message);
          i += 1;
        }
        const message = panic[1]?.trim() || "panic";
        const key = `panic||${message.slice(0, 140)}`;
        const existing = grouped.get(key);
        if (existing) {
          existing.count += 1;
          existing.lastSeen = start.timestamp;
          existing.timestamp = start.timestamp;
          existing.lineIndex = startIndex;
          if (sample.length >= existing.lines.length) existing.lines = sample.slice(0, 40);
        } else {
          grouped.set(key, {
            id: `go-err-${seq++}`,
            timestamp: start.timestamp,
            exceptionType: "panic",
            message,
            count: 1,
            firstSeen: start.timestamp,
            lastSeen: start.timestamp,
            lines: sample.slice(0, 40),
            lineIndex: startIndex,
          });
        }
        continue;
      }
      i += 1;
    }
    const groups = Array.from(grouped.values());
    if (groups.length > 0) return groups;
    return parseLogErrorGroups(entries);
  }
}
