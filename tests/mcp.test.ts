import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DaemonServer } from "../src/daemon/server.js";
import { DaemonClient } from "../src/daemon/client.js";
import { createSpringMcpServer } from "../src/mcp/server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mockScriptPath = path.resolve(__dirname, "fixtures", "mock-spring-app.mjs");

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

function parseToolText(result: Awaited<ReturnType<Client["callTool"]>>): any {
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === "text")?.text ?? "";
  return JSON.parse(text);
}

async function rmDir(dir: string): Promise<void> {
  await fs.rm(dir, {
    recursive: true,
    force: true,
    maxRetries: process.platform === "win32" ? 10 : 0,
    retryDelay: 100,
  });
}

describe("MCP Server End-to-End", () => {
  let daemon: DaemonServer;
  let mcpClient: Client;
  let projectDir: string;
  let stateDir: string;
  let servicePort: number;

  beforeAll(async () => {
    servicePort = await getFreePort();
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "spring-mcp-e2e-"));
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "spring-mcp-e2e-state-"));

    await fs.writeFile(
      path.join(projectDir, ".spring-mcp.yaml"),
      `services:
  billing-service:
    modulePath: .
    port: ${servicePort}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]
    env:
      MOCK_PORT: "${servicePort}"
      MOCK_APP_NAME: "BillingApplication"
`,
      "utf8"
    );

    daemon = new DaemonServer({
      port: 0,
      stateDir,
      writeStateFile: false,
    });
    const state = await daemon.start();
    const daemonClient = new DaemonClient({ port: state.port, autoStart: false, stateDir });

    const mcpServer = createSpringMcpServer({
      client: daemonClient,
      defaultProjects: [projectDir],
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    mcpClient = new Client({ name: "vitest-client", version: "1.0.0" });

    await Promise.all([
      mcpServer.connect(serverTransport),
      mcpClient.connect(clientTransport),
    ]);
  });

  afterAll(async () => {
    try {
      await mcpClient.close();
    } finally {
      await daemon.stop();
      await rmDir(projectDir);
      await rmDir(stateDir);
    }
  });

  it("lists MCP tools and the compatible log alias", async () => {
    const res = await mcpClient.listTools();
    const names = res.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "build_project",
      "build_service",
      "cancel_queued_task",
      "check_environment",
      "check_health",
      "check_middleware_status",
      "compile_service",
      "debug_java_service",
      "get_agent_calls",
      "get_logs",
      "get_service_logs",
      "get_system_logs",
      "hot_reload_service",
      "install_dependencies",
      "list_launch_groups",
      "list_services",
      "list_task_queue",
      "restart_service",
      "start_launch_group",
      "start_service",
      "stop_launch_group",
      "stop_service",
    ]);
  });

  it("check_environment 仅对响应中的镜像地址脱敏", async () => {
    const mirrors = {
      preset: "custom" as const,
      adoptiumBaseUrl: "https://jdk.example.test/dist?platform=win%20x64",
      mavenBaseUrl: "https://fixture-private-user:fixture-private-password@m.example.test/releases?arch=x64&X-Amz-Signature=fixture-private-signature",
      nodeBaseUrl: "invalid mirror?access_token=fixture-private-invalid",
      npmRegistry: "https://fixture-private-bearer@n.example.test/npm/?%5FauthToken=fixture-private-one&_authToken=fixture-private-two&api_key=fixture-private-key&channel=lts",
    };
    const originalMirrors = (await daemon.envManager.loadConfig()).mirrors;
    const detection = vi.spyOn(daemon.envManager, "ensureDetected").mockResolvedValue({
      detectedAt: new Date().toISOString(), jdks: [], mavens: [], gradles: [], nodes: [], packageManagers: [], pythons: [], gos: [],
    });
    try {
      await daemon.envManager.saveConfig({ mirrors });
      const result = await mcpClient.callTool({ name: "check_environment", arguments: {} });
      expect(result.isError).not.toBe(true);
      expect(parseToolText(result).mirrors).toEqual({
        preset: "custom", adoptiumBaseUrl: mirrors.adoptiumBaseUrl,
        mavenBaseUrl: "https://m.example.test/releases?arch=x64",
        nodeBaseUrl: "[REDACTED]", npmRegistry: "https://n.example.test/npm/?channel=lts",
      });
      expect(JSON.stringify(result)).not.toContain("fixture-private");
      const [call] = daemon.systemLogger.queryAgentCalls({ tool: "check_environment" }).entries;
      expect(call.resultSummary).toBeTruthy();
      expect(call.resultSummary).not.toContain("fixture-private");
      expect((await daemon.envManager.loadConfig()).mirrors).toEqual(mirrors);
    } finally {
      detection.mockRestore();
      await daemon.envManager.saveConfig({ mirrors: originalMirrors });
    }
  });

  it("invokes all 6 MCP tools end-to-end using default project resolution", async () => {
    // 1. list_services
    const listRes = parseToolText(
      await mcpClient.callTool({ name: "list_services", arguments: {} })
    );
    expect(listRes.count).toBe(1);
    expect(listRes.services[0].name).toBe("billing-service");
    expect(listRes.services[0].status).toBe("stopped");

    // 2. start_service (omitting projectRoot to verify default project auto-resolution)
    const startRes = parseToolText(
      await mcpClient.callTool({
        name: "start_service",
        arguments: { serviceName: "billing-service", timeoutMs: 10000 },
      })
    );
    expect(startRes.ready).toBe(true);
    const { targetId, projectId, projectName, serviceId, serviceName } = listRes.services[0];
    expect(startRes.resolvedTarget).toEqual({ targetId, projectId, projectName, serviceId, serviceName });
    expect(startRes.opId).toMatch(/^op_/);
    const retry = parseToolText(await mcpClient.callTool({ name: "start_service", arguments: { targetId, timeoutMs: 10000 } }));
    expect(retry).toMatchObject({ opId: startRes.opId, deduplicated: true });
    expect(startRes.service.status).toBe("running");

    // 3. check_health
    const healthRes = parseToolText(
      await mcpClient.callTool({
        name: "check_health",
        arguments: { serviceName: "billing-service" },
      })
    );
    expect(healthRes.portListening).toBe(true);
    expect(healthRes.actuatorReachable).toBe(true);
    expect(healthRes.actuatorStatus).toBe("UP");

    // 4. get_logs
    const logsRes = parseToolText(
      await mcpClient.callTool({
        name: "get_logs",
        arguments: { serviceName: "billing-service", lines: 20, startupOnly: true },
      })
    );
    expect(logsRes.returnedCount).toBeGreaterThan(0);
    expect(logsRes.logs.some((l: string) => l.includes("BillingApplication"))).toBe(true);

    // 5. restart_service
    const restartRes = parseToolText(
      await mcpClient.callTool({
        name: "restart_service",
        arguments: { serviceName: "billing-service", timeoutMs: 10000 },
      })
    );
    expect(
      restartRes.ready,
      `restart_service ready=false message=${String(restartRes.message)}\nrecentErrorLogs=${JSON.stringify(restartRes.recentErrorLogs ?? [])}`
    ).toBe(true);
    expect(restartRes.service.status).toBe("running");

    // 6. stop_service
    const stopRes = parseToolText(
      await mcpClient.callTool({
        name: "stop_service",
        arguments: { serviceName: "billing-service" },
      })
    );
    expect(stopRes.stopped).toBe(true);
  });
});
