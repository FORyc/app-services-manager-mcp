import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { discoverServices, findSpringBootMainClass } from "../src/discovery/scanner.js";
import { resolvePlaceholder } from "../src/discovery/configParser.js";
import { loadProjectConfig } from "../src/discovery/projectConfig.js";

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

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("Spring Boot Service Discovery", () => {
  it("resolves Spring placeholders cleanly", () => {
    expect(resolvePlaceholder("${UNSET_PORT_VAR:8085}")).toBe("8085");
    expect(resolvePlaceholder("8090")).toBe("8090");
    process.env.TEST_SPRING_PORT = "9191";
    expect(resolvePlaceholder("${TEST_SPRING_PORT:8085}")).toBe("9191");
    delete process.env.TEST_SPRING_PORT;
  });

  it("discovers multi-module Maven services, ignores library modules, and merges .spring-mcp.yaml", async () => {
    const root = await makeTempDir("spring-mcp-maven-");

    await writeFixture(
      root,
      "pom.xml",
      `<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>mall-parent</artifactId>
  <packaging>pom</packaging>
  <modules>
    <module>common-lib</module>
    <module>order-service</module>
    <module>user-service</module>
  </modules>
</project>`
    );

    // common-lib: no @SpringBootApplication
    await writeFixture(
      root,
      "common-lib/pom.xml",
      `<project><artifactId>common-lib</artifactId></project>`
    );
    await writeFixture(
      root,
      "common-lib/src/main/java/com/example/common/Utils.java",
      `package com.example.common; public class Utils {}`
    );

    // order-service: YAML with placeholder + profile files + custom actuator path
    await writeFixture(
      root,
      "order-service/pom.xml",
      `<project>
  <parent><artifactId>mall-parent</artifactId></parent>
  <artifactId>order-service</artifactId>
  <build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build>
</project>`
    );
    await writeFixture(
      root,
      "order-service/src/main/java/com/example/order/OrderApplication.java",
      `package com.example.order;
import org.springframework.boot.autoconfigure.SpringBootApplication;
@SpringBootApplication
public class OrderApplication {}`
    );
    await writeFixture(
      root,
      "order-service/src/main/resources/application.yml",
      [
        "spring:",
        "  application:",
        "    name: mall-order-service",
        "server:",
        "  port: ${ORDER_PORT:8081}",
        "management:",
        "  server:",
        "    port: 9081",
        "  endpoints:",
        "    web:",
        "      base-path: /manage",
      ].join("\n")
    );
    await writeFixture(
      root,
      "order-service/src/main/resources/application-dev.yml",
      "server:\n  port: 8181\n"
    );
    await writeFixture(
      root,
      "order-service/src/main/resources/application-local.properties",
      "server.port=8281\n"
    );

    // user-service: properties config
    await writeFixture(
      root,
      "user-service/pom.xml",
      `<project><artifactId>user-service</artifactId></project>`
    );
    await writeFixture(
      root,
      "user-service/src/main/java/com/example/user/UserApplication.java",
      `package com.example.user;
@SpringBootApplication
public class UserApplication {}`
    );
    await writeFixture(
      root,
      "user-service/src/main/resources/application.properties",
      "server.port=8082\n"
    );

    // .spring-mcp.yaml override + custom service
    await writeFixture(
      root,
      ".spring-mcp.yaml",
      [
        "services:",
        "  user-service:",
        "    defaultProfile: dev",
        "    jvmArgs:",
        '      - "-Xmx512m"',
        "    dependsOn:",
        "      - mall-order-service",
        "  gateway-mock:",
        "    modulePath: .",
        "    port: 8080",
        '    command: ["node", "-v"]',
        "groups:",
        "  core:",
        "    - mall-order-service",
        "    - user-service",
      ].join("\n")
    );

    const res = await discoverServices(root);
    expect(res.services.map((s) => s.name)).toEqual([
      "gateway-mock",
      "mall-order-service",
      "user-service",
    ]);

    const order = res.services.find((s) => s.name === "mall-order-service")!;
    expect(order.buildTool).toBe("maven");
    expect(order.modulePath).toBe("order-service");
    expect(order.port).toBe(8081);
    expect(order.managementPort).toBe(9081);
    expect(order.actuatorBasePath).toBe("/manage");
    expect(order.profiles).toEqual(["dev", "local"]);
    expect(order.mainClass).toBe("com.example.order.OrderApplication");

    const user = res.services.find((s) => s.name === "user-service")!;
    expect(user.port).toBe(8082);
    expect(user.defaultProfile).toBe("dev");
    expect(user.jvmArgs).toEqual(["-Xmx512m"]);
    expect(user.dependsOn).toEqual(["mall-order-service"]);

    const gw = res.services.find((s) => s.name === "gateway-mock")!;
    expect(gw.buildTool).toBe("custom");
    expect(gw.port).toBe(8080);

    expect(res.groups).toEqual({ core: ["mall-order-service", "user-service"] });
  });

  it("discovers multi-module Gradle Kotlin Spring Boot services", async () => {
    const root = await makeTempDir("spring-mcp-gradle-");

    await writeFixture(
      root,
      "settings.gradle.kts",
      `rootProject.name = "cloud-demo"
include(":api-gateway", ":shared-lib")`
    );
    await writeFixture(
      root,
      "api-gateway/build.gradle.kts",
      `plugins { id("org.springframework.boot") version "3.4.0" }`
    );
    await writeFixture(
      root,
      "api-gateway/src/main/kotlin/com/example/gw/GatewayApp.kt",
      `package com.example.gw
import org.springframework.boot.autoconfigure.SpringBootApplication
@SpringBootApplication
class GatewayApp`
    );
    await writeFixture(
      root,
      "api-gateway/src/main/resources/application.yaml",
      [
        "spring:",
        "  application:",
        "    name: api-gateway",
        "server:",
        "  port: 8888",
      ].join("\n")
    );
    await writeFixture(
      root,
      "shared-lib/build.gradle.kts",
      `plugins { kotlin("jvm") }`
    );

    const res = await discoverServices(root);
    expect(res.services).toHaveLength(1);
    expect(res.services[0].name).toBe("api-gateway");
    expect(res.services[0].buildTool).toBe("gradle");
    expect(res.services[0].port).toBe(8888);
    expect(res.services[0].mainClass).toBe("com.example.gw.GatewayApp");
  });

  it("parses Windows backslash command paths when YAML flow arrays use JSON.stringify", async () => {
    const root = await makeTempDir("spring-mcp-win-yaml-");
    const winNode = "C:\\hostedtoolcache\\windows\\node\\22.24.0\\x64\\node.exe";
    const winScript = "D:\\a\\app-services-manager-mcp\\app-services-manager-mcp\\tests\\fixtures\\mock-spring-app.mjs";
    const yaml = [
      "services:",
      "  win-svc:",
      "    modulePath: .",
      "    command: [" + JSON.stringify(winNode) + ", " + JSON.stringify(winScript) + "]",
      "",
    ].join("\n");
    await fs.writeFile(path.join(root, ".spring-mcp.yaml"), yaml, "utf8");
    const cfg = await loadProjectConfig(root);
    const svc = cfg.services.get("win-svc");
    expect(svc?.command).toEqual([winNode, winScript]);

    // Unescaped backslashes inside YAML double quotes are invalid (the Windows CI failure mode).
    const broken = 'services:\n  win-svc:\n    command: ["' + winNode + '", "' + winScript + '"]\n';
    await fs.writeFile(path.join(root, ".spring-mcp.yaml"), broken, "utf8");
    await expect(loadProjectConfig(root)).rejects.toThrow(/escape sequence/i);
  });

  it("findSpringBootMainClass prefers shallow *Application over deeper *Main and business sources", async () => {
    const root = await makeTempDir("spring-mcp-mainclass-heuristic-");
    await writeFixture(
      root,
      "src/main/java/com/example/order/web/OrderController.java",
      `package com.example.order.web;
@SpringBootApplication
public class OrderController {}`
    );
    await writeFixture(
      root,
      "src/main/java/com/example/order/OrderMain.java",
      `package com.example.order;
@SpringBootApplication
public class OrderMain {}`
    );
    await writeFixture(
      root,
      "src/main/java/OrderApplication.java",
      `package com.example;
@SpringBootApplication
public class OrderApplication {}`
    );

    const found = await findSpringBootMainClass(root);
    expect(found).toBe("com.example.OrderApplication");
  });

  it("skips source scan when IDEA Run Config already provides mainClass for the module", async () => {
    const root = await makeTempDir("spring-mcp-skip-java-scan-");
    await writeFixture(
      root,
      "pom.xml",
      `<project>
  <artifactId>order-service</artifactId>
  <build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build>
</project>`
    );
    await writeFixture(
      root,
      "src/main/java/com/example/order/web/HiddenApplication.java",
      `package com.example.order.web;
@SpringBootApplication
public class HiddenApplication {}`
    );
    await writeFixture(
      root,
      "src/main/resources/application.yml",
      "spring:\n  application:\n    name: order-service\nserver:\n  port: 8081\n"
    );
    await writeFixture(
      root,
      ".idea/runConfigurations/OrderApp.xml",
      `<component name="ProjectRunConfigurationManager">
  <configuration name="OrderApp" type="SpringBootApplicationConfigurationType">
    <module name="order-service" />
    <option name="SPRING_BOOT_MAIN_CLASS" value="com.example.order.OfficialApplication" />
  </configuration>
</component>`
    );

    const res = await discoverServices(root);
    expect(res.services).toHaveLength(1);
    expect(res.services[0].mainClass).toBe("com.example.order.OfficialApplication");
    expect(res.services[0].configSource).toBe("idea");
  });
});
