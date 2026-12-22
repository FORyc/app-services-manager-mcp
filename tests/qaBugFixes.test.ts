import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, afterEach } from "vitest";
import {
  ArthasManager,
  buildArthasAttachArgs,
  isValidArthasBootJar,
  parseUnixPsOutput,
  selectTargetJavaPid,
  validateExecutableJarBuffer,
} from "../src/java/arthasManager.js";
import { DaemonServer } from "../src/daemon/server.js";
import { discoverServices } from "../src/discovery/scanner.js";
import { buildMavenUpstreamArgs } from "../src/runtime/serviceManager.js";
import { EnvManager } from "../src/runtime/envManager.js";
import { VersionManager } from "../src/runtime/versionManager.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const tempDirs: string[] = [];
const daemons: DaemonServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Build a minimal valid uncompressed ZIP (store method 0) buffer in pure JS for testing JAR validation.
 */
function buildTestZip(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const data = entry.content;

    // Local file header (30 bytes + name + data)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0, 6); // flags
    lfh.writeUInt16LE(0, 8); // method: stored
    lfh.writeUInt32LE(data.length, 18); // compressed size
    lfh.writeUInt32LE(data.length, 22); // uncompressed size
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, data);

    // Central directory header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(0, 10); // method: stored
    cdh.writeUInt32LE(data.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);

    offset += 30 + nameBuf.length + data.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.stop();
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("QA Bug Fixes Regression Suite", () => {
  it("1. [P0] rejects thin 29 KB arthas-boot.jar without Main-Class and auto-re-downloads executable fat-jar", async () => {
    const thinJar = buildTestZip([
      {
        name: "META-INF/MANIFEST.MF",
        content: Buffer.from("Manifest-Version: 1.0\r\nCreated-By: Maven\r\n", "utf8"),
      },
      { name: "dummy.bin", content: Buffer.alloc(28 * 1024, 0x41) },
    ]);
    expect(validateExecutableJarBuffer(thinJar).valid).toBe(false);

    const noMainFatJar = buildTestZip([
      {
        name: "META-INF/MANIFEST.MF",
        content: Buffer.from("Manifest-Version: 1.0\r\nCreated-By: Maven\r\n", "utf8"),
      },
      { name: "dummy.bin", content: Buffer.alloc(120 * 1024, 0x42) },
    ]);
    const noMainRes = validateExecutableJarBuffer(noMainFatJar);
    expect(noMainRes.valid).toBe(false);
    expect(noMainRes.reason).toContain("Main-Class");

    const validFatJar = buildTestZip([
      {
        name: "META-INF/MANIFEST.MF",
        content: Buffer.from(
          "Manifest-Version: 1.0\r\nMain-Class: com.taobao.arthas.boot.Bootstrap\r\n",
          "utf8"
        ),
      },
      { name: "payload.bin", content: Buffer.alloc(120 * 1024, 0x43) },
    ]);
    const validRes = validateExecutableJarBuffer(validFatJar);
    expect(validRes.valid).toBe(true);
    expect(validRes.mainClass).toBe("com.taobao.arthas.boot.Bootstrap");

    // Seed broken thin jar into toolsDir and verify ArthasManager purges and re-downloads fat-jar
    const stateDir = await makeTempDir("qa-arthas-jar-");
    const toolsDir = path.join(stateDir, "tools", "arthas");
    await fs.mkdir(toolsDir, { recursive: true });
    const cachedPath = path.join(toolsDir, "arthas-boot.jar");
    await fs.writeFile(cachedPath, thinJar);

    const requestedUrls: string[] = [];
    const mockFetch = (async (url: string | URL) => {
      requestedUrls.push(String(url));
      return new Response(new Uint8Array(validFatJar), { status: 200 });
    }) as unknown as typeof fetch;

    const mgr = new ArthasManager({ stateDir, fetchImpl: mockFetch });
    const resolvedPath = await mgr.ensureArthasJar();
    expect(resolvedPath).toBe(cachedPath);
    expect(requestedUrls.length).toBeGreaterThanOrEqual(1);
    expect(
      requestedUrls[0].includes("arthas.aliyun.com/arthas-boot.jar") ||
        requestedUrls[0].includes("jar-with-dependencies.jar")
    ).toBe(true);

    const diskCheck = await isValidArthasBootJar(resolvedPath);
    expect(diskCheck.valid).toBe(true);
    expect(diskCheck.mainClass).toBe("com.taobao.arthas.boot.Bootstrap");
  });

  it("2. [P0] resolves forked Spring Boot child JVM PID instead of Maven/Gradle launcher parent", () => {
    const psSample = [
      "100 1 /bin/sh /usr/bin/mvn spring-boot:run",
      "101 100 /usr/lib/jvm/java-21/bin/java -classpath plexus-classworlds.jar org.codehaus.plexus.classworlds.launcher.Launcher spring-boot:run",
      "102 101 /usr/lib/jvm/java-21/bin/java -Xms128m -cp target/classes com.qa.api.ApiApplication",
      "103 101 /usr/lib/jvm/java-21/bin/java -jar /tmp/arthas-boot.jar --attach-only 102",
    ].join("\n");

    const entries = parseUnixPsOutput(psSample);
    // From shell or Maven launcher root, resolves to forked Spring Boot JVM 102
    expect(selectTargetJavaPid(entries, 100, "com.qa.api.ApiApplication")).toBe(102);
    expect(selectTargetJavaPid(entries, 101, "com.qa.api.ApiApplication")).toBe(102);
    expect(selectTargetJavaPid(entries, 101)).toBe(102);

    // Direct java -jar launch (no descendant app JVM) falls back to rootPid
    const directEntries = parseUnixPsOutput("200 1 /usr/lib/jvm/java-21/bin/java -jar app.jar");
    expect(selectTargetJavaPid(directEntries, 200, "com.qa.api.ApiApplication")).toBe(200);
  });

  it("3. [P1] serves /logo.png and /favicon.png with HTTP 200 and image/png", async () => {
    const stateDir = await makeTempDir("qa-logo-");
    const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: false });
    daemons.push(daemon);
    const st = await daemon.start();

    const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    for (const asset of ["/logo.png", "/favicon.png"]) {
      const res = await fetch(`http://127.0.0.1:${st.port}${asset}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      const buf = Buffer.from(await res.arrayBuffer());
      expect(buf.subarray(0, 8).equals(pngMagic)).toBe(true);
    }
  });

  it("4. [P1] applies application-<profile>.yml port override when IDEA ACTIVE_PROFILES is set", async () => {
    const projectRoot = await makeTempDir("qa-idea-profile-port-");
    const resDir = path.join(projectRoot, "src", "main", "resources");
    const javaDir = path.join(projectRoot, "src", "main", "java", "com", "qa", "api");
    const ideaDir = path.join(projectRoot, ".idea", "runConfigurations");
    await fs.mkdir(resDir, { recursive: true });
    await fs.mkdir(javaDir, { recursive: true });
    await fs.mkdir(ideaDir, { recursive: true });

    await fs.writeFile(
      path.join(projectRoot, "pom.xml"),
      `<project><artifactId>api-service</artifactId><dependencies><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>`
    );
    await fs.writeFile(
      path.join(javaDir, "ApiApplication.java"),
      `package com.qa.api;\nimport org.springframework.boot.autoconfigure.SpringBootApplication;\n@SpringBootApplication\npublic class ApiApplication {}\n`
    );
    await fs.writeFile(
      path.join(resDir, "application.yml"),
      `spring:\n  application:\n    name: api-service\nserver:\n  port: 18080\n`
    );
    await fs.writeFile(
      path.join(resDir, "application-idea-dev.yml"),
      `server:\n  port: 18081\nmanagement:\n  server:\n    port: 19081\n`
    );
    await fs.writeFile(
      path.join(ideaDir, "ApiApplication.xml"),
      `<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="ApiApplication (idea-dev)" type="SpringBootApplicationConfigurationType">
    <option name="SPRING_BOOT_MAIN_CLASS" value="com.qa.api.ApiApplication" />
    <option name="ACTIVE_PROFILES" value="idea-dev" />
  </configuration>
  <configuration default="false" name="ApiApplication (explicit-port)" type="SpringBootApplicationConfigurationType">
    <option name="SPRING_BOOT_MAIN_CLASS" value="com.qa.api.ApiApplication" />
    <option name="ACTIVE_PROFILES" value="idea-dev" />
    <option name="PROGRAM_PARAMETERS" value="--server.port=18082" />
  </configuration>
</component>`
    );

    const { services } = await discoverServices(projectRoot);
    const ideaDev = services.find((s) => s.ideaConfigName === "ApiApplication (idea-dev)");
    expect(ideaDev).toBeDefined();
    expect(ideaDev!.defaultProfile).toBe("idea-dev");
    expect(ideaDev!.port).toBe(18081);
    expect(ideaDev!.managementPort).toBe(19081);

    const explicitPort = services.find((s) => s.ideaConfigName === "ApiApplication (explicit-port)");
    expect(explicitPort).toBeDefined();
    expect(explicitPort!.port).toBe(18082);
  });

  it("5. [P1] Maven multi-module buildUpstream uses install -DskipTests so sibling modules are in .m2", () => {
    const args = buildMavenUpstreamArgs("api-service");
    expect(args).toEqual(["-pl", "api-service", "-am", "install", "-DskipTests"]);
  });

  it("6. [P2] VersionManager surfaces clear feedback when GitHub repository has no Releases (HTTP 404)", async () => {
    const stateDir = await makeTempDir("qa-ver-404-");
    const prev = {
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      APP_SERVICES_MCP_GITHUB_TOKEN: process.env.APP_SERVICES_MCP_GITHUB_TOKEN,
      SPRING_MCP_GITHUB_TOKEN: process.env.SPRING_MCP_GITHUB_TOKEN,
    };
    delete process.env.GITHUB_TOKEN;
    delete process.env.APP_SERVICES_MCP_GITHUB_TOKEN;
    delete process.env.SPRING_MCP_GITHUB_TOKEN;
    try {
      const vm = new VersionManager({ stateDir, currentVersion: "0.2.0" });
      const fetch404 = (async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch;
      const info = await vm.getVersionInfo({ forceCheck: true, fetchImpl: fetch404 });
      expect(info.checkStatus).toBe("ok");
      expect(info.latestVersion).toBeNull();
      expect(info.updateAvailable).toBe(false);
      expect((info as { hasToken?: boolean }).hasToken).toBeUndefined();
      expect(info.errorMessage).toContain("Release");
      expect(info.errorMessage).not.toContain("私有仓库");
      expect(info.errorMessage).not.toContain("GitHub Token");
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("7. [P2] EnvManager deduplicates Node.js binaries across symlinks and wrapper scripts", async () => {
    const stateDir = await makeTempDir("qa-env-node-dedupe-");
    const env = new EnvManager({ stateDir, persistConfig: false });
    const nodes = await env.detectNodes();
    expect(nodes.length).toBeGreaterThanOrEqual(1);
    // Every detected Node entry must have a unique canonical nodeBin and unique nodeHome
    const bins = new Set(nodes.map((n) => n.nodeBin));
    const homes = new Set(nodes.map((n) => n.nodeHome));
    expect(bins.size).toBe(nodes.length);
    expect(homes.size).toBe(nodes.length);
  });

  it("8. [P2] README.md documents all 12 exact registered MCP tools", async () => {
    const readme = await fs.readFile(path.join(repoRoot, "README.md"), "utf8");
    const expectedTools = [
      "list_services",
      "start_service",
      "stop_service",
      "restart_service",
      "get_logs",
      "check_health",
      "check_environment",
      "debug_java_service",
      "compile_service",
      "hot_reload_service",
      "list_task_queue",
      "cancel_queued_task",
      "check_middleware_status",
    ];
    for (const tool of expectedTools) {
      expect(readme).toContain(`\`${tool}\``);
    }
  });

  it("9. [P0] buildArthasAttachArgs omits --mcp-endpoint (unsupported by Arthas 4.3.6 CLI) and binds 127.0.0.1", () => {
    const args = buildArthasAttachArgs({
      jarPath: "/tmp/arthas-boot.jar",
      telnetPort: 36580,
      httpPort: 38563,
      targetPid: 4242,
      useChinaMirror: true,
    });
    expect(args).not.toContain("--mcp-endpoint");
    expect(args).toContain("--attach-only");
    expect(args).toContain("--target-ip");
    expect(args).toContain("127.0.0.1");
    expect(args).toContain("--http-port");
    expect(args).toContain("38563");
    expect(args).toContain("--repo-mirror");
    expect(args[args.length - 1]).toBe("4242");
  });

  it("10. [P2] styles.css declares color-scheme: dark and dark <select>/<option> styling for Linux WebKitGTK", async () => {
    const css = await fs.readFile(path.join(repoRoot, "src/ui/public/styles.css"), "utf8");
    expect(css).toContain("color-scheme: dark;");
    expect(css).toMatch(/select option/);
    expect(css).toContain(".plugin-config-row > :last-child");
    expect(css).toContain(".plugin-config-save");
    expect(css).toMatch(/\.plugin-config-form input\[type="number"\]/);
  });
});
