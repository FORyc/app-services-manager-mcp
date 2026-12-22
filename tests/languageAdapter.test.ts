import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { describe, it, expect, afterEach } from "vitest";
import {
  createDefaultLanguageRegistry,
  defaultLanguageRegistry,
  LanguageAdapterRegistry,
} from "../src/languages/registry.js";
import type { LanguageAdapter } from "../src/languages/types.js";
import { discoverServices } from "../src/discovery/scanner.js";
import { DaemonServer } from "../src/daemon/server.js";
import type { DiscoveredService, LogEntry } from "../src/types.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const tempDirs: string[] = [];
const daemons: DaemonServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.stop();
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Standardized Language Adapter Contract & Registry", () => {
  it("exposes built-in java and frontend adapters with full metadata & capabilities", () => {
    const meta = defaultLanguageRegistry.listMetadata();
    expect(meta.map((m) => m.id)).toEqual(["java", "frontend", "python", "go"]);

    const javaMeta = meta.find((m) => m.id === "java")!;
    expect(javaMeta.capabilities).toEqual({
      debug: true,
      fastCompile: true,
      hotReload: true,
      upstreamBuild: true,
      managedRuntimeInstall: true,
    });
    expect(javaMeta.dependencyConfigFields.map((f) => f.key)).toContain("mavenSettingsPath");
    expect(javaMeta.dependencyConfigFields.map((f) => f.key)).toContain("gradleInitScript");

    const feMeta = meta.find((m) => m.id === "frontend")!;
    expect(feMeta.capabilities.hotReload).toBe(true);
    expect(feMeta.dependencyConfigFields.map((f) => f.key)).toContain("npmrcPath");
  });

  it("handles built-in Java & Frontend readiness and error extraction accurately", () => {
    const javaAdapter = defaultLanguageRegistry.get("java")!;
    const feAdapter = defaultLanguageRegistry.get("frontend")!;

    const javaSvc: DiscoveredService = {
      name: "order-svc",
      kind: "spring-boot",
      projectRoot: "/tmp/p",
      modulePath: ".",
      moduleDir: "/tmp/p",
      buildTool: "maven",
      port: 8080,
      actuatorBasePath: "/actuator",
      profiles: [],
    };
    expect(defaultLanguageRegistry.findForService(javaSvc)?.id).toBe("java");
    expect(javaAdapter.detectReadiness(javaSvc, "Started OrderApp in 2.31 seconds").ready).toBe(true);
    expect(javaAdapter.detectReadiness(javaSvc, "Tomcat started on port 18080 (http)").port).toBe(18080);
    expect(javaAdapter.getDefaultHealthCheck(javaSvc).path).toBe("/actuator/health");

    const feSvc: DiscoveredService = {
      ...javaSvc,
      name: "web-app",
      kind: "frontend",
      buildTool: "npm",
      port: 5173,
      actuatorBasePath: "/",
    };
    expect(defaultLanguageRegistry.findForService(feSvc)?.id).toBe("frontend");
    const feReady = feAdapter.detectReadiness(feSvc, "  ➜  Local:   http://localhost:5174/");
    expect(feReady.ready).toBe(true);
    expect(feReady.port).toBe(5174);
    expect(feAdapter.getDefaultHealthCheck(feSvc).path).toBe("/");

    const entries: LogEntry[] = [
      {
        timestamp: new Date().toISOString(),
        level: "ERROR",
        phase: "runtime",
        stream: "stderr",
        message: "java.lang.IllegalStateException: Boom",
      },
      {
        timestamp: new Date().toISOString(),
        level: "ERROR",
        phase: "runtime",
        stream: "stderr",
        message: "\tat com.demo.OrderService.run(OrderService.java:42)",
      },
    ];
    const groups = defaultLanguageRegistry.extractErrors(javaSvc, entries);
    expect(groups.length).toBe(1);
    expect(groups[0].exceptionType).toBe("java.lang.IllegalStateException");
  });

  it("supports registering a custom third-party adapter end-to-end (discovery, readiness, errors, GET /api/languages)", async () => {
    const projDir = await makeTempDir("asm-lang-py-");
    await fs.writeFile(path.join(projDir, "pyproject.toml"), '[project]\nname = "fastapi-demo"\n', "utf8");

    const pythonMockAdapter: LanguageAdapter = {
      id: "python-mock",
      displayName: "Python (FastAPI Mock)",
      kind: "python-mock",
      priority: 30,
      supportedBuildTools: ["uv", "pip"],
      capabilities: {
        debug: true,
        fastCompile: false,
        hotReload: true,
        upstreamBuild: false,
        managedRuntimeInstall: false,
      },
      dependencyConfigFields: [
        { key: "pipConfPath", label: "pip.conf", kind: "file", extensions: [".conf", ".ini"] },
      ],
      matchesService: (svc) => (svc.kind as string) === "python-mock",
      discover: async ({ projectRoot }) => {
        try {
          await fs.access(path.join(projectRoot, "pyproject.toml"));
        } catch {
          return [];
        }
        return [
          {
            name: "fastapi-demo-mock",
            kind: "python-mock" as unknown as DiscoveredService["kind"],
            projectRoot,
            modulePath: ".",
            moduleDir: projectRoot,
            buildTool: "npm",
            port: 8000,
            actuatorBasePath: "/health",
            profiles: [],
            configSource: "scan",
          },
        ];
      },
      buildLaunchSpec: (svc) => ({
        command: process.execPath,
        args: ["-e", "console.log('Uvicorn running on http://127.0.0.1:8000')"],
        cwd: svc.moduleDir,
        env: process.env,
        shell: false,
      }),
      detectReadiness: (_svc, line) => {
        const m = /Uvicorn running on https?:\/\/[^:]+:(\d+)/i.exec(line);
        return m
          ? { ready: true, port: Number.parseInt(m[1], 10), reason: "Matched Uvicorn readiness" }
          : { ready: false };
      },
      getDefaultHealthCheck: () => ({ type: "http", path: "/health", expectedStatuses: [200] }),
      extractLogErrors: (entries) => {
        const hit = entries.find((e) => e.message.includes("ValueError:"));
        if (!hit) return [];
        return [
          {
            id: "py-mock-1",
            timestamp: hit.timestamp,
            exceptionType: "ValueError",
            message: hit.message,
            count: 1,
            firstSeen: hit.timestamp,
            lastSeen: hit.timestamp,
            lines: [hit.message],
            lineIndex: 0,
          },
        ];
      },
    };

    const customRegistry: LanguageAdapterRegistry = createDefaultLanguageRegistry().register(pythonMockAdapter);
    const disc = await discoverServices(projDir, { registry: customRegistry });
    expect(disc.services.map((s) => s.name)).toContain("fastapi-demo-mock");

    const pySvc = disc.services.find((s) => s.name === "fastapi-demo-mock")!;
    expect(customRegistry.findForService(pySvc)?.id).toBe("python-mock");
    expect(customRegistry.detectReadiness(pySvc, "INFO: Uvicorn running on http://127.0.0.1:8000")).toEqual({
      ready: true,
      port: 8000,
      reason: "Matched Uvicorn readiness",
    });
    const pyErrs = customRegistry.extractErrors(pySvc, [
      {
        timestamp: new Date().toISOString(),
        level: "ERROR",
        phase: "runtime",
        stream: "stderr",
        message: "ValueError: invalid port",
      },
    ]);
    expect(pyErrs).toHaveLength(1);
    expect(pyErrs[0].exceptionType).toBe("ValueError");

    // Verify GET /api/languages exposes the custom adapter alongside built-ins
    const stateDir = await makeTempDir("asm-lang-daemon-");
    const daemon = new DaemonServer({
      port: 0,
      stateDir,
      writeStateFile: false,
      persistProjects: false,
      languageRegistry: customRegistry,
    });
    daemons.push(daemon);
    const st = await daemon.start();
    const res = await fetch(`http://127.0.0.1:${st.port}/api/languages`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { languages: Array<{ id: string; displayName: string }> };
    expect(json.languages.map((l) => l.id)).toEqual(["java", "frontend", "python", "python-mock", "go"]);
  });

  it("scaffolds a new language adapter and test file cleanly via scripts/scaffold-language.mjs", async () => {
    const outDir = await makeTempDir("asm-scaffold-out-");
    const scriptPath = path.join(repoRoot, "scripts", "scaffold-language.mjs");
    const { stdout } = await execFileAsync(process.execPath, [
      scriptPath,
      "golang",
      "--name",
      "Go (Gin/Fiber)",
      "--out-dir",
      outDir,
    ]);
    expect(stdout).toContain("GolangLanguageAdapter");

    const adapterFile = await fs.readFile(path.join(outDir, "golangAdapter.ts"), "utf8");
    const testFile = await fs.readFile(path.join(outDir, "golangAdapter.test.ts"), "utf8");
    expect(adapterFile).toContain("export class GolangLanguageAdapter implements LanguageAdapter");
    expect(adapterFile).toContain('public readonly id = "golang";');
    expect(adapterFile).toContain('public readonly displayName = "Go (Gin/Fiber)";');
    expect(adapterFile).not.toContain("__PASCAL_NAME__");
    expect(testFile).toContain("GolangLanguageAdapter");
    expect(testFile).not.toContain("__ID__");
  });
});
