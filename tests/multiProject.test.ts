import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DaemonServer } from "../src/daemon/server.js";
import { DaemonClient } from "../src/daemon/client.js";
import { createSpringMcpServer } from "../src/mcp/server.js";
import { computeProjectNames } from "../src/runtime/projectRegistry.js";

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

async function writeProject(dir: string, appName: string, port: number): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "pom.xml"), `<project><artifactId>${path.basename(dir)}</artifactId></project>`, "utf8");
  await fs.writeFile(
    path.join(dir, ".spring-mcp.yaml"),
    [
      "services:",
      "  user-service:",
      "    modulePath: .",
      `    port: ${port}`,
      `    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]`,
      "    env:",
      `      MOCK_PORT: "${port}"`,
      `      MOCK_APP_NAME: "${appName}"`,
      "",
    ].join("\n"),
    "utf8"
  );
}

function parseTool(result: Awaited<ReturnType<Client["callTool"]>>): { isError: boolean; text: string; json: any } {
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === "text")?.text ?? "";
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { isError: Boolean(result.isError), text, json };
}

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.stop();
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Multi-project isolation & project-scoped service identity", () => {
  it("auto-disambiguates duplicate folder basenames and keeps aliases unique", () => {
    const names = computeProjectNames([
      { path: "/a/demo-app" },
      { path: "/b/demo-app" },
      { path: "/c/demo-app" },
      { path: "/d/other", alias: "demo-app-2" },
    ]);
    const values = Array.from(names.values());
    expect(new Set(values).size).toBe(values.length);
    expect(values[0]).toBe("demo-app");
    expect(values[1]).toBe("demo-app-2");
  });

  it("isolates same-named services across projects and disambiguates MCP calls", async () => {
    const stateDir = await makeTempDir("spring-mcp-mp-state-");
    const ws = await makeTempDir("spring-mcp-mp-");
    const mall = path.join(ws, "mall-cloud");
    const crm = path.join(ws, "crm-platform");
    const mallPort = await getFreePort();
    const crmPort = await getFreePort();
    await writeProject(mall, "MallUserApplication", mallPort);
    await writeProject(crm, "CrmUserApplication", crmPort);

    const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: true });
    daemons.push(daemon);
    const st = await daemon.start();
    const base = `http://127.0.0.1:${st.port}`;

    for (const p of [mall, crm]) {
      const res = await fetch(`${base}/api/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: p }),
      });
      expect(res.status).toBe(200);
    }

    const daemonClient = new DaemonClient({ port: st.port, autoStart: false });
    const mcpServer = createSpringMcpServer({ client: daemonClient });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "mp-test", version: "1.0.0" });
    await Promise.all([mcpServer.connect(sT), mcpClientConnect(mcp, cT)]);

    // list_services grouped by project with serviceId
    const listed = parseTool(await mcp.callTool({ name: "list_services", arguments: {} }));
    expect(listed.json.projects.map((p: any) => p.projectName).sort()).toEqual(["crm-platform", "mall-cloud"]);
    const ids = listed.json.services.map((s: any) => s.serviceId).sort();
    expect(ids).toEqual(["crm-platform/user-service", "mall-cloud/user-service"]);

    // bare ambiguous name -> clear error listing both serviceIds
    for (const tool of ["start_service", "get_logs", "check_health", "stop_service", "restart_service"]) {
      const r = parseTool(await mcp.callTool({ name: tool, arguments: { serviceName: "user-service" } }));
      expect(r.isError).toBe(true);
      const error = JSON.parse(r.text);
      expect(error.code).toBe("AMBIGUOUS_TARGET");
      expect(error.candidates.map((candidate: { serviceId: string }) => candidate.serviceId).sort()).toEqual(ids);
      expect(r.text).toContain("mall-cloud/user-service");
      expect(r.text).toContain("crm-platform/user-service");
    }

    // full serviceId resolves unambiguously
    const startedMall = parseTool(
      await mcp.callTool({
        name: "start_service",
        arguments: { serviceName: "mall-cloud/user-service", timeoutMs: 10000 },
      })
    );
    expect(startedMall.isError).toBe(false);
    expect(startedMall.json.ready).toBe(true);
    expect(startedMall.json.service.serviceId).toBe("mall-cloud/user-service");

    // project + bare name resolves unambiguously
    const crmStatus = parseTool(
      await mcp.callTool({
        name: "check_health",
        arguments: { project: "crm-platform", serviceName: "user-service" },
      })
    );
    expect(crmStatus.isError).toBe(false);
    expect(crmStatus.json.serviceId).toBe("crm-platform/user-service");
    expect(crmStatus.json.status).toBe("stopped");

    // isolation: mall running, crm stopped, independent logs
    const after = parseTool(await mcp.callTool({ name: "list_services", arguments: {} }));
    const mallSvc = after.json.services.find((s: any) => s.serviceId === "mall-cloud/user-service");
    const crmSvc = after.json.services.find((s: any) => s.serviceId === "crm-platform/user-service");
    expect(mallSvc.status).toBe("running");
    expect(crmSvc.status).toBe("stopped");
    expect(crmSvc.pid).toBeUndefined();

    const mallLogs = parseTool(
      await mcp.callTool({ name: "get_logs", arguments: { serviceName: "mall-cloud/user-service" } })
    );
    expect(mallLogs.json.serviceId).toBe("mall-cloud/user-service");
    expect(mallLogs.json.logs.some((l: string) => l.includes("MallUserApplication"))).toBe(true);
    expect(mallLogs.json.logs.some((l: string) => l.includes("CrmUserApplication"))).toBe(false);

    const crmLogs = parseTool(
      await mcp.callTool({
        name: "get_logs",
        arguments: { project: "crm-platform", serviceName: "user-service" },
      })
    );
    expect(crmLogs.json.logs.some((l: string) => l.includes("MallUserApplication"))).toBe(false);

    // filter list by project name
    const onlyCrm = parseTool(await mcp.callTool({ name: "list_services", arguments: { project: "crm-platform" } }));
    expect(onlyCrm.json.services.map((s: any) => s.serviceId)).toEqual(["crm-platform/user-service"]);

    // start crm too -> independent PIDs; stopping mall leaves crm running
    const startedCrm = parseTool(
      await mcp.callTool({
        name: "start_service",
        arguments: { project: "crm-platform", serviceName: "user-service", timeoutMs: 10000 },
      })
    );
    expect(startedCrm.json.ready).toBe(true);
    expect(startedCrm.json.service.pid).not.toBe(mallSvc.pid);

    const stoppedMall = parseTool(
      await mcp.callTool({ name: "stop_service", arguments: { serviceName: "mall-cloud/user-service" } })
    );
    expect(stoppedMall.json.stopped).toBe(true);
    const finalList = parseTool(await mcp.callTool({ name: "list_services", arguments: {} }));
    expect(finalList.json.services.find((s: any) => s.serviceId === "crm-platform/user-service").status).toBe("running");
    expect(finalList.json.services.find((s: any) => s.serviceId === "mall-cloud/user-service").status).not.toBe("running");

    await mcp.callTool({ name: "stop_service", arguments: { serviceName: "crm-platform/user-service" } });
    await mcp.close();
  }, 60000);

  it("persists custom alias, rejects conflicting alias, and disambiguates duplicate basenames", async () => {
    const stateDir = await makeTempDir("spring-mcp-alias-state-");
    const ws = await makeTempDir("spring-mcp-alias-");
    const a = path.join(ws, "team-a", "demo-app");
    const b = path.join(ws, "team-b", "demo-app");
    await writeProject(a, "A", await getFreePort());
    await writeProject(b, "B", await getFreePort());

    const daemon1 = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: true });
    daemons.push(daemon1);
    const st1 = await daemon1.start();
    const base1 = `http://127.0.0.1:${st1.port}`;
    const post = (body: unknown) =>
      fetch(`${base1}/api/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    expect((await post({ path: a })).status).toBe(200);
    expect((await post({ path: b })).status).toBe(200);

    let summaries = ((await (await fetch(`${base1}/api/projects`)).json()) as any).projects;
    expect(summaries.map((p: any) => p.projectName)).toEqual(["demo-app", "demo-app-2"]);

    // rename second via PATCH alias
    const patched = await fetch(`${base1}/api/projects`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: b, alias: "demo-b" }),
    });
    expect(patched.status).toBe(200);

    // conflicting alias rejected
    const conflict = await fetch(`${base1}/api/projects`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: a, alias: "demo-b" }),
    });
    expect(conflict.status).toBe(500);

    await daemon1.stop();
    daemons.pop();

    const daemon2 = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: true });
    daemons.push(daemon2);
    const st2 = await daemon2.start();
    summaries = ((await (await fetch(`http://127.0.0.1:${st2.port}/api/projects`)).json()) as any).projects;
    expect(summaries.map((p: any) => p.projectName)).toEqual(["demo-app", "demo-b"]);

    const services = await daemon2.manager.listServices();
    expect(services.map((s) => s.serviceId).sort()).toEqual(["demo-app/user-service", "demo-b/user-service"]);
  });
});

async function mcpClientConnect(client: Client, transport: any): Promise<void> {
  await client.connect(transport);
}
