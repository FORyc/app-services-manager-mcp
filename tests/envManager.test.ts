import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, it, expect, afterEach } from "vitest";
import {
  EnvManager,
  extractFrontendRequirement,
  extractJavaRequirement,
  parseJavaVersionOutput,
  MIRROR_PRESETS,
} from "../src/runtime/envManager.js";
import { DaemonServer } from "../src/daemon/server.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const daemons: DaemonServer[] = [];
const servers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.stop();
  while (servers.length) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Project Runtime Environment Dependency Management", () => {
  it("parses Java version outputs (JDK 8, 17, 21) and vendors cleanly", () => {
    const j8 = parseJavaVersionOutput('openjdk version "1.8.0_412"\nOpenJDK Runtime Environment (Temurin)');
    expect(j8).toEqual({ version: "1.8.0_412", major: 8, vendor: "Eclipse Temurin" });

    const j17 = parseJavaVersionOutput('openjdk version "17.0.10" 2024-01-16\nOpenJDK Runtime Environment Corretto-17.0.10');
    expect(j17).toEqual({ version: "17.0.10", major: 17, vendor: "Amazon Corretto" });

    const j21 = parseJavaVersionOutput('java version "21.0.3" 2024-04-16 LTS\nJava(TM) SE Runtime Environment');
    expect(j21).toEqual({ version: "21.0.3", major: 21, vendor: "Oracle JDK" });
  });

  it("extracts Java requirements from pom.xml/build.gradle and Frontend requirements from .nvmrc/package.json", async () => {
    const javaDir = await makeTempDir("spring-mcp-env-java-");
    await fs.writeFile(
      path.join(javaDir, "pom.xml"),
      "<project><properties><java.version>17</java.version></properties></project>",
      "utf8"
    );
    const javaReq = await extractJavaRequirement(javaDir);
    expect(javaReq.requiredJavaVersion).toBe("17");
    expect(javaReq.buildTool).toBe("maven");
    expect(javaReq.hasWrapper).toBe(false);

    const gradleDir = await makeTempDir("spring-mcp-env-gradle-");
    await fs.writeFile(
      path.join(gradleDir, "build.gradle.kts"),
      "java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }",
      "utf8"
    );
    const gradleReq = await extractJavaRequirement(gradleDir);
    expect(gradleReq.requiredJavaVersion).toBe("21");
    expect(gradleReq.buildTool).toBe("gradle");

    const feDir = await makeTempDir("spring-mcp-env-fe-");
    await fs.writeFile(path.join(feDir, ".nvmrc"), "20.18.0\n", "utf8");
    await fs.writeFile(path.join(feDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
    await fs.writeFile(path.join(feDir, "package.json"), JSON.stringify({ name: "web-ui" }), "utf8");
    const feReq = await extractFrontendRequirement(feDir);
    expect(feReq.requiredNodeVersion).toBe("20.18.0");
    expect(feReq.packageManager).toBe("pnpm");
    expect(feReq.hasNodeModules).toBe(false);
  });

  it("persists mirror presets and per-project/service overrides, and fails pre-flight on invalid runtime", async () => {
    const stateDir = await makeTempDir("spring-mcp-env-state-");
    const projDir = await makeTempDir("spring-mcp-env-proj-");
    const mgr = new EnvManager({ stateDir });

    const nodes = await mgr.detectNodes();
    expect(nodes.length).toBeGreaterThanOrEqual(1);

    await mgr.saveConfig({
      mirrors: { preset: "china" },
      project: { projectRoot: projDir, override: { javaHome: "/nonexistent/jdk-17" } },
      service: { projectRoot: projDir, serviceName: "api-svc", override: { javaHome: "/nonexistent/jdk-21" } },
    });

    // Reload from disk in a fresh EnvManager instance
    const mgr2 = new EnvManager({ stateDir });
    const cfg = await mgr2.loadConfig();
    expect(cfg.mirrors.nodeBaseUrl).toBe(MIRROR_PRESETS.china.nodeBaseUrl);

    // Service override takes precedence over project override, and invalid path triggers preflightError
    const eff = await mgr2.resolveEffectiveEnv({
      name: "api-svc",
      kind: "spring-boot",
      projectRoot: projDir,
      modulePath: ".",
      moduleDir: projDir,
      buildTool: "maven",
      port: 8080,
      actuatorBasePath: "/actuator",
      profiles: [],
    });
    expect(eff.javaHome).toBe("/nonexistent/jdk-21");
    expect(eff.preflightErrors.length).toBeGreaterThan(0);
    expect(eff.preflightErrors[0]).toContain("/nonexistent/jdk-21");
  });

  it("installs a managed runtime archive from a local mock HTTP server and exposes /api/env endpoints", async () => {
    const stateDir = await makeTempDir("spring-mcp-env-inst-");
    const fixtureSrc = await makeTempDir("spring-mcp-env-tar-");
    const mockMvnRoot = path.join(fixtureSrc, "apache-maven-3.9.9");
    await fs.mkdir(path.join(mockMvnRoot, "bin"), { recursive: true });
    await fs.writeFile(
      path.join(mockMvnRoot, "bin", "mvn"),
      "#!/bin/sh\necho 'Apache Maven 3.9.9'\n",
      { mode: 0o755 }
    );
    // Windows detection looks for bin/mvn.cmd (real Apache Maven distributions ship both).
    await fs.writeFile(
      path.join(mockMvnRoot, "bin", "mvn.cmd"),
      "@echo off\r\necho Apache Maven 3.9.9\r\n",
      "utf8"
    );
    const tarPath = path.join(fixtureSrc, "maven.tar.gz");
    await execFileAsync("tar", ["-czf", tarPath, "-C", fixtureSrc, "apache-maven-3.9.9"]);
    const tarBytes = await fs.readFile(tarPath);

    const mockServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/gzip", "content-length": tarBytes.byteLength });
      res.end(tarBytes);
    });
    servers.push(mockServer);
    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = mockServer.address();
    const mockPort = typeof addr === "object" && addr ? addr.port : 0;

    const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: true });
    daemons.push(daemon);
    const st = await daemon.start();
    const base = "http://127.0.0.1:" + st.port;

    const installRes = await fetch(base + "/api/env/install", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "maven",
        version: "3.9.9",
        downloadUrl: "http://127.0.0.1:" + mockPort + "/maven.tar.gz",
      }),
    });
    expect(installRes.status).toBe(202);
    const { job } = (await installRes.json()) as { job: { id: string } };

    // Wait for async install job to complete
    let doneJob: { status: string; installedPath?: string } | undefined;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const jobsRes = await fetch(base + "/api/env/install-jobs");
      const { jobs } = (await jobsRes.json()) as { jobs: Array<{ id: string; status: string; installedPath?: string }> };
      const found = jobs.find((j) => j.id === job.id);
      if (found && (found.status === "done" || found.status === "failed")) {
        doneJob = found;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(doneJob?.status).toBe("done");
    expect(doneJob?.installedPath).toContain(path.join("runtimes", "maven", "3.9.9"));

    // Verify GET /api/env detects the newly installed managed Maven
    const invRes = await fetch(base + "/api/env?refresh=1");
    expect(invRes.status).toBe(200);
    const inv = (await invRes.json()) as { mavens: Array<{ version: string; source: string }> };
    expect(inv.mavens.some((m) => m.source === "managed" && m.version === "3.9.9")).toBe(true);
  }, 30_000);
});
