import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import {
  extractRunManagerXmlFragment,
  loadIdeaRunConfigs,
  parseIdeaRunConfigsFromXml,
  tokenizeArgs,
} from "../src/discovery/ideaConfig.js";
import { discoverServices } from "../src/discovery/scanner.js";
import { ServiceManager } from "../src/runtime/serviceManager.js";

const tempDirs: string[] = [];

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

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("IntelliJ IDEA Run Configuration Support", () => {
  it("tokenizes quoted VM and program parameters cleanly", () => {
    expect(
      tokenizeArgs(`-Xmx1024m -Dapp.title="Mall Order Service" -Dserver.port=8091 --tag='v1'`)
    ).toEqual([
      "-Xmx1024m",
      "-Dapp.title=Mall Order Service",
      "-Dserver.port=8091",
      "--tag=v1",
    ]);
  });

  it("parses .idea/runConfigurations/*.xml and .idea/workspace.xml with shared priority and preserves multiple configs", async () => {
    const rootDir = await makeTempDir("spring-mcp-idea-");

    // Multi-module Maven project
    await writeFixture(
      rootDir,
      "pom.xml",
      `<project><artifactId>mall-parent</artifactId><modules><module>order-service</module><module>pino-common</module></modules></project>`
    );
    await writeFixture(
      rootDir,
      "order-service/pom.xml",
      `<project><artifactId>order-service</artifactId></project>`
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
  port: 8081
`
    );

    // Shared runConfiguration (higher priority)
    await writeFixture(
      rootDir,
      ".idea/runConfigurations/OrderApplication_Dev.xml",
      `<component name="ProjectRunConfigurationManager">
  <configuration name="OrderApplication (dev)" type="SpringBootApplicationConfigurationType" factoryName="Spring Boot">
    <module name="order-service" />
    <option name="SPRING_BOOT_MAIN_CLASS" value="com.example.order.OrderApplication" />
    <option name="ACTIVE_PROFILES" value="dev" />
    <option name="VM_PARAMETERS" value="-Xmx512m -Dserver.port=8181 -Dapp.desc=&quot;Order Dev&quot;" />
    <option name="PROGRAM_PARAMETERS" value="--custom.flag=true --logging.level.root=INFO" />
    <option name="WORKING_DIRECTORY" value="$MODULE_DIR$" />
    <envs>
      <env name="NACOS_ADDR" value="127.0.0.1:8848" />
      <env name="REDIS_HOST" value="localhost" />
    </envs>
  </configuration>
</component>`
    );

    // workspace.xml: has a default template (must be ignored), a duplicate name (shared wins), and a second profile config
    await writeFixture(
      rootDir,
      ".idea/workspace.xml",
      `<project version="4">
  <component name="RunManager">
    <configuration default="true" type="SpringBootApplicationConfigurationType" name="Template">
      <option name="VM_PARAMETERS" value="-Xmx999m" />
    </configuration>
    <configuration name="OrderApplication (dev)" type="SpringBootApplicationConfigurationType">
      <option name="SPRING_BOOT_MAIN_CLASS" value="com.example.order.OrderApplication" />
      <option name="ACTIVE_PROFILES" value="ignored-by-shared" />
    </configuration>
    <configuration name="OrderApplication (local)" type="Application">
      <module name="order-service" />
      <option name="MAIN_CLASS_NAME" value="com.example.order.OrderApplication" />
      <option name="VM_PARAMETERS" value="-Xmx256m" />
      <option name="PROGRAM_PARAMETERS" value="--spring.profiles.active=local --server.port=8281" />
      <envs>
        <env name="LOCAL_MODE" value="1" />
      </envs>
    </configuration>
  </component>
</project>`
    );

    const ideaConfigs = await loadIdeaRunConfigs(rootDir);
    expect(ideaConfigs).toHaveLength(2);
    expect(ideaConfigs[0].source).toBe("idea-shared");
    expect(ideaConfigs[0].activeProfiles).toBe("dev");

    for (const [module, utility] of [["pino-common", "FastJsonSerializer"], ["order-service", "WorkDayUtil"]]) {
      if (module === "pino-common") {
        await writeFixture(rootDir, module + "/pom.xml", "<project><artifactId>pino-common</artifactId></project>");
      }
      await writeFixture(rootDir, module + "/src/main/java/example/" + utility + ".java",
        `package example; public class ${utility} { public static void main(String[] args) {} }`);
      await writeFixture(rootDir, ".idea/runConfigurations/" + utility + ".xml",
        `<component><configuration name="${utility}" type="Application"><module name="${module}" />
        <option name="MAIN_CLASS_NAME" value="example.${utility}" /></configuration></component>`);
    }
    const discovered = await discoverServices(rootDir);
    expect(discovered.services).toHaveLength(2);

    const primary = discovered.services.find((s) => s.name === "order-service")!;
    expect(primary.configSource).toBe("idea");
    expect(primary.ideaConfigName).toBe("OrderApplication (dev)");
    expect(primary.defaultProfile).toBe("dev");
    expect(primary.port).toBe(8181);
    expect(primary.jvmArgs).toEqual(["-Xmx512m", "-Dserver.port=8181", "-Dapp.desc=Order Dev"]);
    expect(primary.programArgs).toEqual(["--custom.flag=true", "--logging.level.root=INFO"]);
    expect(primary.env).toEqual({ NACOS_ADDR: "127.0.0.1:8848", REDIS_HOST: "localhost" });
    expect(primary.workingDirectory).toBe(path.join(rootDir, "order-service"));

    const second = discovered.services.find((s) => s.name === "OrderApplication (local)")!;
    expect(second.configSource).toBe("idea");
    expect(second.defaultProfile).toBe("local");
    expect(second.port).toBe(8281);
    expect(second.env).toEqual({ LOCAL_MODE: "1" });
  });

  it("passes IDEA VM parameters, program arguments, profile, and env vars when starting a service", async () => {
    const rootDir = await makeTempDir("spring-mcp-idea-launch-");
    const port = await getFreePort();

    // Small script that prints its received env & argv then emits Spring Boot ready log
    const probeScript = path.join(rootDir, "probe-app.mjs");
    await writeFixture(
      rootDir,
      "probe-app.mjs",
      `import http from "node:http";
console.log("PROBE_PROFILE=" + (process.env.SPRING_PROFILES_ACTIVE || ""));
console.log("PROBE_JAVA_OPTS=" + (process.env.JAVA_TOOL_OPTIONS || ""));
console.log("PROBE_NACOS=" + (process.env.NACOS_ADDR || ""));
console.log("PROBE_ARGS=" + JSON.stringify(process.argv.slice(2)));
const srv = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ status: "UP" }));
});
srv.listen(${port}, "127.0.0.1", () => {
  console.log("Started ProbeApplication in 0.12 seconds");
});
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`
    );

    await writeFixture(
      rootDir,
      "pom.xml",
      `<project><artifactId>probe-service</artifactId></project>`
    );
    await writeFixture(
      rootDir,
      "src/main/java/com/example/ProbeApplication.java",
      `package com.example;
