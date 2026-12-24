import { DaemonServer } from "../src/daemon/server.js";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  moduleOrParentHasSpringBootMavenPlugin,
  parseMavenParentRelativePath,
  pomDeclaresSpringBootMavenPlugin,
} from "../src/discovery/mavenPlugin.js";
import {
  buildDirectJavaLaunchArgs,
  buildManifestMf,
  crc32,
  jarArtifactId,
  resolveJavaExecutable,
  sanitizeRuntimeClasspath,
  shouldUseDirectJavaLaunch,
  shouldUseManifestClasspath,
  splitClasspath,
  wrapManifest72,
  writeManifestClasspathJar,
} from "../src/java/directJavaLaunch.js";
import { buildExecution, runBuildProcess } from "../src/runtime/projectBuilder.js";
import { TaskQueue } from "../src/runtime/taskQueue.js";
import { FastCompiler } from "../src/java/fastCompiler.js";
import * as directLaunch from "../src/java/directJavaLaunch.js";
import {
  isMainClassCompiled,
  mainClassToClassFile,
  ServiceManager,
} from "../src/runtime/serviceManager.js";
import type { CompileServiceResult, DiscoveredService } from "../src/types.js";

const tempDirs: string[] = [];
const managers: ServiceManager[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFixture(base: string, rel: string, content: string): Promise<void> {
  const full = path.join(base, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, "utf8");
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

async function seedClasspathCache(
  stateDir: string,
  moduleDir: string,
  pomContent: string,
  depClasspath: string
): Promise<void> {
  const hash = crypto.createHash("sha256").update(path.resolve(moduleDir)).digest("hex").slice(0, 16);
  const cacheDir = path.join(stateDir, "cache", "classpath");
  await fs.mkdir(cacheDir, { recursive: true });
  const contentHash = crypto.createHash("sha256").update(pomContent).digest("hex");
    const pomHash = crypto.createHash("sha256").update("dfs-v2:" + contentHash).digest("hex");
  await fs.writeFile(
    path.join(cacheDir, `${hash}.json`),
    JSON.stringify({
      pomPath: path.join(moduleDir, "pom.xml"),
      pomMtimeMs: Date.now(),
      pomHash,
      classpath: depClasspath,
      generatedAt: new Date().toISOString(),
    }) + "\n",
    "utf8"
  );
}

async function writeFakeJre(root: string, port: number): Promise<string> {
  const jreHome = path.join(root, "fake-jre");
  const bin = path.join(jreHome, "bin");
  await fs.mkdir(bin, { recursive: true });
  const js = path.join(bin, "java.js");
  await fs.writeFile(
    js,
    `const http = require("http");
const args = process.argv.slice(2);
console.log("JAVA_ARGS=" + JSON.stringify(args));
const srv = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ status: "UP" }));
});
srv.listen(${port}, "127.0.0.1", () => {
  console.log("Started DirectJavaApp in 0.12 seconds");
});
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
process.on("SIGINT", () => srv.close(() => process.exit(0)));
`,
    "utf8"
  );
  const sh = `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(js)} "$@"\n`;
  await fs.writeFile(path.join(bin, "java"), sh, { mode: 0o755 });
  await fs.writeFile(
    path.join(bin, "java.cmd"),
    `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`,
    "utf8"
  );
  return jreHome;
}

async function writeFakeMvnw(root: string, port: number): Promise<void> {
  const probe = path.join(root, "fake-mvn.mjs");
  await fs.writeFile(
    probe,
    `import http from "node:http";
console.log("MVN_ARGS=" + JSON.stringify(process.argv.slice(2)));
const srv = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ status: "UP" }));
});
srv.listen(${port}, "127.0.0.1", () => {
  console.log("Started PluginApp in 0.12 seconds");
});
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
process.on("SIGINT", () => srv.close(() => process.exit(0)));
`,
    "utf8"
  );
  const sh = `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(probe)} "$@"\n`;
  await fs.writeFile(path.join(root, "mvnw"), sh, { mode: 0o755 });
  await fs.writeFile(
    path.join(root, "mvnw.cmd"),
    `@echo off\r\n"${process.execPath}" "${probe}" %*\r\n`,
    "utf8"
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (managers.length > 0) {
    await managers.pop()!.shutdownAll();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

describe("spring-boot-maven-plugin detection", () => {
  it("detects plugin blocks and ignores comments / dependencies", () => {
    expect(
      pomDeclaresSpringBootMavenPlugin(
        `<project><build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>`
      )
    ).toBe(true);
    expect(
      pomDeclaresSpringBootMavenPlugin(
        `<project><build><pluginManagement><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></pluginManagement></build></project>`
      )
    ).toBe(true);
    expect(
      pomDeclaresSpringBootMavenPlugin(
        `<project><!-- <plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin> --><artifactId>app</artifactId></project>`
      )
    ).toBe(false);
    expect(
      pomDeclaresSpringBootMavenPlugin(
        `<project><dependencies><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>`
      )
    ).toBe(false);
  });

  it("parses parent relativePath default, empty, and custom", () => {
    expect(parseMavenParentRelativePath(`<project><artifactId>x</artifactId></project>`)).toBeUndefined();
    expect(
      parseMavenParentRelativePath(
        `<project><parent><groupId>g</groupId><artifactId>p</artifactId><version>1</version></parent></project>`
      )
    ).toBe("../pom.xml");
    expect(
      parseMavenParentRelativePath(
        `<project><parent><groupId>g</groupId><artifactId>p</artifactId><version>1</version><relativePath/></parent></project>`
      )
    ).toBeUndefined();
    expect(
      parseMavenParentRelativePath(
        `<project><parent><relativePath>../../company-parent/pom.xml</relativePath></parent></project>`
      )
    ).toBe("../../company-parent/pom.xml");
  });

  it("walks module POM then parent POM for the plugin", async () => {
    const root = await makeTempDir("asm-pom-plugin-");
    await writeFixture(
      root,
      "pom.xml",
      `<project>
  <artifactId>parent</artifactId>
  <modules><module>svc</module></modules>
  <build><pluginManagement><plugins>
    <plugin><groupId>org.springframework.boot</groupId><artifactId>spring-boot-maven-plugin</artifactId></plugin>
  </plugins></pluginManagement></build>
</project>`
    );
    await writeFixture(
      root,
      "svc/pom.xml",
      `<project>
  <parent><groupId>g</groupId><artifactId>parent</artifactId><version>1</version></parent>
  <artifactId>svc</artifactId>
</project>`
    );
    expect(await moduleOrParentHasSpringBootMavenPlugin(path.join(root, "svc"), root)).toBe(true);

    const bare = await makeTempDir("asm-pom-bare-");
    await writeFixture(bare, "pom.xml", `<project><artifactId>parent</artifactId><modules><module>svc</module></modules></project>`);
    await writeFixture(
      bare,
      "svc/pom.xml",
      `<project><parent><groupId>g</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>svc</artifactId></project>`
    );
    expect(await moduleOrParentHasSpringBootMavenPlugin(path.join(bare, "svc"), bare)).toBe(false);
  });
});

describe("direct java launch helpers", () => {
  it("uses java -cp only when Maven, no plugin, and mainClass is known", () => {
    expect(
      shouldUseDirectJavaLaunch({
        buildTool: "maven",
        hasSpringBootMavenPlugin: false,
        mainClass: "com.demo.App",
      })
    ).toBe(true);
    expect(
      shouldUseDirectJavaLaunch({
        buildTool: "maven",
        hasSpringBootMavenPlugin: true,
        mainClass: "com.demo.App",
      })
    ).toBe(false);
    expect(
      shouldUseDirectJavaLaunch({
        buildTool: "maven",
        hasSpringBootMavenPlugin: false,
        mainClass: undefined,
      })
    ).toBe(false);
    expect(
      shouldUseDirectJavaLaunch({
        buildTool: "gradle",
        hasSpringBootMavenPlugin: false,
        mainClass: "com.demo.App",
      })
    ).toBe(false);
  });

  it("shortens classpath on Windows always, and on other OS when MANIFEST", () => {
    expect(shouldUseManifestClasspath("NONE", "win32")).toBe(true);
    expect(shouldUseManifestClasspath(undefined, "win32")).toBe(true);
    expect(shouldUseManifestClasspath("MANIFEST", "linux")).toBe(true);
    expect(shouldUseManifestClasspath("NONE", "linux")).toBe(false);
    expect(shouldUseManifestClasspath(undefined, "darwin")).toBe(false);
  });

  it("wraps MANIFEST.MF lines at 72 bytes and builds Class-Path with file URLs", () => {
    const long = "A".repeat(80);
    const wrapped = wrapManifest72(long);
    const lines = wrapped.trimEnd().split("\r\n");
    expect(Buffer.from(lines[0], "utf8").length).toBeLessThanOrEqual(72);
    expect(lines[1].startsWith(" ")).toBe(true);

    const mf = buildManifestMf(["/tmp/app/target/classes", "/tmp/lib/foo.jar"]);
    expect(mf).toContain("Manifest-Version: 1.0");
    expect(mf).toContain("Class-Path:");
    // Windows file:///D:/... URLs exceed 72 bytes, so wrapManifest72 splits
    // "foo.jar" across a continuation line ("foo.ja" + "\r\n r"). JAR spec
    // concatenates by dropping the newline+space; assert the reconstructed value.
    const unwrapped = mf.replace(/\r\n /g, "");
    expect(unwrapped).toContain("foo.jar");
    expect(mf.endsWith("\r\n\r\n") || mf.endsWith("\r\n")).toBe(true);
  });

  it.skipIf(process.platform !== "win32")("encodes Windows drive paths and wraps the manifest", () => {
    const name = "space dir/".repeat(12);
    const mf = buildManifestMf(["C:\\" + name.replaceAll("/", "\\") + "dep.jar"]);
    expect(mf.replaceAll("\r\n ", "")).toContain("file:///C:/" + "space%20dir/".repeat(12) + "dep.jar");
    expect(mf.split("\r\n").every(line => Buffer.byteLength(line) <= 72)).toBe(true);
  });

  it("writes a Manifest-only classpath JAR that JVM classloaders can read", async () => {
    const dir = await makeTempDir("asm-cp-jar-");
    const classesDir = path.join(dir, "target", "classes");
    const depJar = path.join(dir, "dep.jar");
    await fs.mkdir(classesDir, { recursive: true });
    await fs.writeFile(depJar, "jar");
    const dest = path.join(dir, "classpath.jar");
    await writeManifestClasspathJar([classesDir, depJar], dest);
    const buf = await fs.readFile(dest);
    expect(crc32(Buffer.from("hi"))).toBeTypeOf("number");
    const text = buf.toString("utf8");
    expect(text).toContain("META-INF/MANIFEST.MF");
    expect(text).toContain("Class-Path:");
    expect(text).toContain("dep.jar");
  });

  it("builds java argv as java <jvmArgs> -Dspring.profiles.active -cp <cp> <main> <progArgs>", () => {
    const args = buildDirectJavaLaunchArgs({
      jvmArgs: ["-Xmx256m", "-Didea.flag=yes"],
      profile: "dev",
      classpathOrJar: "/tmp/cp.jar",
      mainClass: "com.example.App",
      programArgs: ["--feature.x=on"],
    });
    expect(args).toEqual([
      "-Xmx256m",
      "-Didea.flag=yes",
      "-Dspring.profiles.active=dev",
      "-cp",
      "/tmp/cp.jar",
      "com.example.App",
      "--feature.x=on",
    ]);
    const dup = buildDirectJavaLaunchArgs({
      jvmArgs: ["-Dspring.profiles.active=local"],
      profile: "dev",
      classpathOrJar: "cp",
      mainClass: "M",
      programArgs: [],
    });
    expect(dup.filter((a) => a.startsWith("-Dspring.profiles.active="))).toEqual([
      "-Dspring.profiles.active=local",
    ]);
  });

  it("prefers javaHome bin when resolving the java executable", async () => {
    const jre = await makeTempDir("asm-jre-");
    await writeFakeJre(jre, 1);
    const javaHome = path.join(jre, "fake-jre");
    const resolved = resolveJavaExecutable({ javaHome });
    expect(resolved.startsWith(path.join(javaHome, "bin"))).toBe(true);
    expect(resolveJavaExecutable({ javaBin: "/opt/jdk/bin/java" })).toBe("/opt/jdk/bin/java");
  });
});

describe("FastCompiler.resolveMavenRuntimeClasspath", () => {
  it("冷缓存和已有缓存均优先使用同一 reactor 中坐标匹配的编译输出", async () => {
    const root = await makeTempDir("asm-reactor-");
    const stateDir = await makeTempDir("asm-reactor-state-");
    const repo = await makeTempDir("asm-custom-repo-");
    const parent = "<parent><groupId>org.demo</groupId><artifactId>root</artifactId><version>${revision}</version></parent>";
    await writeFixture(root, "pom.xml", `<project><groupId>org.demo</groupId><artifactId>root</artifactId>
      <packaging>pom</packaging><version>\${revision}</version><properties><revision>1-SNAPSHOT</revision></properties>
      <modules><module>app</module><module>domain</module><module>.</module>
        <module>${path.join(root, "unlisted")}</module><module>outside</module></modules></project>`);
    await writeFixture(root, "app/pom.xml", `<project>${parent}<artifactId>app</artifactId></project>`);
    await writeFixture(root, "domain/pom.xml", `<project>${parent}<artifactId>api</artifactId></project>`);
    await writeFixture(root, "domain/target/classes/DiscountChange.class", "fixture");
    await writeFixture(root, "unlisted/pom.xml", `<project>${parent}<artifactId>external</artifactId></project>`);
    await writeFixture(root, "unlisted/target/classes/Unused.class", "fixture");
    const outside = await makeTempDir("asm-outside-reactor-");
    await writeFixture(outside, "pom.xml", "<project><groupId>org.demo</groupId><artifactId>outside</artifactId><version>1</version></project>");
    await writeFixture(outside, "target/classes/Outside.class", "fixture");
    await fs.symlink(outside, path.join(root, "outside"), "junction");
    const jar = path.join(repo, "org/demo/api/1-SNAPSHOT/api-1-SNAPSHOT.jar");
    const others = [
      path.join(repo, "org/demo/outside/1/outside-1.jar"),
      path.join(repo, "net/org/demo/api/1-SNAPSHOT/api-1-SNAPSHOT.jar"),
      path.join(repo, "org/demo/api/2/api-2.jar"),
      jar.replace(".jar", "-native.jar"),
      path.join(repo, "org/demo/external/1-SNAPSHOT/external-1-SNAPSHOT.jar"),
    ];
    const runner = vi.fn(async (_cmd: string, args: string[]) => {
      const flag = "-Dmdep.outputFile=";
      const out = args.find(arg => arg.startsWith(flag))!.slice(flag.length);
      await fs.writeFile(out, [jar, ...others].join(path.delimiter));
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const compiler = new FastCompiler({ stateDir, commandRunner: runner });
    const service: DiscoveredService = {
      name: "app",
      kind: "spring-boot",
      projectRoot: root,
      modulePath: "app",
      moduleDir: path.join(root, "app"),
      buildTool: "maven",
      profiles: [],
      port: 8080,
      actuatorBasePath: "/actuator",
    };
    const resolve = async () => splitClasspath(await compiler.resolveMavenRuntimeClasspath(service, { mavenLocalRepo: repo }));
    const original = [jar, ...others].sort();
    const classes = path.join(root, "domain/target/classes");
    const expected = [path.join(root, "app/target/classes"), ...original.map(entry => entry === jar ? classes : entry)];
    expect(await resolve()).toEqual(expected);
    expect(await resolve()).toEqual(expected);
    await fs.rename(classes, classes + "-saved");
    expect(await resolve()).toEqual([expected[0], ...original]);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("reuses classpath cache and prepends target/classes, honoring settings fingerprint", async () => {
    const stateDir = await makeTempDir("asm-cp-state-");
    const projectDir = await makeTempDir("asm-cp-proj-");
    const pomContent = "<project><artifactId>demo</artifactId></project>";
    await writeFixture(projectDir, "pom.xml", pomContent);
    const depJar = path.join(projectDir, "lib", "spring.jar");
    await writeFixture(projectDir, "lib/spring.jar", "x");
    await seedClasspathCache(stateDir, projectDir, pomContent, depJar);

    const compiler = new FastCompiler({
      stateDir,
      commandRunner: async () => {
        throw new Error("Maven should not be invoked when classpath cache is valid");
      },
    });
    const svc: DiscoveredService = {
      name: "demo",
      kind: "spring-boot",
      projectRoot: projectDir,
      modulePath: ".",
      moduleDir: projectDir,
      buildTool: "maven",
      port: 8080,
      actuatorBasePath: "/actuator",
      profiles: [],
      mainClass: "com.example.App",
    };
    const cp = await compiler.resolveMavenRuntimeClasspath(svc);
    const parts = splitClasspath(cp);
    expect(parts[0]).toBe(path.join(projectDir, "target", "classes"));
    expect(parts).toContain(depJar);
  });

  it("parses Maven artifact ids from jar filenames", () => {
    expect(jarArtifactId("/repo/slf4j-log4j12-1.7.26.jar")).toBe("slf4j-log4j12");
    expect(jarArtifactId("logback-classic-1.1.11.jar")).toBe("logback-classic");
    expect(jarArtifactId("log4j-over-slf4j-1.7.26.jar")).toBe("log4j-over-slf4j");
    expect(jarArtifactId("log4j-1.2.17.jar")).toBe("log4j");
    expect(jarArtifactId("spring-boot-starter-logging-1.5.20.RELEASE.jar")).toBe(
      "spring-boot-starter-logging"
    );
  });

  it("strips test jars and SLF4J/log4j bridging loops from java -cp classpath", () => {
    const sep = path.sep;
    const repo = ["C:", "repo"].join(sep);
    const jars = [
      `${repo}${sep}target${sep}classes`,
      `${repo}${sep}slf4j-api-1.7.26.jar`,
      `${repo}${sep}slf4j-log4j12-1.7.26.jar`,
      `${repo}${sep}logback-classic-1.1.11.jar`,
      `${repo}${sep}logback-core-1.1.11.jar`,
      `${repo}${sep}log4j-over-slf4j-1.7.26.jar`,
      `${repo}${sep}log4j-1.2.17.jar`,
      `${repo}${sep}spring-boot-starter-logging-1.5.20.RELEASE.jar`,
      `${repo}${sep}junit-4.12.jar`,
      `${repo}${sep}mockito-core-2.23.4.jar`,
      `${repo}${sep}foo-1.0-tests.jar`,
      `${repo}${sep}business-core-1.0.jar`,
    ];
    const { entries, dropped } = sanitizeRuntimeClasspath(jars);
    const names = entries.map((e) => path.basename(e));
    expect(names).toContain("classes");
    expect(names).toContain("slf4j-api-1.7.26.jar");
    expect(names).toContain("logback-classic-1.1.11.jar");
    expect(names).toContain("logback-core-1.1.11.jar");
    expect(names).toContain("log4j-over-slf4j-1.7.26.jar");
    expect(names).toContain("spring-boot-starter-logging-1.5.20.RELEASE.jar");
    expect(names).toContain("business-core-1.0.jar");
    expect(names).not.toContain("slf4j-log4j12-1.7.26.jar");
    expect(names).not.toContain("log4j-1.2.17.jar");
    expect(names).not.toContain("junit-4.12.jar");
    expect(names).not.toContain("mockito-core-2.23.4.jar");
    expect(names).not.toContain("foo-1.0-tests.jar");
    expect(dropped.some((d) => d.reason === "test-scoped")).toBe(true);
    expect(dropped.some((d) => d.reason === "slf4j-binding-conflict" || d.reason === "log4j-over-slf4j-loop")).toBe(
      true
    );
  });

  it("drops slf4j-log4j12 when only log4j-over-slf4j is present (no logback)", () => {
    const jars = [
      "/repo/slf4j-log4j12-1.7.26.jar",
      "/repo/log4j-over-slf4j-1.7.26.jar",
      "/repo/slf4j-api-1.7.26.jar",
    ];
    const { entries } = sanitizeRuntimeClasspath(jars);
    const names = entries.map((e) => path.basename(e));
    expect(names).toEqual(["log4j-over-slf4j-1.7.26.jar", "slf4j-api-1.7.26.jar"]);
  });

  it("运行时 classpath 报告脱敏的首条 Maven 错误，缺输出时保留原提示", async () => {
    const root = await makeTempDir("asm-cp-error-");
    await writeFixture(root, "pom.xml", "<project><artifactId>sample</artifactId></project>");
    const svc: DiscoveredService = {
      name: "sample", kind: "spring-boot", projectRoot: root, moduleDir: root, modulePath: ".",
      buildTool: "maven", port: 8080, actuatorBasePath: "/actuator", profiles: [],
    };
    for (const stream of ["stdout", "stderr"]) {
      const compiler = new FastCompiler({ stateDir: root, commandRunner: async () => ({
        exitCode: 1, stdout: "", stderr: "", [stream]: "[INFO] Scanning\n[ERROR]  \n[ERROR] Could not resolve dependencies: demo:core:1-SNAPSHOT from https://sample:private@repo.invalid password=private\n[ERROR] 次要错误",
      }) });
      const err = await compiler.resolveMavenRuntimeClasspath(svc).catch((error: Error) => error.message);
      expect(err).toContain("Could not resolve dependencies: demo:core:1-SNAPSHOT");
      expect(err).not.toMatch(/private|次要错误/);
    }
    const streamed = new FastCompiler({ stateDir: root, commandRunner: async (_bin, _args, options) => {
      options.onLine?.("[ERROR] Could not resolve first:artifact");
      return {exitCode: 1, stdout: "x".repeat(32768), stderr: "[ERROR] 次要错误"};
    } });
    await expect(streamed.resolveMavenRuntimeClasspath(svc)).rejects.toThrow("Could not resolve first:artifact");
    const empty = new FastCompiler({ stateDir: root, commandRunner: async () => ({exitCode: 0, stdout: "", stderr: ""}) });
    await expect(empty.resolveMavenRuntimeClasspath(svc)).rejects.toThrow("did not produce a cache");
  });

  it("启动接口和系统日志保留 classpath 的具体失败，后台刷新失败不影响编译结果", async () => {
    const root = await makeTempDir("asm-start-cp-");
    const stateDir = await makeTempDir("asm-start-cp-state-");
    await writeFixture(root, "pom.xml", "<project><artifactId>sample</artifactId></project>");
    await writeFixture(root, "src/main/java/demo/App.java", "package demo;\n@SpringBootApplication\npublic class App {}");
    await writeFixture(root, "src/main/resources/application.yml", "server:\n  port: " + await getFreePort());
    await writeFixture(root, ".run/App.run.xml", '<component name="ProjectRunConfigurationManager"><configuration name="App" type="SpringBootApplicationConfigurationType" factoryName="Spring Boot"><option name="SPRING_BOOT_MAIN_CLASS" value="demo.App" /></configuration></component>');
    await writeFixture(root, "target/classes/demo/App.class", "fixture");
    const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false });
    const compiler = new FastCompiler({stateDir, mvndDetector: () => null, commandRunner: async (_bin, args) =>
      args.includes("compile") ? {exitCode: 0, stdout: "", stderr: ""} :
      {exitCode: 1, stdout: "[ERROR]\n[ERROR] Could not resolve dependencies: demo:missing:1-SNAPSHOT token=test-private", stderr: ""} });
    vi.spyOn(daemon.manager.fastCompiler, "resolveMavenRuntimeClasspath").mockImplementation(compiler.resolveMavenRuntimeClasspath.bind(compiler));
    vi.spyOn(daemon.envManager, "resolveEffectiveEnv").mockResolvedValue({env: {}, warnings: [], preflightErrors: []});
    try {
      const base = "http://127.0.0.1:" + (await daemon.start()).port;
      const { services } = await daemon.manager.importProject(root);
      const response = await fetch(base + "/services/start", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectRoot: root, serviceName: services[0].name }),
      });
      const reason = "Could not resolve dependencies: demo:missing:1-SNAPSHOT";
      const body = await response.json();
      expect(body.error ?? body.message).toContain(reason);
      const logs = await (await fetch(base + "/api/system-logs?keyword=demo%3Amissing")).json();
      expect(logs.entries.some((entry: { message: string }) => entry.message.includes(reason))).toBe(true);
      expect(JSON.stringify([body, logs.entries])).not.toContain("test-private");
      const svc = { ...services[0], projectRoot: root, moduleDir: root };
      expect((await compiler.compileService(svc, services[0].serviceId, {mode: "auto"})).ok).toBe(true);
    } finally { await daemon.stop(); }
  });

  it("asks Maven dependency:build-classpath for runtime scope, not test", async () => {
    const projectDir = await makeTempDir("asm-cp-scope-");
    const stateDir = await makeTempDir("asm-cp-scope-state-");
    await writeFixture(projectDir, "pom.xml", "<project><artifactId>demo</artifactId></project>");
    const common = path.join(projectDir, "io/netty/netty-common/4/netty-common-4.jar");
    const all = path.join(projectDir, "io/netty/netty-all/1/netty-all-1.jar");
    const native = path.join(projectDir, "io/netty/native/1/native-1-linux-x86_64.jar");
    const reactor = path.join(projectDir, "shared/target/shared-1-shaded.jar");
    const recorded: string[][] = [];
    const compiler = new FastCompiler({
      stateDir,
      commandRunner: async (_cmd, args) => {
        recorded.push([...args]);
        const outArg = args.find((a) => a.startsWith("-Dmdep.outputFile="));
        if (outArg) {
          const outFile = outArg.slice("-Dmdep.outputFile=".length);
          await fs.mkdir(path.dirname(outFile), { recursive: true });
          await fs.writeFile(outFile + ".tree", [
            "+- org:shared:jar:shaded:1:compile",
            "+- io.netty:native:jar:linux-x86_64:1:runtime",
            "+- org:test-only:jar:1:test",
            "+- org:optional:jar:1:compile (optional)",
            "+- org:redisson:jar:1:compile",
            "|  \\- io.netty:netty-common:jar:4:runtime",
            "\\- org:starter:jar:1:compile",
            "   \\- io.netty:netty-all:jar:1:runtime",
          ].join("\n"));
          await fs.writeFile(outFile, [all, native, common, reactor].join(path.delimiter), "utf8");
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    const svc: DiscoveredService = {
      name: "demo",
      kind: "spring-boot",
      projectRoot: projectDir,
      modulePath: ".",
      moduleDir: projectDir,
      buildTool: "maven",
      port: 8080,
      actuatorBasePath: "/actuator",
      profiles: [],
    };
    const entries = (await compiler.resolveMavenRuntimeClasspath(svc)).split(path.delimiter);
    expect(entries).toEqual([path.join(projectDir, "target", "classes"), reactor, native, common, all]);
    const cpCall = recorded.find((a) => a.includes("dependency:build-classpath"));
    expect(cpCall).toBeDefined();
    expect(cpCall).toContain("-DincludeScope=runtime");
    expect(cpCall?.some((a) => a.includes("includeScope=compile") || a.includes("includeScope=test"))).toBe(
      false
    );
  });
});

describe("ServiceManager launch switching", () => {
  it("致命启动日志触发快速失败并终止仍在运行的子进程", async () => {
    const root = await makeTempDir("asm-fatal-");
    await writeFixture(root, "pom.xml", "<project><artifactId>demo</artifactId></project>");
    await writeFixture(root, "fatal.cjs", [
      'require("node:fs").writeFileSync("child.pid", String(process.pid));',
      'console.error("APPLICATION FAILED TO START");',
      'setInterval(() => {}, 1000);',
    ].join("\n"));
    await writeFixture(root, ".spring-mcp.yaml", [
      "services:", "  demo:", "    modulePath: .", `    port: ${await getFreePort()}`,
      `    command: [${JSON.stringify(process.execPath)}, "fatal.cjs"]`,
    ].join("\n"));
    const manager = new ServiceManager([root], { stateDir: root });
    managers.push(manager);
    const started = Date.now();
    const result = await manager.startService({ projectRoot: root, serviceName: "demo", timeoutMs: 60000 });
    expect(Date.now() - started).toBeLessThan(25000);
    expect(result.ready).toBe(false);
    expect(result.message).toContain("APPLICATION FAILED TO START");
    const pid = Number(await fs.readFile(path.join(root, "child.pid"), "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 });
  });
  it.each(["普通", "Manifest"])("使用%s classpath 启动 IDEA 主类并加载工作区依赖", async (mode) => {
    if (mode === "普通") vi.spyOn(directLaunch, "shouldUseManifestClasspath").mockReturnValue(false);
    const rootDir = await makeTempDir("asm-java-cp-");
    const stateDir = await makeTempDir("asm-java-cp-state-");
    const port = await getFreePort();
    await writeFakeJre(rootDir, port);

    const parentPom = `<project><groupId>g</groupId><artifactId>mall-parent</artifactId><version>1</version>
      <modules><module>order-service</module><module>domain</module></modules></project>`;
    const modulePom = `<project>
  <parent><groupId>g</groupId><artifactId>mall-parent</artifactId><version>1</version></parent>
  <artifactId>order-service</artifactId>
</project>`;
    await writeFixture(rootDir, "pom.xml", parentPom);
    await writeFixture(rootDir, "order-service/pom.xml", modulePom);
    await writeFixture(
      rootDir,
      "order-service/src/main/java/com/example/order/OrderApplication.java",
      `package com.example.order;
import org.springframework.boot.autoconfigure.SpringBootApplication;
@SpringBootApplication
public class OrderApplication {}`
    );
    await writeFixture(
      rootDir,
      "order-service/src/main/resources/application.yml",
      `spring:
  application:
    name: order-service
server:
  port: ${port}
`
    );
    await writeFixture(
      rootDir,
      ".run/OrderApplication.run.xml",
      `<component name="ProjectRunConfigurationManager">
  <configuration name="OrderApplication" type="SpringBootApplicationConfigurationType" factoryName="Spring Boot">
    <module name="order-service" />
    <option name="SPRING_BOOT_MAIN_CLASS" value="com.example.order.OrderApplication" />
    <option name="ACTIVE_PROFILES" value="dev" />
    <option name="VM_PARAMETERS" value="-Xmx256m -Didea.flag=yes" />
    <option name="PROGRAM_PARAMETERS" value="--feature.x=on" />
    <option name="ALTERNATIVE_JRE_PATH_ENABLED" value="true" />
    <option name="ALTERNATIVE_JRE_PATH" value="$PROJECT_DIR$/fake-jre" />
    <option name="SHORTEN_COMMAND_LINE" value="MANIFEST" />
  </configuration>
</component>`
    );

    const moduleDir = path.join(rootDir, "order-service");
    await writeFixture(rootDir, "domain/pom.xml", "<project><groupId>g</groupId><artifactId>api</artifactId><version>1</version></project>");
    await writeFixture(rootDir, "domain/target/classes/DiscountChange.class", "fixture");
    const repoJar = path.join(rootDir, "repository/g/api/1/api-1.jar");
    await writeFixture(rootDir, "repository/g/api/1/api-1.pom", "<project><groupId>g</groupId><artifactId>api</artifactId><version>1</version></project>");
    const depJar = path.join(rootDir, "lib", "dep.jar");
    await writeFixture(rootDir, "lib/dep.jar", "dep");
    const classFile = mainClassToClassFile(moduleDir, "com.example.order.OrderApplication");
    await fs.mkdir(path.dirname(classFile), { recursive: true });
    await fs.writeFile(classFile, "dummy-class");
    await seedClasspathCache(stateDir, moduleDir, modulePom, [repoJar, depJar].join(path.delimiter));

    const manager = new ServiceManager([rootDir], { stateDir });
    managers.push(manager);
    const started = await manager.startService({
      projectRoot: rootDir,
      serviceName: "order-service",
      timeoutMs: 20000,
    });
    expect(started.ready, started.message).toBe(true);

    const logs = await manager.getLogs({
      projectRoot: rootDir,
      serviceName: "order-service",
      lines: 80,
    });
    const joined = logs.entries.map((e) => e.message).join("\n");
    expect(joined).not.toContain("spring-boot:run");
    expect(joined).toContain("com.example.order.OrderApplication");
    expect(joined).toContain("-Xmx256m");
    expect(joined).toContain("-Dspring.profiles.active=dev");
    expect(joined).toContain("--feature.x=on");

    const argLine = logs.entries.map((e) => e.message).find((m) => m.startsWith("JAVA_ARGS="));
    expect(argLine).toBeDefined();
    const argv = JSON.parse(argLine!.slice("JAVA_ARGS=".length)) as string[];
    const cpIdx = argv.indexOf("-cp");
    expect(cpIdx).toBeGreaterThanOrEqual(0);
    const cpArg = argv[cpIdx + 1];
    if (mode === "普通") {
      expect(splitClasspath(cpArg)).toEqual([path.join(moduleDir, "target/classes"), path.join(rootDir, "domain/target/classes"), depJar]);
      return;
    }
    expect(cpArg.endsWith(".jar")).toBe(true);
    const jarBytes = await fs.readFile(cpArg);
    const jarText = jarBytes.toString("utf8");
    expect(jarText).toContain("Class-Path:");
    expect(jarText).toContain("dep.jar");
    expect(jarText.replace(/\r\n /g, "")).toContain("/domain/target/classes/");
    expect(jarText).not.toContain("api-1.jar");
  });

  it("keeps mvn spring-boot:run when the plugin is declared in a parent POM", async () => {
    const rootDir = await makeTempDir("asm-boot-plugin-");
    const port = await getFreePort();
    await writeFakeMvnw(rootDir, port);

    await writeFixture(
      rootDir,
      "pom.xml",
      `<project>
  <artifactId>mall-parent</artifactId>
  <modules><module>order-service</module></modules>
  <build><plugins>
    <plugin><groupId>org.springframework.boot</groupId><artifactId>spring-boot-maven-plugin</artifactId></plugin>
  </plugins></build>
</project>`
    );
    await writeFixture(
      rootDir,
      "order-service/pom.xml",
      `<project>
  <parent><groupId>g</groupId><artifactId>mall-parent</artifactId><version>1</version></parent>
  <artifactId>order-service</artifactId>
</project>`
    );
    await writeFixture(
      rootDir,
      "order-service/src/main/java/com/example/order/OrderApplication.java",
      `package com.example.order;
import org.springframework.boot.autoconfigure.SpringBootApplication;
@SpringBootApplication
public class OrderApplication {}`
    );
    await writeFixture(
      rootDir,
      "order-service/src/main/resources/application.yml",
      `spring:
  application:
    name: order-service
server:
  port: ${port}
`
    );

    const manager = new ServiceManager([rootDir]);
    managers.push(manager);
    const started = await manager.startService({
      projectRoot: rootDir,
      serviceName: "order-service",
      timeoutMs: 20000,
    });
    expect(started.ready, started.message).toBe(true);
    const logs = await manager.getLogs({
      projectRoot: rootDir,
      serviceName: "order-service",
      lines: 50,
    });
    const joined = logs.entries.map((e) => e.message).join("\n");
    expect(joined).toContain("spring-boot:run");
    expect(joined).toMatch(/MVN_ARGS=.*spring-boot:run/);
  });

  it("auto-compiles when target/classes or mainClass .class is missing before java -cp", async () => {
    const rootDir = await makeTempDir("asm-java-cp-compile-");
    const stateDir = await makeTempDir("asm-java-cp-compile-state-");
    const port = await getFreePort();
    await writeFakeJre(rootDir, port);

    const parentPom = `<project><artifactId>mall-parent</artifactId><modules><module>order-service</module></modules></project>`;
    const modulePom = `<project>
  <parent><groupId>g</groupId><artifactId>mall-parent</artifactId><version>1</version></parent>
  <artifactId>order-service</artifactId>
</project>`;
    await writeFixture(rootDir, "pom.xml", parentPom);
    await writeFixture(rootDir, "order-service/pom.xml", modulePom);
    await writeFixture(
      rootDir,
      "order-service/src/main/java/com/example/order/OrderApplication.java",
      `package com.example.order;
import org.springframework.boot.autoconfigure.SpringBootApplication;
@SpringBootApplication
public class OrderApplication {}`
    );
    await writeFixture(
      rootDir,
      "order-service/src/main/resources/application.yml",
      `spring:
  application:
    name: order-service
server:
  port: ${port}
`
    );
    await writeFixture(
      rootDir,
      ".run/OrderApplication.run.xml",
      `<component name="ProjectRunConfigurationManager">
  <configuration name="OrderApplication" type="SpringBootApplicationConfigurationType" factoryName="Spring Boot">
    <module name="order-service" />
    <option name="SPRING_BOOT_MAIN_CLASS" value="com.example.order.OrderApplication" />
    <option name="ALTERNATIVE_JRE_PATH_ENABLED" value="true" />
    <option name="ALTERNATIVE_JRE_PATH" value="$PROJECT_DIR$/fake-jre" />
    <option name="SHORTEN_COMMAND_LINE" value="MANIFEST" />
  </configuration>
</component>`
    );

    const moduleDir = path.join(rootDir, "order-service");
    const depJar = path.join(rootDir, "lib", "dep.jar");
    await writeFixture(rootDir, "lib/dep.jar", "dep");
    await seedClasspathCache(stateDir, moduleDir, modulePom, depJar);

    expect(await isMainClassCompiled(moduleDir, "com.example.order.OrderApplication")).toBe(false);

    const manager = new ServiceManager([rootDir], { stateDir });
    managers.push(manager);
    let compileCalls = 0;
    manager.fastCompiler.compileService = async () => {
      compileCalls += 1;
      const classFile = mainClassToClassFile(moduleDir, "com.example.order.OrderApplication");
      await fs.mkdir(path.dirname(classFile), { recursive: true });
      await fs.writeFile(classFile, "dummy-class");
      const result: CompileServiceResult = {
        ok: true,
        serviceId: "mall-parent/order-service",
        strategy: "mvn",
        durationMs: 42,
        compiledClasses: [],
        errors: [],
        stdout: "",
        stderr: "",
        message: "compiled",
      };
      return result;
    };

    const phases: string[] = [];
    const started = await buildExecution.run({ progress: p => { if (p) phases.push(p.phase); } },
      () => manager.startService({ projectRoot: rootDir, serviceName: "order-service", timeoutMs: 20000 }));
    expect(phases).toEqual(["compiling", "starting", "waiting"]);
    expect(compileCalls).toBe(1);
    expect(started.ready, started.message).toBe(true);
    const logs = await manager.getLogs({
      projectRoot: rootDir,
      serviceName: "order-service",
      lines: 80,
    });
    const joined = logs.entries.map((e) => e.message).join("\n");
    expect(joined).toContain("尚未编译");
    expect(joined).toContain("自动编译成功");
  });

  it.each(["编译失败", "缺少主类", "取消"])("首次自动编译遇到%s时不启动 Java", async scenario => {
    const rootDir = await makeTempDir("asm-java-cp-compile-fail-");
    const stateDir = await makeTempDir("asm-java-cp-compile-fail-state-");
    const port = await getFreePort();

    const modulePom = `<project><artifactId>order-service</artifactId></project>`;
    await writeFixture(rootDir, "pom.xml", modulePom);
    await writeFixture(
      rootDir,
      "src/main/java/com/example/order/OrderApplication.java",
      `package com.example.order;
import org.springframework.boot.autoconfigure.SpringBootApplication;
@SpringBootApplication
public class OrderApplication {}`
    );
    await writeFixture(
      rootDir,
      "src/main/resources/application.yml",
      `server:\n  port: ${port}\n`
    );
    await writeFixture(
      rootDir,
      ".run/OrderApplication.run.xml",
      `<component name="ProjectRunConfigurationManager">
  <configuration name="OrderApplication" type="SpringBootApplicationConfigurationType" factoryName="Spring Boot">
    <option name="SPRING_BOOT_MAIN_CLASS" value="com.example.order.OrderApplication" />
  </configuration>
</component>`
    );
    await seedClasspathCache(stateDir, rootDir, modulePom, path.join(rootDir, "dep.jar"));

    const manager = new ServiceManager([rootDir], { stateDir });
    managers.push(manager);
    manager.fastCompiler.compileService = async () =>
      ({
        ok: scenario === "缺少主类",
        serviceId: "order-service/order-service",
        strategy: "mvn",
        durationMs: 9,
        compiledClasses: [],
        errors: [],
        stdout: "",
        stderr: "cannot find symbol",
        message: "mvn compile failed with 1 error(s).",
      }) satisfies CompileServiceResult;

    const options = { projectRoot: rootDir, serviceName: "order-service", timeoutMs: 3000 };
    const launch = vi.spyOn(manager as unknown as { buildLaunchSpec(): Promise<unknown> }, "buildLaunchSpec");
    if (scenario === "取消") {
      const queue = new TaskQueue();
      let ready!: (pid: number) => void;
      const live = new Promise<number>(r => { ready = r; });
      const original = manager.fastCompiler.compileService;
      manager.fastCompiler.compileService = async (...args) => {
        const script = "console.log(process.pid);setInterval(()=>{},10000)";
        await runBuildProcess({ cwd: rootDir, bin: process.execPath, args: ["-e", script] }, process.env,
          undefined, line => ready(Number(line)));
        return original(...args);
      };
      const task = queue.enqueue({ kind: "start", ...options }, () => manager.startService(options));
      const pid = await live;
      const running = queue.snapshot().running[0];
      expect(running).toMatchObject({ cancellable: true, progress: { phase: "compiling" } });
      const [svc] = await manager.listServices(rootDir);
      expect(svc).toMatchObject({ status: "starting", processState: "stopped", progress: { phase: "compiling" } });
      expect(svc.pid).toBeUndefined();
      expect(svc.startedAt).toBeUndefined();
      const rejected = expect(task).rejects.toThrow();
      queue.cancel(running.id);
      await rejected;
      expect(queue.snapshot().recent[0].status).toBe("cancelled");
      expect(() => process.kill(pid, 0)).toThrow();
      expect((await manager.listServices(rootDir))[0].status).toBe("stopped");
    } else {
      const started = await manager.startService(options);
      expect(started.ready).toBe(false);
      expect(started.failureStage).toBe("build");
      expect(started.message).toContain(scenario === "缺少主类" ? "自动编译后仍缺少" : "cannot find symbol");
    }
    expect(launch).not.toHaveBeenCalled();
  });
});

describe("import/unregister discovery and classpath cache", () => {
  it("maps mainClass to target/classes .class path", async () => {
    const dir = await makeTempDir("asm-classfile-");
    const classFile = mainClassToClassFile(dir, "com.example.App");
    expect(classFile).toBe(path.join(dir, "target", "classes", "com", "example", "App.class"));
    expect(await isMainClassCompiled(dir, "com.example.App")).toBe(false);
    await fs.mkdir(path.dirname(classFile), { recursive: true });
    await fs.writeFile(classFile, "x");
    expect(await isMainClassCompiled(dir, "com.example.App")).toBe(true);
  });

  it("importProject clears discoveryCache before listServices so a re-import sees new services", async () => {
    const dir = await makeTempDir("asm-import-cache-");
    const portA = await getFreePort();
    const portB = await getFreePort();
    await writeFixture(dir, "pom.xml", "<project><artifactId>shop</artifactId></project>");
    await writeFixture(
      dir,
      ".spring-mcp.yaml",
      [
        "services:",
        "  api-a:",
        "    modulePath: .",
        `    port: ${portA}`,
        `    command: [${JSON.stringify(process.execPath)}, "-e", "setInterval(()=>{}, 1000)"]`,
        "",
      ].join("\n")
    );

    const manager = new ServiceManager([], { stateDir: dir });
    managers.push(manager);
    const first = await manager.importProject(dir);
    expect(first.services.map((s) => s.name)).toEqual(["api-a"]);

    await writeFixture(
      dir,
      ".spring-mcp.yaml",
      [
        "services:",
        "  api-a:",
        "    modulePath: .",
        `    port: ${portA}`,
        `    command: [${JSON.stringify(process.execPath)}, "-e", "setInterval(()=>{}, 1000)"]`,
        "  api-b:",
        "    modulePath: .",
        `    port: ${portB}`,
        `    command: [${JSON.stringify(process.execPath)}, "-e", "setInterval(()=>{}, 1000)"]`,
        "",
      ].join("\n")
    );
    const second = await manager.importProject(dir);
    expect(second.services.map((s) => s.name).sort()).toEqual(["api-a", "api-b"]);
  });

  it("unregisterProject clears FastCompiler classpath cache files for the project", async () => {
    const rootDir = await makeTempDir("asm-unreg-proj-");
    const stateDir = await makeTempDir("asm-unreg-state-");
    const pom = "<project><artifactId>demo</artifactId></project>";
    await writeFixture(rootDir, "pom.xml", pom);
    await writeFixture(
      rootDir,
      ".spring-mcp.yaml",
      [
        "services:",
        "  demo:",
        "    modulePath: .",
        "    port: 18080",
        `    command: [${JSON.stringify(process.execPath)}, "-e", "1"]`,
        "",
      ].join("\n")
    );
    await seedClasspathCache(stateDir, rootDir, pom, path.join(rootDir, "lib.jar"));
    const hash = crypto.createHash("sha256").update(path.resolve(rootDir)).digest("hex").slice(0, 16);
    const cacheFile = path.join(stateDir, "cache", "classpath", `${hash}.json`);
    await fs.access(cacheFile);

    const manager = new ServiceManager([rootDir], { stateDir });
    managers.push(manager);
    await manager.listServices(rootDir);
    const result = await manager.unregisterProject(rootDir);
    expect(result.removed).toBe(true);
    await expect(fs.access(cacheFile)).rejects.toThrow();
    expect(manager.getQuickServiceCounts().total).toBe(0);
  });
});
