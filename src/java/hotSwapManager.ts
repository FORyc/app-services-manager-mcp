import fsp from "node:fs/promises";
import path from "node:path";
import type { ArthasAttachTarget, ArthasManager } from "./arthasManager.js";
import type { FastCompiler } from "./fastCompiler.js";
import { HOTSWAP_RESTART_RECOMMENDATION, JdwpClient } from "./jdwpClient.js";
import type {
  CompiledClassInfo,
  CompileServiceResult,
  DiscoveredService,
  HotReloadServiceOptions,
  HotReloadServiceResult,
  JdwpRedefineClassInput,
  ServiceRuntimeInfo,
} from "../types.js";

const ARTHAS_STRUCTURAL_ERROR_RE =
  /schema change|add method|delete method|hierarchy change|class modifiers|method modifiers|UnsupportedOperationException|class redefinition failed/i;

function resolveClassesDir(service: DiscoveredService): string {
  const moduleDir =
    service.modulePath === "."
      ? service.projectRoot
      : path.resolve(service.projectRoot, service.modulePath);
  if (service.buildTool === "gradle") {
    return path.join(moduleDir, "build", "classes", "java", "main");
  }
  return path.join(moduleDir, "target", "classes");
}

async function resolveExplicitClasses(
  service: DiscoveredService,
  classes?: string[],
  files?: string[]
): Promise<CompiledClassInfo[]> {
  const classesDir = resolveClassesDir(service);
  const out: CompiledClassInfo[] = [];
  const seen = new Set<string>();

  for (const cls of classes ?? []) {
    const normalized = cls.trim().replace(/\.class$/, "");
    if (!normalized) continue;
    const rel = normalized.replace(/\./g, "/") + ".class";
    const classFile = path.isAbsolute(cls) && cls.endsWith(".class") ? cls : path.join(classesDir, rel);
    try {
      await fsp.access(classFile);
      if (!seen.has(classFile)) {
        seen.add(classFile);
        const className = path
          .relative(classesDir, classFile)
          .replace(/\\/g, "/")
          .replace(/\.class$/, "")
          .replace(/\//g, ".");
        out.push({ className, classFile });
      }
    } catch {
      // ignore missing class file
    }
  }

  for (const f of files ?? []) {
    if (f.endsWith(".class")) {
      const classFile = path.isAbsolute(f) ? f : path.resolve(service.projectRoot, f);
      try {
        await fsp.access(classFile);
        if (!seen.has(classFile)) {
          seen.add(classFile);
          const className = path
            .relative(classesDir, classFile)
            .replace(/\\/g, "/")
            .replace(/\.class$/, "")
            .replace(/\//g, ".");
          out.push({ className, classFile });
        }
      } catch {
        // ignore
      }
    }
  }

  return out;
}

export class HotSwapManager {
  private readonly compiler: FastCompiler;
  private readonly arthasManager: ArthasManager;

  constructor(options: { compiler: FastCompiler; arthasManager: ArthasManager }) {
    this.compiler = options.compiler;
    this.arthasManager = options.arthasManager;
  }

  public async hotReloadService(
    service: DiscoveredService,
    runtimeInfo: ServiceRuntimeInfo,
    options: HotReloadServiceOptions,
    javaBin?: string
  ): Promise<HotReloadServiceResult> {
    const startedAt = Date.now();
    const serviceId = runtimeInfo.serviceId;

    if (service.kind === "frontend" || service.kind === "python" || service.kind === "go") {
      return {
        ok: false,
        serviceId,
        method: "none",
        reloadedClasses: [],
        durationMs: Date.now() - startedAt,
        message: `Service "${serviceId}" is a ${service.kind} service; hot_reload_service is for Java services.`,
      };
    }

    if (runtimeInfo.status !== "running" || !runtimeInfo.pid) {
      return {
        ok: false,
        serviceId,
        method: "none",
        reloadedClasses: [],
        durationMs: Date.now() - startedAt,
        message: `Service "${serviceId}" is not running (status: ${runtimeInfo.status}). Start the service before calling hot_reload_service.`,
      };
    }

    let compileResult: CompileServiceResult | undefined;
    let targetClasses: CompiledClassInfo[] = [];

    if (options.compile !== false) {
      compileResult = await this.compiler.compileService(service, serviceId, {
        projectRoot: service.projectRoot,
        serviceName: service.name,
        mode: options.mode ?? "auto",
        files: options.files,
      });

      if (!compileResult.ok) {
        return {
          ok: false,
          serviceId,
          method: "none",
          compileResult,
          reloadedClasses: [],
          durationMs: Date.now() - startedAt,
          message: `Compilation failed before HotSwap (${compileResult.errors.filter((e) => e.severity === "error").length} error(s)). Fix compilation errors first.`,
        };
      }
      targetClasses = compileResult.compiledClasses;
    }

    if (targetClasses.length === 0 && (options.classes?.length || options.files?.length)) {
      targetClasses = await resolveExplicitClasses(service, options.classes, options.files);
    }

    if (targetClasses.length === 0) {
      return {
        ok: true,
        serviceId,
        method: runtimeInfo.debugPort ? "jdwp" : "arthas-retransform",
        compileResult,
        reloadedClasses: [],
        durationMs: Date.now() - startedAt,
        message: `No modified .class files to hot-reload for ${serviceId}.`,
      };
    }

    // Path A: Standard JVM JDWP RedefineClasses (0 extra agent overhead)
    if (runtimeInfo.debugPort) {
      const inputs: JdwpRedefineClassInput[] = [];
      for (const cls of targetClasses) {
        const bytecode = await fsp.readFile(cls.classFile);
        inputs.push({ className: cls.className, bytecode });
      }

      const jdwp = new JdwpClient({ host: "127.0.0.1", port: runtimeInfo.debugPort });
      try {
        const res = await jdwp.redefineClasses(inputs);
        return {
          ok: res.ok,
          serviceId,
          method: "jdwp",
          requiresRestart: res.requiresRestart,
          reasonCode: res.reasonCode,
          reasonName: res.reasonName,
          recommendation: res.recommendation,
          compileResult,
          reloadedClasses: res.redefinedClasses,
          durationMs: Date.now() - startedAt,
          message: res.message,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          serviceId,
          method: "jdwp",
          compileResult,
          reloadedClasses: [],
          durationMs: Date.now() - startedAt,
          message: `JDWP HotSwap failed on 127.0.0.1:${runtimeInfo.debugPort}: ${msg}`,
        };
      } finally {
        jdwp.close();
      }
    }

    // Path B: Arthas retransform fallback (explicitly retransform, NOT redefine, so watch/trace keep working)
    const target: ArthasAttachTarget = {
      serviceId,
      projectRoot: service.projectRoot,
      serviceName: service.name,
      pid: runtimeInfo.pid,
      javaBin,
      mainClass: service.mainClass,
    };

    const arthasRes = await this.arthasManager.execAction(target, {
      projectRoot: service.projectRoot,
      serviceName: service.name,
      action: "retransform",
      classFiles: targetClasses.map((c) => c.classFile),
    });

    const combinedText = `${arthasRes.text ?? ""} ${arthasRes.error ?? ""} ${arthasRes.message}`;
    const isStructural = !arthasRes.ok && ARTHAS_STRUCTURAL_ERROR_RE.test(combinedText);

    return {
      ok: arthasRes.ok,
      serviceId,
      method: "arthas-retransform",
      requiresRestart: isStructural ? true : undefined,
      reasonName: isStructural ? "RETRANSFORM_STRUCTURAL_CHANGE" : undefined,
      recommendation: isStructural ? HOTSWAP_RESTART_RECOMMENDATION : undefined,
      compileResult,
      reloadedClasses: arthasRes.ok ? targetClasses.map((c) => c.className) : [],
      durationMs: Date.now() - startedAt,
      message: arthasRes.ok
        ? `Hot-reloaded ${targetClasses.length} class(es) via Arthas retransform: ${targetClasses.map((c) => c.className).join(", ")}.`
        : isStructural
          ? `Arthas retransform rejected structural change: ${arthasRes.error || arthasRes.message}`
          : `Arthas retransform failed: ${arthasRes.error || arthasRes.message}`,
    };
  }
}
