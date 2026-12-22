import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { discoverServices } from "../src/discovery/scanner.js";
import { parseLogErrorGroups } from "../src/runtime/errorParser.js";
import { DaemonServer } from "../src/daemon/server.js";
import { DaemonClient } from "../src/daemon/client.js";
import { createSpringMcpServer } from "../src/mcp/server.js";
import type { LogEntry } from "../src/types.js";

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
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Frontend Project Support & Full-Stack Unified Management", () => {
  it("discovers standalone Vite app, pnpm monorepo apps, and mixed Java + Frontend full-stack repos", async () => {
    const fullstackDir = await makeTempDir("spring-mcp-fullstack-");

    // Java Spring Boot module
    const apiDir = path.join(fullstackDir, "api-service");
    await fs.mkdir(path.join(apiDir, "src/main/java/com/demo"), { recursive: true });
    await fs.mkdir(path.join(apiDir, "src/main/resources"), { recursive: true });
    await fs.writeFile(
      path.join(fullstackDir, "pom.xml"),
      "<project><packaging>pom</packaging><modules><module>api-service</module></modules></project>",
      "utf8"
    );
    await fs.writeFile(
      path.join(apiDir, "pom.xml"),
      "<project><artifactId>api-service</artifactId><properties><java.version>17</java.version></properties></project>",
      "utf8"
    );
    await fs.writeFile(
      path.join(apiDir, "src/main/java/com/demo/ApiApp.java"),
      "@SpringBootApplication public class ApiApp {}",
      "utf8"
    );
    await fs.writeFile(
      path.join(apiDir, "src/main/resources/application.yml"),
      "server:\n  port: 8081\nspring:\n  application:\n    name: api-service\n",
      "utf8"
    );

    // Frontend Vite + pnpm workspace apps
    await fs.writeFile(path.join(fullstackDir, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\n", "utf8");
    await fs.writeFile(path.join(fullstackDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
    await fs.writeFile(path.join(fullstackDir, ".nvmrc"), "20\n", "utf8");

    const adminDir = path.join(fullstackDir, "apps", "admin-web");
    await fs.mkdir(adminDir, { recursive: true });
    await fs.writeFile(
      path.join(adminDir, "package.json"),
      JSON.stringify({
        name: "@mall/admin-web",
        scripts: { dev: "vite", preview: "vite preview" },
        devDependencies: { vite: "^6.0.0", vue: "^3.5.0" },
      }),
      "utf8"
    );
    await fs.writeFile(
      path.join(adminDir, "vite.config.ts"),
      "export default { server: { port: 5175 } };\n",
      "utf8"
    );

    const portalDir = path.join(fullstackDir, "apps", "portal-next");
    await fs.mkdir(portalDir, { recursive: true });
    await fs.writeFile(
      path.join(portalDir, "package.json"),
      JSON.stringify({
        name: "portal-next",
        scripts: { dev: "next dev -p 3005", start: "next start" },
        dependencies: { next: "15.0.0", react: "19.0.0" },
      }),
      "utf8"
    );

    const discovered = await discoverServices(fullstackDir);
    const names = discovered.services.map((s) => s.name).sort();
    expect(names).toEqual(["admin-web", "api-service", "portal-next"]);

    const api = discovered.services.find((s) => s.name === "api-service")!;
    expect(api.kind).toBe("spring-boot");
    expect(api.requiredJavaVersion).toBe("17");

    const admin = discovered.services.find((s) => s.name === "admin-web")!;
    expect(admin.kind).toBe("frontend");
    expect(admin.framework).toBe("vite");
    expect(admin.packageManager).toBe("pnpm");
    expect(admin.port).toBe(5175);
    expect(admin.requiredNodeVersion).toBe("20");
    expect(admin.scripts).toEqual(["dev", "preview"]);

    const portal = discovered.services.find((s) => s.name === "portal-next")!;
    expect(portal.kind).toBe("frontend");
    expect(portal.framework).toBe("nextjs");
    expect(portal.port).toBe(3005);
  });

  it("parses JS/TS/Vite runtime errors into structured LogErrorGroup objects", () => {
    const mk = (message: string, level: LogEntry["level"] = "ERROR"): LogEntry => ({
      timestamp: "2026-12-18T15:00:00.000Z",
      stream: "stderr",
      level,
      phase: "runtime",
      message,
    });
    const groups = parseLogErrorGroups([
      mk("TypeError: Cannot read properties of undefined (reading 'map')"),
      mk("    at ProductList (/src/components/ProductList.tsx:24:18)"),
      mk("    at renderWithHooks (/node_modules/react-dom/cjs/react-dom.development.js:15486:18)"),
    ]);
    expect(groups.length).toBe(1);
    expect(groups[0].exceptionType).toBe("TypeError");
    expect(groups[0].lines.length).toBe(3);
  });

  it("starts, health-checks, and stops a real frontend dev server via Daemon and MCP tools including check_environment", async () => {
    const stateDir = await makeTempDir("spring-mcp-fe-state-");
    const feDir = await makeTempDir("spring-mcp-fe-app-");
    const port = await getFreePort();

    await fs.mkdir(path.join(feDir, "node_modules"), { recursive: true });
    await fs.writeFile(
      path.join(feDir, "dev-server.mjs"),
      [
        'import http from "node:http";',
        "const port = Number(process.env.PORT || " + port + ");",
        'const srv = http.createServer((_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<h1>Vite Ready</h1>"); });',
        'srv.listen(port, "127.0.0.1", () => { console.log("  ➜  Local:   http://127.0.0.1:" + port + "/"); });',
        'process.on("SIGTERM", () => srv.close(() => process.exit(0)));',
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(feDir, "package.json"),
      JSON.stringify({
        name: "shop-web",
        scripts: { dev: "node dev-server.mjs --port " + port },
        devDependencies: { vite: "^6.0.0" },
      }),
      "utf8"
    );

    const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: true });
    daemons.push(daemon);
    const st = await daemon.start();
    await daemon.manager.importProject(feDir, "shop-frontend");

    const client = new DaemonClient({ port: st.port, autoStart: false, stateDir });
    const mcpServer = createSpringMcpServer({ client });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "fe-test-client", version: "1.0.0" });
    await Promise.all([mcpServer.connect(sT), mcp.connect(cT)]);

    // 1. list_services
    const listRes = await mcp.callTool({ name: "list_services", arguments: {} });
    const listJson = JSON.parse((listRes.content as Array<{ text: string }>)[0].text);
    expect(listJson.count).toBe(1);
    expect(listJson.services[0].kind).toBe("frontend");
    expect(listJson.services[0].framework).toBe("vite");

    // 2. check_environment
    const envRes = await mcp.callTool({ name: "check_environment", arguments: { refresh: true } });
    const envJson = JSON.parse((envRes.content as Array<{ text: string }>)[0].text);
    expect(envJson.summary.nodeCount).toBeGreaterThanOrEqual(1);
    expect(envJson.projects[0].hasFrontendServices).toBe(true);
    expect(envJson.projects[0].status).toBe("ok");

    // 3. start_service
    const startRes = await mcp.callTool({
      name: "start_service",
      arguments: { serviceName: "shop-frontend/shop-web", script: "dev", timeoutMs: 20000 },
    });
    const startJson = JSON.parse((startRes.content as Array<{ text: string }>)[0].text);
    expect(startJson.ready, startJson.message).toBe(true);
    expect(startJson.service.status).toBe("running");

    // 4. check_health
    const healthRes = await mcp.callTool({
      name: "check_health",
      arguments: { serviceName: "shop-frontend/shop-web" },
    });
    const healthJson = JSON.parse((healthRes.content as Array<{ text: string }>)[0].text);
    expect(healthJson.portListening).toBe(true);
    expect(healthJson.actuatorReachable).toBe(true);
    expect(healthJson.actuatorStatus).toBe("UP");

    // 5. stop_service
    const stopRes = await mcp.callTool({
      name: "stop_service",
      arguments: { serviceName: "shop-frontend/shop-web" },
    });
    const stopJson = JSON.parse((stopRes.content as Array<{ text: string }>)[0].text);
    expect(stopJson.stopped).toBe(true);

    await mcp.close();
  }, 60000);
});
