import type {
  DiscoveredService,
  LogEntry,
  LogErrorGroup,
  ProjectEnvDiagnostic,
} from "../../types.js";
import type { EffectiveServiceEnv, EnvManager } from "../../runtime/envManager.js";
import { buildPythonLaunchArgs, discoverPythonServices } from "../../discovery/pythonDiscovery.js";
import { parseLogErrorGroups } from "../../runtime/errorParser.js";
import type {
  DefaultHealthCheckStrategy,
  DiscoveryContext,
  LanguageAdapter,
  LaunchBuildOptions,
  LaunchSpec,
  ReadinessMatch,
} from "../types.js";

const UVICORN_READY_RE = /Uvicorn running on https?:\/\/[^:]+:(\d+)/i;
const FLASK_READY_RE = /Running on https?:\/\/[^:]+:(\d+)/i;
const DJANGO_READY_RE = /Starting development server at https?:\/\/[^:]+:(\d+)/i;
const GENERIC_READY_RE = /(?:listening at|listening on|application startup complete).*?:(\d{2,5})/i;
const GENERIC_PORT_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})/i;

const TRACEBACK_START = /^\s*Traceback \(most recent call last\):/;
const TRACEBACK_FILE = /^\s+File "/;
const PY_EXC_LINE = /^([A-Za-z_][\w.]*(?:Error|Exception|Exit|Warning))\s*:\s*(.*)$/;

export class PythonLanguageAdapter implements LanguageAdapter {
  public readonly id = "python";
  public readonly displayName = "Python";
  public readonly kind = "python" as const;
  public readonly priority = 30;
  public readonly supportedBuildTools = ["uv", "poetry", "pip"] as const as Array<"uv" | "poetry" | "pip">;
  public readonly capabilities = {
    debug: false,
    fastCompile: false,
    hotReload: false,
    upstreamBuild: false,
    managedRuntimeInstall: false,
  };
  public readonly dependencyConfigFields = [];

  public matchesService(service: DiscoveredService): boolean {
    return service.kind === "python";
  }

  public async discover(ctx: DiscoveryContext): Promise<DiscoveredService[]> {
    return discoverPythonServices(ctx.projectRoot);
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

  public async buildLaunchSpec(service: DiscoveredService, options: LaunchBuildOptions): Promise<LaunchSpec> {
    const built = await buildPythonLaunchArgs(service);
    const env: NodeJS.ProcessEnv = {
      ...built.env,
      ...(options.effectiveEnv?.env ?? {}),
      ...(service.env ?? {}),
    };
    if (built.runtimeKind === "system" && options.effectiveEnv?.pythonBin) {
      built.command = options.effectiveEnv.pythonBin;
    }
    return {
      command: built.command,
      args: built.args,
      cwd: built.cwd,
      env,
      shell: built.shell,
    };
  }

  public detectReadiness(_service: DiscoveredService, line: string): ReadinessMatch {
    for (const re of [UVICORN_READY_RE, FLASK_READY_RE, DJANGO_READY_RE, GENERIC_READY_RE]) {
      const m = re.exec(line);
      if (m) {
        const port = Number.parseInt(m[1], 10);
        return {
          ready: true,
          ...(port > 0 && port <= 65535 ? { port } : {}),
          reason: "Matched Python readiness log line",
        };
      }
    }
    const portMatch = GENERIC_PORT_RE.exec(line);
    if (portMatch && /running|started|listening|startup/i.test(line)) {
      const port = Number.parseInt(portMatch[1], 10);
      return { ready: true, port, reason: "Matched Python HTTP bind log line" };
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
      const line = entries[i].message;
      if (TRACEBACK_START.test(line)) {
        const sample: string[] = [line];
        const start = entries[i];
        const startIndex = i;
        i += 1;
        while (i < entries.length && (TRACEBACK_FILE.test(entries[i].message) || /^\s+/.test(entries[i].message))) {
          sample.push(entries[i].message);
          i += 1;
        }
        let exceptionType = "PythonError";
        let message = sample[sample.length - 1] ?? line;
        if (i < entries.length) {
          const ex = PY_EXC_LINE.exec(entries[i].message.trim());
          if (ex) {
            exceptionType = ex[1];
            message = ex[2] || ex[1];
            sample.push(entries[i].message);
            i += 1;
          }
        } else {
          const last = sample[sample.length - 1] ?? "";
          const ex = PY_EXC_LINE.exec(last.trim());
          if (ex) {
            exceptionType = ex[1];
            message = ex[2] || ex[1];
          }
        }
        const key = `${exceptionType}||${message.slice(0, 140)}`;
        const existing = grouped.get(key);
        if (existing) {
          existing.count += 1;
          existing.lastSeen = start.timestamp;
          existing.timestamp = start.timestamp;
          existing.lineIndex = startIndex;
          if (sample.length >= existing.lines.length) existing.lines = sample.slice(0, 40);
        } else {
          grouped.set(key, {
            id: `py-err-${seq++}`,
            timestamp: start.timestamp,
            exceptionType,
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
