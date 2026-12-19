import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import {
  EnvManager,
  matchBuildToolByVersion,
  matchJdkByVersion,
  matchNodeByVersion,
  resolveConfigPath,
} from "../src/runtime/envManager.js";
import { buildMavenUpstreamArgs } from "../src/runtime/serviceManager.js";
import { FastCompiler, type ExecCommandFn } from "../src/java/fastCompiler.js";
import { DaemonServer } from "../src/daemon/server.js";
import type { DiscoveredService } from "../src/types.js";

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

describe("Per-Project Build Tool Version Overrides & Custom Dependency Config Files", () => {
  it("matches JDK, Maven/Gradle, and Node versions by exact, prefix, and major version", () => {
    const jdks = [
      { version: "21.0.4", major: 21, vendor: "Temurin", javaHome: "/jdks/21", javaBin: "/jdks/21/bin/java", source: "managed" as const },
      { version: "17.0.12", major: 17, vendor: "Temurin", javaHome: "/jdks/17", javaBin: "/jdks/17/bin/java", source: "managed" as const },
    ];
    expect(matchJdkByVersion(jdks, "17")?.javaHome).toBe("/jdks/17");
    expect(matchJdkByVersion(jdks, "21.0")?.javaHome).toBe("/jdks/21");
    expect(matchJdkByVersion(jdks, "11")).toBeUndefined();

    const mavens = [
      { kind: "maven" as const, version: "3.9.9", bin: "/mvn/3.9.9/bin/mvn", home: "/mvn/3.9.9", source: "managed" as const },
      { kind: "maven" as const, version: "3.8.8", bin: "/mvn/3.8.8/bin/mvn", home: "/mvn/3.8.8", source: "system" as const },
    ];
    expect(matchBuildToolByVersion(mavens, "3.9.9")?.bin).toBe("/mvn/3.9.9/bin/mvn");
    expect(matchBuildToolByVersion(mavens, "3.8")?.bin).toBe("/mvn/3.8.8/bin/mvn");
    expect(matchBuildToolByVersion(mavens, "4.0.0")).toBeUndefined();

    const nodes = [
      { version: "22.14.0", major: 22, nodeHome: "/node/22", nodeBin: "/node/22/bin/node", source: "managed" as const },
      { version: "20.18.1", major: 20, nodeHome: "/node/20", nodeBin: "/node/20/bin/node", source: "nvm" as const },
    ];
    expect(matchNodeByVersion(nodes, "v20")?.nodeHome).toBe("/node/20");
    expect(matchNodeByVersion(nodes, "22.14")?.nodeHome).toBe("/node/22");
    expect(matchNodeByVersion(nodes, "18")).toBeUndefined();
  });

  it("resolves relative & absolute config paths and validates missing files & missing versions during pre-flight", async () => {
    const stateDir = await makeTempDir("asm-ov-state-");
    const projDir = await makeTempDir("asm-ov-proj-");

    const settingsFile = path.join(projDir, "config", "settings-corp.xml");
    const localRepoDir = path.join(projDir, ".m2-local");
    const initGradleFile = path.join(projDir, "config", "init-corp.gradle");
    const npmrcFile = path.join(projDir, ".npmrc-corp");
    await fs.mkdir(path.join(projDir, "config"), { recursive: true });
    await fs.writeFile(settingsFile, "<settings/>", "utf8");
    await fs.writeFile(initGradleFile, "allprojects {}", "utf8");
    await fs.writeFile(npmrcFile, "registry=https://registry.npmmirror.com\n", "utf8");

    expect(resolveConfigPath(path.join("config", "settings-corp.xml"), projDir)).toBe(settingsFile);
    expect(resolveConfigPath(settingsFile, projDir)).toBe(settingsFile);

    const envMgr = new EnvManager({ stateDir, persistConfig: true });

    // 1. Valid relative config files + nonexistent local repo (warning only, not error)
    await envMgr.saveConfig({
      project: {
        projectRoot: projDir,
        override: {
          mavenSettingsPath: path.join("config", "settings-corp.xml"),
          mavenLocalRepo: ".m2-local",
          gradleInitScript: path.join("config", "init-corp.gradle"),
          gradleUserHome: ".gradle-home",
          npmrcPath: ".npmrc-corp",
        },
      },
    });

    const mavenSvc: DiscoveredService = {
      name: "order-svc",
      kind: "spring-boot",
      projectRoot: projDir,
      modulePath: ".",
      moduleDir: projDir,
      buildTool: "maven",
      port: 8080,
      actuatorBasePath: "/actuator",
      profiles: [],
    };
    const effMvn = await envMgr.resolveEffectiveEnv(mavenSvc);
    expect(effMvn.mavenSettingsPath).toBe(settingsFile);
    expect(effMvn.mavenLocalRepo).toBe(localRepoDir);
    expect(effMvn.preflightErrors.some((e) => e.includes("settings.xml"))).toBe(false);
    expect(effMvn.warnings.some((w) => w.includes("本地仓库"))).toBe(true);

    const gradleSvc: DiscoveredService = { ...mavenSvc, name: "pay-svc", buildTool: "gradle" };
    const effGradle = await envMgr.resolveEffectiveEnv(gradleSvc);
    expect(effGradle.gradleInitScript).toBe(initGradleFile);
    expect(effGradle.gradleUserHome).toBe(path.join(projDir, ".gradle-home"));
    expect(effGradle.env.GRADLE_USER_HOME).toBe(path.join(projDir, ".gradle-home"));

    const feSvc: DiscoveredService = {
      name: "web-app",
      kind: "frontend",
      projectRoot: projDir,
      modulePath: ".",
      moduleDir: projDir,
      buildTool: "npm",
      packageManager: "npm",
      port: 5173,
      actuatorBasePath: "/",
      profiles: [],
    };
    const effFe = await envMgr.resolveEffectiveEnv(feSvc);
    expect(effFe.npmrcPath).toBe(npmrcFile);
    expect(effFe.env.NPM_CONFIG_USERCONFIG).toBe(npmrcFile);
    expect(effFe.env.npm_config_userconfig).toBe(npmrcFile);

    // 2. Missing config files & unavailable version trigger pre-flight errors + diagnostic missing issues
    await envMgr.saveConfig({
      project: {
        projectRoot: projDir,
        override: {
          mavenVersion: "9.9.9-nonexistent",
          nodeVersion: "99",
          mavenSettingsPath: "does-not-exist-settings.xml",
          npmrcPath: "does-not-exist.npmrc",
        },
      },
    });
    const effBadMvn = await envMgr.resolveEffectiveEnv(mavenSvc);
    expect(effBadMvn.preflightErrors.some((e) => e.includes("9.9.9-nonexistent"))).toBe(true);
    expect(effBadMvn.preflightErrors.some((e) => e.includes("does-not-exist-settings.xml"))).toBe(true);

    const effBadFe = await envMgr.resolveEffectiveEnv(feSvc);
    expect(effBadFe.preflightErrors.some((e) => e.includes("99"))).toBe(true);
    expect(effBadFe.preflightErrors.some((e) => e.includes("does-not-exist.npmrc"))).toBe(true);

    const diag = await envMgr.diagnoseProject(projDir, "demo-proj", [mavenSvc, feSvc]);
    expect(diag.status).toBe("missing");
    expect(diag.effectiveConfig?.mavenSettingsExists).toBe(false);
    expect(diag.effectiveConfig?.npmrcExists).toBe(false);
    expect(diag.issues.some((i) => i.kind === "maven" && i.severity === "missing")).toBe(true);
    expect(diag.issues.some((i) => i.kind === "config" && i.severity === "missing")).toBe(true);
  });

  it("injects -s and -Dmaven.repo.local into buildMavenUpstreamArgs and FastCompiler (plus cache invalidation on settings.xml change)", async () => {
    const stateDir = await makeTempDir("asm-fc-state-");
    const projDir = await makeTempDir("asm-fc-proj-");
    const srcDir = path.join(projDir, "src", "main", "java", "com", "demo");
    const classesDir = path.join(projDir, "target", "classes", "com", "demo");
    await fs.mkdir(srcDir, { recursive: true });
    await fs.mkdir(classesDir, { recursive: true });

    const pomFile = path.join(projDir, "pom.xml");
    const settingsFile = path.join(projDir, "settings-custom.xml");
    const localRepo = path.join(projDir, "custom-m2");
    const javaFile = path.join(srcDir, "Demo.java");
    const classFile = path.join(classesDir, "Demo.class");

    await fs.writeFile(pomFile, "<project><artifactId>demo</artifactId></project>", "utf8");
    await fs.writeFile(settingsFile, "<settings><id>v1</id></settings>", "utf8");
    await fs.writeFile(javaFile, "package com.demo; public class Demo {}", "utf8");
    await fs.writeFile(classFile, Buffer.from([0xca, 0xfe, 0xba, 0xbe]));

    // 1. Verify buildMavenUpstreamArgs injection
    const upArgs = buildMavenUpstreamArgs("api-module", {
      mavenSettingsPath: settingsFile,
      mavenLocalRepo: localRepo,
    });
    expect(upArgs).toEqual([
      "-s",
      settingsFile,
      `-Dmaven.repo.local=${localRepo}`,
      "-pl",
      "api-module",
      "-am",
      "install",
      "-DskipTests",
    ]);

    // 2. Verify FastCompiler injects -s & -Dmaven.repo.local into compile + build-classpath,
    // and invalidates classpath cache when settings.xml content changes
    const envMgr = new EnvManager({ stateDir, persistConfig: false });
    await envMgr.saveConfig({
      project: {
        projectRoot: projDir,
        override: {
          mavenSettingsPath: settingsFile,
          mavenLocalRepo: localRepo,
        },
      },
    });

    const recordedCalls: Array<{ cmd: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const mockRunner: ExecCommandFn = async (cmd, args, opts) => {
      recordedCalls.push({ cmd, args: [...args], env: opts.env });
      const outArg = args.find((a) => a.startsWith("-Dmdep.outputFile="));
      if (outArg) {
        const outFile = outArg.slice("-Dmdep.outputFile=".length);
        await fs.writeFile(outFile, path.join(localRepo, "dep.jar"), "utf8");
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const compiler = new FastCompiler({
      stateDir,
      envManager: envMgr,
      commandRunner: mockRunner,
      mvndDetector: () => null,
    });

    const service: DiscoveredService = {
      name: "demo-svc",
      kind: "spring-boot",
      projectRoot: projDir,
      modulePath: ".",
      moduleDir: projDir,
      buildTool: "maven",
      port: 8080,
      actuatorBasePath: "/actuator",
      profiles: [],
    };

    // First compile initializes classpath cache via full mvn compile + dependency:build-classpath
    const r1 = await compiler.compileService(service, "demo/demo-svc", { mode: "auto" });
    expect(r1.ok).toBe(true);
    expect(r1.strategy).toBe("mvn");
    const compileCall = recordedCalls.find((c) => c.args.includes("compile"));
    const cpCall = recordedCalls.find((c) => c.args.includes("dependency:build-classpath"));
    expect(compileCall?.args).toContain("-s");
    expect(compileCall?.args).toContain(settingsFile);
    expect(compileCall?.args).toContain(`-Dmaven.repo.local=${localRepo}`);
    expect(cpCall?.args).toContain("-s");
    expect(cpCall?.args).toContain(settingsFile);
    expect(cpCall?.args).toContain(`-Dmaven.repo.local=${localRepo}`);

    // Touch Demo.java -> second compile uses javac-fast (cache hit)
    const future = new Date(Date.now() + 5000);
    await fs.utimes(javaFile, future, future);
    const r2 = await compiler.compileService(service, "demo/demo-svc", { mode: "auto" });
    expect(r2.ok).toBe(true);
    expect(r2.strategy).toBe("javac-fast");

    // Edit settings.xml -> classpath cache MUST invalidate and fall back to mvn compile
    await fs.writeFile(settingsFile, "<settings><id>v2-changed</id></settings>", "utf8");
    const r3 = await compiler.compileService(service, "demo/demo-svc", { mode: "auto" });
    expect(r3.ok).toBe(true);
    expect(r3.strategy).toBe("mvn");

    // 3. Verify Gradle compile injects --init-script and GRADLE_USER_HOME
    const initScript = path.join(projDir, "init-custom.gradle");
    const gradleHome = path.join(projDir, "custom-gradle-home");
    await fs.writeFile(initScript, "allprojects {}", "utf8");
    await envMgr.saveConfig({
      project: {
        projectRoot: projDir,
        override: {
          gradleInitScript: initScript,
          gradleUserHome: gradleHome,
        },
      },
    });
    recordedCalls.length = 0;
    const gradleService: DiscoveredService = { ...service, buildTool: "gradle" };
    const rGradle = await compiler.compileService(gradleService, "demo/gradle-svc", { mode: "auto" });
    expect(rGradle.ok).toBe(true);
    expect(rGradle.strategy).toBe("gradle");
    expect(recordedCalls[0].args).toContain("--init-script");
    expect(recordedCalls[0].args).toContain(initScript);
    expect(recordedCalls[0].env?.GRADLE_USER_HOME).toBe(gradleHome);
  });

  it("persists project overrides via /api/env/override and supports /api/fs/browse?mode=file&ext=.xml,.npmrc", async () => {
    const stateDir = await makeTempDir("asm-api-state-");
    const projDir = await makeTempDir("asm-api-proj-");
    const settingsPath = path.join(projDir, "settings-team.xml");
    const npmrcPath = path.join(projDir, ".npmrc");
    const ignoredTxt = path.join(projDir, "notes.txt");
    await fs.writeFile(settingsPath, "<settings/>", "utf8");
    await fs.writeFile(npmrcPath, "registry=https://registry.npmjs.org\n", "utf8");
    await fs.writeFile(ignoredTxt, "ignore me", "utf8");

    const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: true });
    daemons.push(daemon);
    const st = await daemon.start();
    const base = `http://127.0.0.1:${st.port}`;

    // 1. /api/fs/browse?mode=file&ext=.xml,.npmrc returns matching files and excludes notes.txt
    const browseRes = await fetch(
      `${base}/api/fs/browse?path=${encodeURIComponent(projDir)}&mode=file&ext=.xml,.npmrc`
    );
    expect(browseRes.status).toBe(200);
    const browseData = (await browseRes.json()) as { entries: Array<{ name: string; isDirectory: boolean }> };
    const fileNames = browseData.entries.filter((e) => !e.isDirectory).map((e) => e.name);
    expect(fileNames).toContain("settings-team.xml");
    expect(fileNames).toContain(".npmrc");
    expect(fileNames).not.toContain("notes.txt");

    // 2. /api/env/override persists custom config & /api/env/check returns it
    const saveRes = await fetch(`${base}/api/env/override`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        project: {
          projectRoot: projDir,
          override: {
            mavenVersion: "3.9.9",
            mavenSettingsPath: settingsPath,
            npmrcPath,
          },
        },
      }),
    });
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json()) as { ok: boolean; config: { projects: Record<string, { mavenSettingsPath?: string }> } };
    expect(saved.ok).toBe(true);
    expect(saved.config.projects[path.resolve(projDir)]?.mavenSettingsPath).toBe(settingsPath);

    const checkRes = await fetch(`${base}/api/env/check`);
    expect(checkRes.status).toBe(200);
  });
});
