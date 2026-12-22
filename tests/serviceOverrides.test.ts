import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, afterEach } from "vitest";
import { DaemonServer } from "../src/daemon/server.js";
import { applyServiceOverride, isOverrideEmpty, sanitizeOverride } from "../src/runtime/serviceOverrides.js";
import { sanitizeForLog } from "../src/runtime/systemLogger.js";
import type { DiscoveredService } from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mockScriptPath = path.resolve(__dirname, "fixtures", "mock-spring-app.mjs");

const tempDirs: string[] = [];
const daemons: DaemonServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.stop();
  while (tempDirs.length) {
    await fs.rm(tempDirs.pop()!, {
      recursive: true,
      force: true,
      maxRetries: process.platform === "win32" ? 10 : 0,
      retryDelay: 100,
    });
  }
});

function sampleService(over: Partial<DiscoveredService> = {}): DiscoveredService {
  return {
    name: "api",
    projectRoot: "/proj-a",
    modulePath: ".",
    moduleDir: "/proj-a",
    buildTool: "maven",
    port: 8080,
    actuatorBasePath: "/actuator",
    profiles: ["default"],
    defaultProfile: "default",
    jvmArgs: ["-Xmx256m"],
    programArgs: ["--spring.main.banner-mode=off"],
    env: { FROM_YAML: "yaml-val" },
    ...over,
  };
}

describe("Service parameter overrides", () => {
  it("applies UI overlay above yaml/idea fields and isolates by projectRoot+serviceName", () => {
    const base = sampleService();
    const applied = applyServiceOverride(base, {
      port: 9090,
      profile: "dev",
      jvmArgs: ["-Xmx1g"],
      env: { SECRET: "s3cr3t", FROM_YAML: "ui-val" },
    });
    expect(applied.port).toBe(9090);
    expect(applied.defaultProfile).toBe("dev");
    expect(applied.jvmArgs).toEqual(["-Xmx1g", "-Dserver.port=9090"]);
    expect(applied.env?.FROM_YAML).toBe("ui-val");
    expect(applied.env?.SECRET).toBe("s3cr3t");
    expect(applied.env?.SERVER_PORT).toBe("9090");
    expect(base.port).toBe(8080);
    expect(isOverrideEmpty(sanitizeOverride({}))).toBe(true);
  });

  it("redacts env values in system/audit sanitizer (keys only)", () => {
    const out = sanitizeForLog({
      env: { NACOS_ADDR: "127.0.0.1:8848", PASSWORD: "plain" },
      override: { env: { TOKEN: "abc" } },
    }) as Record<string, any>;
    expect(out.env).toEqual({ NACOS_ADDR: "***", PASSWORD: "***" });
    expect(out.override.env).toEqual({ TOKEN: "***" });
  });

  it("persists overrides in stateDir without touching the repo, and does not restart a running service", async () => {
    const stateDir = await makeTempDir("asm-ov-state-");
    const projectDir = await makeTempDir("asm-ov-proj-");
    const port = await getFreePort();
    await fs.writeFile(
      path.join(projectDir, ".app-services-mcp.yaml"),
      `services:
  demo-service:
    modulePath: .
    port: ${port}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]
    env:
      MOCK_PORT: "${port}"
      MOCK_APP_NAME: "OverrideApp"
`,
      "utf8"
    );

    const daemon = new DaemonServer({
      port: 0,
      stateDir,
      writeStateFile: false,
      persistProjects: true,
      initialProjects: [projectDir],
    });
    daemons.push(daemon);
    const st = await daemon.start();
    const base = `http://127.0.0.1:${st.port}`;

    const startRes = await fetch(`${base}/services/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectRoot: projectDir, serviceName: "demo-service", timeoutMs: 10000 }),
    });
    const started = (await startRes.json()) as { ready: boolean; service: { pid: number } };
    expect(started.ready).toBe(true);
    const pid = started.service.pid;

    const newPort = await getFreePort();
    const saveRes = await fetch(`${base}/api/overrides`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projectRoot: projectDir,
        serviceName: "demo-service",
        override: { port: newPort, env: { SECRET_TOKEN: "never-log-me" } },
      }),
    });
    const saved = (await saveRes.json()) as { pendingRestart: boolean; hasOverride: boolean };
    expect(saveRes.status).toBe(200);
    expect(saved.hasOverride).toBe(true);
    expect(saved.pendingRestart).toBe(true);

    const list = (await (await fetch(`${base}/services?projectRoot=${encodeURIComponent(projectDir)}`)).json()) as {
      services: Array<{ pid?: number; pendingRestart?: boolean; hasOverride?: boolean; port: number }>;
    };
    const svc = list.services.find((s) => s.hasOverride);
    expect(svc?.pendingRestart).toBe(true);
    expect(svc?.pid).toBe(pid);
    expect(svc?.port).toBe(newPort);

    const ideaXml = path.join(projectDir, ".idea", "workspace.xml");
    await expect(fs.access(ideaXml)).rejects.toThrow();
    const rawFile = await fs.readFile(path.join(stateDir, "service-overrides.json"), "utf8");
    expect(rawFile).toContain("SECRET_TOKEN");
    // JSON.stringify escapes Windows `\` as `\\`; compare the parsed path, not a raw substring.
    const persisted = JSON.parse(rawFile) as {
      overrides: Array<{ projectRoot: string; serviceName: string; env?: Record<string, string> }>;
    };
    expect(persisted.overrides).toHaveLength(1);
    expect(persisted.overrides[0].projectRoot).toBe(path.resolve(projectDir));
    expect(persisted.overrides[0].serviceName).toBe("demo-service");
    expect(persisted.overrides[0].env?.SECRET_TOKEN).toBe("never-log-me");

    const logs = (await (await fetch(`${base}/api/system-logs`)).json()) as {
      entries: Array<{ event: string; meta?: Record<string, unknown> }>;
    };
    const ovLog = logs.entries.find((e) => e.event === "service.override.save");
    expect(ovLog).toBeTruthy();
    const metaStr = JSON.stringify(ovLog?.meta ?? {});
    expect(metaStr).not.toContain("never-log-me");
    expect(metaStr).toContain("SECRET_TOKEN");

    const otherRoot = await makeTempDir("asm-ov-other-");
    await fs.writeFile(
      path.join(otherRoot, ".app-services-mcp.yaml"),
      `services:
  demo-service:
    modulePath: .
    port: 1
    command: ["true"]
`,
      "utf8"
    );
    await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: otherRoot }),
    });
    const otherOv = await (
      await fetch(
        `${base}/api/overrides?projectRoot=${encodeURIComponent(otherRoot)}&serviceName=demo-service`
      )
    ).json();
    expect(otherOv.hasOverride).toBe(false);
  });
});