@SpringBootApplication
public class ProbeApplication {}`
    );
    await writeFixture(
      rootDir,
      "src/main/resources/application.yml",
      `spring:
  application:
    name: probe-service
server:
  port: ${port}
`
    );
    await writeFixture(
      rootDir,
      ".idea/runConfigurations/Probe.xml",
      `<component name="ProjectRunConfigurationManager">
  <configuration name="ProbeApplication" type="SpringBootApplicationConfigurationType">
    <option name="SPRING_BOOT_MAIN_CLASS" value="com.example.ProbeApplication" />
    <option name="ACTIVE_PROFILES" value="idea-dev" />
    <option name="VM_PARAMETERS" value="-Xmx384m -Didea.flag=yes" />
    <option name="PROGRAM_PARAMETERS" value="--feature.x=on" />
    <envs>
      <env name="NACOS_ADDR" value="10.0.0.5:8848" />
    </envs>
  </configuration>
</component>`
    );
    // Only override command in .spring-mcp.yaml so we run probe-app.mjs while keeping IDEA's params!
    await writeFixture(
      rootDir,
      ".spring-mcp.yaml",
      `services:
  probe-service:
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(probeScript)}]
`
    );

    const manager = new ServiceManager([rootDir]);
    try {
      const started = await manager.startService({
        projectRoot: rootDir,
        serviceName: "probe-service",
        timeoutMs: 8000,
      });
      expect(started.ready).toBe(true);
      expect(started.service.configSource).toBe("idea");

      const logs = await manager.getLogs({
        projectRoot: rootDir,
        serviceName: "probe-service",
        lines: 50,
      });
      const joined = logs.entries.map((e) => e.message).join("\n");
      expect(joined).toContain("PROBE_PROFILE=idea-dev");
      expect(joined).toContain("-Xmx384m -Didea.flag=yes");
      expect(joined).toContain("PROBE_NACOS=10.0.0.5:8848");
      expect(joined).toContain("--feature.x=on");
    } finally {
      await manager.shutdownAll();
    }
  });

  it("parses .run/*.run.xml ALTERNATIVE_JRE_PATH and SHORTEN_COMMAND_LINE=MANIFEST", async () => {
    const rootDir = await makeTempDir("spring-mcp-idea-run-xml-");

    await writeFixture(
      rootDir,
      "pom.xml",
      `<project><artifactId>mall-parent</artifactId><modules><module>order-service</module></modules></project>`
    );
    await writeFixture(
      rootDir,
      "order-service/pom.xml",
      `<project><artifactId>order-service</artifactId></project>`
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
  port: 8081
`
    );
    await writeFixture(
      rootDir,
      ".run/OrderApplication.run.xml",
      `<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="OrderApplication" type="SpringBootApplicationConfigurationType" factoryName="Spring Boot">
    <module name="order-service" />
    <option name="SPRING_BOOT_MAIN_CLASS" value="com.example.order.OrderApplication" />
    <option name="ACTIVE_PROFILES" value="dev" />
    <option name="VM_PARAMETERS" value="-Xmx512m -Dserver.port=9091" />
    <option name="PROGRAM_PARAMETERS" value="--custom.flag=true" />
    <option name="ALTERNATIVE_JRE_PATH_ENABLED" value="true" />
    <option name="ALTERNATIVE_JRE_PATH" value="$PROJECT_DIR$/fake-jre" />
    <option name="SHORTEN_COMMAND_LINE" value="MANIFEST" />
  </configuration>
</component>`
    );

    const ideaConfigs = await loadIdeaRunConfigs(rootDir);
    expect(ideaConfigs).toHaveLength(1);
    expect(ideaConfigs[0].source).toBe("idea-shared");
    expect(ideaConfigs[0].type).toBe("SpringBootApplicationConfigurationType");
    expect(ideaConfigs[0].mainClass).toBe("com.example.order.OrderApplication");
    expect(ideaConfigs[0].shortenCommandLine).toBe("MANIFEST");
    expect(ideaConfigs[0].alternativeJrePath).toBe("$PROJECT_DIR$/fake-jre");
    expect(ideaConfigs[0].activeProfiles).toBe("dev");

    const discovered = await discoverServices(rootDir);
    const svc = discovered.services.find((s) => s.name === "order-service");
    expect(svc).toBeDefined();
    expect(svc!.configSource).toBe("idea");
    expect(svc!.shortenCommandLine).toBe("MANIFEST");
    expect(svc!.javaHome).toBe(path.join(rootDir, "fake-jre"));
    expect(svc!.port).toBe(9091);
    expect(svc!.jvmArgs).toEqual(["-Xmx512m", "-Dserver.port=9091"]);
  });

  it("ignores named JRE labels, disabled ALTERNATIVE_JRE_PATH, and reads shortenClasspath fallback", () => {
    const named = parseIdeaRunConfigsFromXml(
      `<configuration name="A" type="SpringBootApplicationConfigurationType">
         <option name="SPRING_BOOT_MAIN_CLASS" value="com.demo.App" />
         <option name="ALTERNATIVE_JRE_PATH_ENABLED" value="true" />
         <option name="ALTERNATIVE_JRE_PATH" value="1.8" />
         <option name="SHORTEN_COMMAND_LINE" value="NONE" />
       </configuration>`,
      "/proj",
      "idea-shared"
    );
    expect(named[0].alternativeJrePath).toBeUndefined();
    expect(named[0].shortenCommandLine).toBe("NONE");

    const disabled = parseIdeaRunConfigsFromXml(
      `<configuration name="B" type="SpringBootApplicationConfigurationType">
         <option name="SPRING_BOOT_MAIN_CLASS" value="com.demo.App" />
         <option name="ALTERNATIVE_JRE_PATH_ENABLED" value="false" />
         <option name="ALTERNATIVE_JRE_PATH" value="$PROJECT_DIR$/jdk8" />
       </configuration>`,
      "/proj",
      "idea-shared"
    );
    expect(disabled[0].alternativeJrePath).toBeUndefined();

    const fallback = parseIdeaRunConfigsFromXml(
      `<configuration name="C" type="Application">
         <option name="MAIN_CLASS_NAME" value="com.demo.App" />
         <shortenClasspath name="MANIFEST" />
       </configuration>`,
      "/proj",
      "idea-workspace"
    );
    expect(fallback[0].shortenCommandLine).toBe("MANIFEST");
  });

  it("extracts only the RunManager component from a large workspace.xml", async () => {
    const padding = `<component name="ChangeListManager">${"x".repeat(200_000)}</component>`;
    const outside = `<configuration name="ShouldIgnore" type="SpringBootApplicationConfigurationType">
      <option name="SPRING_BOOT_MAIN_CLASS" value="com.demo.Ignored" />
    </configuration>`;
    const xml = `<project version="4">
  ${padding}
  <component name="RunManager">
    <configuration name="KeepMe" type="SpringBootApplicationConfigurationType">
      <option name="SPRING_BOOT_MAIN_CLASS" value="com.demo.Keep" />
    </configuration>
  </component>
  ${outside}
  ${padding}
</project>`;

    const fragment = extractRunManagerXmlFragment(xml);
    expect(fragment).toBeDefined();
    expect(fragment).toContain('name="RunManager"');
    expect(fragment).toContain("KeepMe");
    expect(fragment).not.toContain("ChangeListManager");
    expect(fragment).not.toContain("ShouldIgnore");

    const parsed = parseIdeaRunConfigsFromXml(fragment!, "/proj", "idea-workspace");
    expect(parsed).toHaveLength(1);
    expect(parsed[0].name).toBe("KeepMe");
    expect(parsed[0].mainClass).toBe("com.demo.Keep");

    const rootDir = await makeTempDir("spring-mcp-workspace-slice-");
    await writeFixture(rootDir, ".idea/workspace.xml", xml);
    const loaded = await loadIdeaRunConfigs(rootDir);
    expect(loaded.map((c) => c.name)).toEqual(["KeepMe"]);
  });

  it("does not parse workspace.xml when RunManager is absent", async () => {
    const xml = `<project version="4">
  <component name="ChangeListManager" />
  <configuration name="Orphan" type="SpringBootApplicationConfigurationType">
    <option name="SPRING_BOOT_MAIN_CLASS" value="com.demo.Orphan" />
  </configuration>
</project>`;
    expect(extractRunManagerXmlFragment(xml)).toBeUndefined();

    const rootDir = await makeTempDir("spring-mcp-workspace-none-");
    await writeFixture(rootDir, ".idea/workspace.xml", xml);
    const loaded = await loadIdeaRunConfigs(rootDir);
    expect(loaded).toEqual([]);
  });
});

it("忽略临时运行配置", () => {
  const xml = '<configuration name="临时" type="Application" temporary="true"><module name="demo"/></configuration>';
  expect(parseIdeaRunConfigsFromXml(xml, ".", "idea-workspace")).toEqual([]);
});
