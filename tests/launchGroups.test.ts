import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, afterEach } from "vitest";
import { DaemonServer } from "../src/daemon/server.js";
import {
  blockedByFailedUpstream,
  findDependencyCycle,
  formatCyclePath,
  topologicalSort,
} from "../src/runtime/launchGroups.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DaemonClient } from "../src/daemon/client.js";
import { createSpringMcpServer } from "../src/mcp/server.js";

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
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Launch group DAG", () => {
  it("detects cycles and returns a path like A -> B -> A", () => {
    const cycle = findDependencyCycle([
      { serviceName: "A", dependsOn: ["B"] },
      { serviceName: "B", dependsOn: ["A"] },
    ]);
    expect(cycle).toBeTruthy();
    expect(formatCyclePath(cycle!)).toBe("A -> B -> A");
    const ok = topologicalSort([
      { serviceName: "auth", dependsOn: [] },
      { serviceName: "order", dependsOn: ["auth"] },
      { serviceName: "web", dependsOn: ["order"] },
    ]);
    expect(ok.cycle).toBeUndefined();
    expect(ok.order).toEqual(["auth", "order", "web"]);
  });

  it("skips only transitive dependents of a failed node, not independent services", () => {
    const members = [
      { serviceName: "A", dependsOn: [] },
      { serviceName: "B", dependsOn: ["A"] },
      { serviceName: "C", dependsOn: [] },
      { serviceName: "D", dependsOn: ["B"] },
    ];
    const blocked = new Set(["A"]);
    expect(blockedByFailedUpstream(members, "B", blocked)).toBe("A");
    expect(blockedByFailedUpstream(members, "C", blocked)).toBeUndefined();
    blocked.add("B");
    expect(blockedByFailedUpstream(members, "D", blocked)).toBe("B");
    expect(blockedByFailedUpstream(members, "C", blocked)).toBeUndefined();
  });

  it("starts in topological order, fail-shorts downstream, and exposes MCP tools", async () => {
    const stateDir = await makeTempDir("asm-lg-state-");
    const projectDir = await makeTempDir("asm-lg-proj-");
    const portA = await getFreePort();
    const portB = await getFreePort();
    const portC = await getFreePort();
    await fs.writeFile(
      path.join(projectDir, ".app-services-mcp.yaml"),
      `services:
  svc-a:
    modulePath: .
    port: ${portA}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]
    env:
      MOCK_PORT: "${portA}"
      MOCK_APP_NAME: "A"
      FAIL_ON_START: "1"
  svc-b:
    modulePath: .
    port: ${portB}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]
    env:
      MOCK_PORT: "${portB}"
      MOCK_APP_NAME: "B"
  svc-c:
    modulePath: .
    port: ${portC}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]
    env:
      MOCK_PORT: "${portC}"
      MOCK_APP_NAME: "C"
groups:
  core:
    - svc-a
    - svc-b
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

    const listed = (await (await fetch(`${base}/api/launch-groups`)).json()) as {
      groups: Array<{ id: string; name: string; source: string }>;
    };
    expect(listed.groups.some((g) => g.name === "core" && g.source === "yaml")).toBe(true);

    const cycleRes = await fetch(`${base}/api/launch-groups`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "cyclic",
        projectRoot: projectDir,
        members: [
          { serviceName: "svc-a", dependsOn: ["svc-b"] },
          { serviceName: "svc-b", dependsOn: ["svc-a"] },
        ],
      }),
    });
    expect(cycleRes.status).toBe(400);
    const cycleJson = (await cycleRes.json()) as { cycle: string; code: string };
    expect(cycleJson.code).toBe("LAUNCH_GROUP_CYCLE");
    expect(cycleJson.cycle).toBe("svc-a -> svc-b -> svc-a");

    const createRes = await fetch(`${base}/api/launch-groups`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "pipeline",
        projectRoot: projectDir,
        members: [
          { serviceName: "svc-a", dependsOn: [] },
          { serviceName: "svc-b", dependsOn: ["svc-a"] },
          { serviceName: "svc-c", dependsOn: ["svc-b"] },
        ],
      }),
    });
    const created = (await createRes.json()) as { group: { id: string } };
    expect(createRes.status).toBe(200);
    const startRes = await fetch(`${base}/api/launch-groups/${encodeURIComponent(created.group.id)}/start`, {
      method: "POST",
    });
    const started = (await startRes.json()) as {
      started: string[];
      failed: Array<{ serviceName: string }>;
      skipped: Array<{ serviceName: string; reason: string }>;
    };
    expect(started.failed.map((f) => f.serviceName)).toContain("svc-a");
    expect(started.skipped.map((s) => s.serviceName).sort()).toEqual(["svc-b", "svc-c"]);
    expect(started.started).toEqual([]);

    const onDisk = JSON.parse(await fs.readFile(path.join(stateDir, "groups.json"), "utf8")) as {
      groups: Array<{ name: string }>;
    };
    expect(onDisk.groups.some((g) => g.name === "pipeline")).toBe(true);

    const mcpClient = new Client({ name: "vitest", version: "1.0.0" });
    const daemonClient = new DaemonClient({ port: st.port, autoStart: false });
    const mcpServer = createSpringMcpServer({ client: daemonClient, defaultProjects: [projectDir] });
    const [ct, stt] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(stt), mcpClient.connect(ct)]);
    try {
      const tools = (await mcpClient.listTools()).tools.map((t) => t.name);
      expect(tools).toContain("list_launch_groups");
      expect(tools).toContain("start_launch_group");
      expect(tools).toContain("stop_launch_group");
      const listTool = await mcpClient.callTool({ name: "list_launch_groups", arguments: {} });
      const text = (listTool.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text")?.text ?? "";
      const parsed = JSON.parse(text) as { count: number };
      expect(parsed.count).toBeGreaterThanOrEqual(2);
    } finally {
      await mcpClient.close();
    }
  });

  it("continues starting independent members when an upstream fails", async () => {
    const stateDir = await makeTempDir("asm-lg-indep-state-");
    const projectDir = await makeTempDir("asm-lg-indep-proj-");
    const portA = await getFreePort();
    const portB = await getFreePort();
    const portC = await getFreePort();
    await fs.writeFile(
      path.join(projectDir, ".app-services-mcp.yaml"),
      `services:
  svc-a:
    modulePath: .
    port: ${portA}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]
    env:
      MOCK_PORT: "${portA}"
      MOCK_APP_NAME: "A"
      FAIL_ON_START: "1"
  svc-b:
    modulePath: .
    port: ${portB}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]
    env:
      MOCK_PORT: "${portB}"
      MOCK_APP_NAME: "B"
  svc-c:
    modulePath: .
    port: ${portC}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]
    env:
      MOCK_PORT: "${portC}"
      MOCK_APP_NAME: "C"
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

    const createRes = await fetch(`${base}/api/launch-groups`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "mixed",
        projectRoot: projectDir,
        members: [
          { serviceName: "svc-a", dependsOn: [] },
          { serviceName: "svc-b", dependsOn: ["svc-a"] },
          { serviceName: "svc-c", dependsOn: [] },
        ],
      }),
    });
    const created = (await createRes.json()) as { group: { id: string } };
    expect(createRes.status).toBe(200);
    const startRes = await fetch(`${base}/api/launch-groups/${encodeURIComponent(created.group.id)}/start`, {
      method: "POST",
    });
    const started = (await startRes.json()) as {
      started: string[];
      failed: Array<{ serviceName: string }>;
      skipped: Array<{ serviceName: string }>;
    };
    expect(started.failed.map((f) => f.serviceName)).toContain("svc-a");
    expect(started.skipped.map((s) => s.serviceName)).toEqual(["svc-b"]);
    expect(started.started).toContain("svc-c");
    expect(started.started).not.toContain("svc-a");
    expect(started.started).not.toContain("svc-b");
  });
});
