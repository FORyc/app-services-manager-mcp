import { realpathSync } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonServer } from "../src/daemon/server.js";
import {
  MCP_SERVER_KEY,
  installMcpClient,
  probeMcpClients,
  resolveServeCommand,
} from "../src/runtime/mcpClientConfig.js";

const tmpDirs: string[] = [];
const daemons: DaemonServer[] = [];

async function makeTempDir(prefix = "asm-mcp-cfg-"): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.stop();
  while (tmpDirs.length) {
    await fsp.rm(tmpDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

const serveCommand = {
  command: process.execPath,
  args: ["/opt/asm/dist/cli.js", "serve"],
};

describe("MCP client probe / backup / incremental merge", () => {
  it("probes missing Cursor and Claude Code configs", async () => {
    const homeDir = await makeTempDir();
    const { clients } = await probeMcpClients({ homeDir, serveCommand });
    expect(clients.map((c) => c.id)).toEqual(["cursor", "claude-code","claude-desktop","codex","vscode","windsurf","cline"]);
    for (const c of clients) {
      expect(c.configExists).toBe(false);
      expect(c.alreadyConfigured).toBe(false);
      expect(c.otherServers).toEqual([]);
      await installMcpClient(c.id,{homeDir,serveCommand});
      expect((await probeMcpClients({homeDir,serveCommand})).clients.find(entry=>entry.id===c.id)?.alreadyConfigured).toBe(true);
    }
    expect(clients[0].configPath).toBe(path.join(homeDir, ".cursor", "mcp.json"));
    expect(clients[1].configPath).toBe(path.join(homeDir, ".claude.json"));
  });

  it("creates Cursor mcp.json and does not clobber other servers on merge", async () => {
    const homeDir = await makeTempDir();
    const cursorPath = path.join(homeDir, ".cursor", "mcp.json");
    await fsp.mkdir(path.dirname(cursorPath), { recursive: true });
    await fsp.writeFile(
      cursorPath,
      JSON.stringify(
        {
          mcpServers: {
            filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem"] },
          },
        },
        null,
        2
      ) + "\n",
      "utf8"
    );

    const created = await installMcpClient("cursor", {
      homeDir,
      serveCommand,
      now: () => new Date("2026-12-21T12:00:00"),
    });
    expect(created.action).toBe("merged");
    expect(created.backupPath).toBe(cursorPath + ".bak.20261221-120000-000");
    expect(created.otherServers).toEqual(["filesystem"]);

    const backup = JSON.parse(await fsp.readFile(created.backupPath!, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(backup.mcpServers)).toEqual(["filesystem"]);

    const after = JSON.parse(await fsp.readFile(cursorPath, "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(Object.keys(after.mcpServers).sort()).toEqual(["app-services-manager", "filesystem"]);
    expect(after.mcpServers.filesystem.command).toBe("npx");
    expect(after.mcpServers[MCP_SERVER_KEY]).toEqual(serveCommand);

    const again = await installMcpClient("cursor", { homeDir, serveCommand });
    expect(again.action).toBe("unchanged");
    expect(again.backupPath).toBeNull();
  });

  it("incrementally updates a stale Claude Code entry and preserves sibling keys", async () => {
    const homeDir = await makeTempDir();
    const claudePath = path.join(homeDir, ".claude.json");
    await fsp.writeFile(
      claudePath,
      JSON.stringify({
        theme: "dark",
        mcpServers: {
          "app-services-manager": {
            command: "node",
            args: ["/old/missing/cli.js", "serve"],
          },
          other: { command: "echo", args: ["ok"] },
        },
      }),
      "utf8"
    );

    const probe = await probeMcpClients({ homeDir, serveCommand });
    const claude = probe.clients.find((c) => c.id === "claude-code")!;
    expect(claude.configExists).toBe(true);
    expect(claude.alreadyConfigured).toBe(false);
    expect(claude.stale).toBe(true);
    expect(claude.otherServers).toEqual(["other"]);

    const result = await installMcpClient("claude-code", { homeDir, serveCommand });
    expect(result.action).toBe("merged");
    const after = JSON.parse(await fsp.readFile(claudePath, "utf8")) as {
      theme: string;
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(after.theme).toBe("dark");
    expect(after.mcpServers.other.command).toBe("echo");
    expect(after.mcpServers[MCP_SERVER_KEY]).toEqual(serveCommand);
  });

  it("自定义 TOML 保留相邻配置及注释", async () => {
    const homeDir = await makeTempDir();
    const configPath = path.join(homeDir,"custom.toml");
    await fsp.writeFile(configPath,'# 原注释\n[other]\na = 1\n[mcp_servers.app-services-manager]\ncommand = "old" # 保留\n');
    await installMcpClient("codex",{configPath,serveCommand});
    const raw = await fsp.readFile(configPath,"utf8");
    expect(raw).toContain("# 原注释\n[other]\na = 1");
    expect(raw).toContain("# 保留");
  });
  it("真实握手返回工具清单", async () => {
    const daemon = new DaemonServer({port:0,stateDir:await makeTempDir(),writeStateFile:false});
    daemons.push(daemon);
    const st = await daemon.start();
    const res = await fetch(`http://127.0.0.1:${st.port}/api/mcp/selftest`,{method:"POST"});
    const result = await res.json();
    expect(result.ok,result.error).toBe(true);
    expect(result.toolCount).toBeGreaterThan(0);
  });
  it("解析绝对 stdio 入口路径", () => {
    const cmd = resolveServeCommand();
    expect(cmd.command).toBe(realpathSync.native(process.execPath));
    expect(cmd.args).toHaveLength(1);
    expect(path.isAbsolute(cmd.args[0])).toBe(true);
    expect(path.basename(cmd.args[0])).toBe("mcp-stdio.js");
  });

  it("Daemon GET/POST /api/mcp/clients probe and install against an isolated home", async () => {
    const stateDir = await makeTempDir("asm-mcp-api-");
    const homeDir = await makeTempDir("asm-mcp-home-");
    const daemon = new DaemonServer({
      port: 0,
      stateDir,
      writeStateFile: false,
      persistProjects: true,
      mcpHomeDir: homeDir,
      mcpServeCommand: serveCommand,
    });
    daemons.push(daemon);
    const st = await daemon.start();
    const base = `http://127.0.0.1:${st.port}`;

    const probeRes = await fetch(base + "/api/mcp/clients");
    expect(probeRes.status).toBe(200);
    const probeJson = (await probeRes.json()) as {
      clients: Array<{ id: string; alreadyConfigured: boolean }>;
      serveCommand: { command: string; args: string[] };
    };
    expect(probeJson.serveCommand).toEqual(serveCommand);
    expect(probeJson.clients).toHaveLength(7);

    const installRes = await fetch(base + "/api/mcp/clients/install", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client: "cursor" }),
    });
    expect(installRes.status).toBe(200);
    const installed = (await installRes.json()) as { result: { action: string; configPath: string } };
    expect(installed.result.action).toBe("created");
    const written = JSON.parse(await fsp.readFile(installed.result.configPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(written.mcpServers[MCP_SERVER_KEY]).toEqual(serveCommand);

    for (const filename of ["custom.json","custom.toml"]) {
      const configPath = path.join(homeDir,filename);
      const old = filename.endsWith(".toml") ? "# 注释\n[other]\na = 1\n" : '{"other":1}';
      await fsp.writeFile(configPath,old);
      const res = await fetch(base+"/api/mcp/clients/custom",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({configPath})});
      expect(res.status).toBe(200);
      const {result} = await res.json();
      expect(await fsp.readFile(result.backupPath,"utf8")).toBe(old);
      expect(await fsp.readFile(configPath,"utf8")).toContain("other");
    }

    const bad = await fetch(base + "/api/mcp/clients/install", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client: "unknown" }),
    });
    expect(bad.status).toBe(400);

    const testRes = await fetch(base + "/api/mcp/clients/test?client=cursor");
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as { ok: boolean; checks: Array<{ name: string }> };
    expect(testJson.checks.length).toBeGreaterThan(0);
  });

  it("does not overwrite a non-object JSON root and reports JSON_INVALID", async () => {
    for (const payload of ["[]", "null", "\"x\""]) {
      const homeDir = await makeTempDir();
      const cursorPath = path.join(homeDir, ".cursor", "mcp.json");
      await fsp.mkdir(path.dirname(cursorPath), { recursive: true });
      await fsp.writeFile(cursorPath, payload, "utf8");
      await expect(installMcpClient("cursor", { homeDir, serveCommand })).rejects.toMatchObject({
        code: "JSON_INVALID",
      });
      expect(await fsp.readFile(cursorPath, "utf8")).toBe(payload);
      const probe = await probeMcpClients({ homeDir, serveCommand });
      expect(probe.clients[0].jsonInvalid).toBe(true);
    }
  });

  it("preserves extra fields such as env when updating app-services-manager", async () => {
    const homeDir = await makeTempDir();
    const cursorPath = path.join(homeDir, ".cursor", "mcp.json");
    await fsp.mkdir(path.dirname(cursorPath), { recursive: true });
    await fsp.writeFile(
      cursorPath,
      JSON.stringify({
        mcpServers: {
          "app-services-manager": {
            command: "node",
            args: ["/old/missing/cli.js", "serve"],
            env: { FOO: "bar" },
            disabled: false,
          },
        },
      }),
      "utf8"
    );
    const result = await installMcpClient("cursor", { homeDir, serveCommand });
    expect(result.action).toBe("merged");
    const after = JSON.parse(await fsp.readFile(cursorPath, "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string>; disabled?: boolean }>;
    };
    expect(after.mcpServers[MCP_SERVER_KEY]).toEqual({
      command: serveCommand.command,
      args: serveCommand.args,
      env: { FOO: "bar" },
      disabled: false,
    });
  });

  it("uses millisecond backup stamps and a sequence suffix on collision", async () => {
    const homeDir = await makeTempDir();
    const cursorPath = path.join(homeDir, ".cursor", "mcp.json");
    await fsp.mkdir(path.dirname(cursorPath), { recursive: true });
    await fsp.writeFile(
      cursorPath,
      JSON.stringify({ mcpServers: { other: { command: "echo", args: ["ok"] } } }),
      "utf8"
    );
    const now = () => new Date("2026-12-21T12:00:00.123");
    const first = await installMcpClient("cursor", { homeDir, serveCommand, now });
    expect(first.backupPath).toBe(cursorPath + ".bak.20261221-120000-123");
    const collide = cursorPath + ".bak.20261221-120000-123";
    expect(await fsp.readFile(collide, "utf8")).toContain("other");
    const serve2 = { command: process.execPath, args: ["/opt/asm/dist/cli-b.js", "serve"] };
    const second = await installMcpClient("cursor", { homeDir, serveCommand: serve2, now });
    expect(second.backupPath).toBe(cursorPath + ".bak.20261221-120000-123-2");
    expect(await fsp.readFile(cursorPath + ".bak.20261221-120000-123-2", "utf8")).toContain("app-services-manager");
  });

  it("refuses to overwrite a damaged JSON config", async () => {
    const homeDir = await makeTempDir();
    const cursorPath = path.join(homeDir, ".cursor", "mcp.json");
    await fsp.mkdir(path.dirname(cursorPath), { recursive: true });
    const broken = "{ not json";
    await fsp.writeFile(cursorPath, broken, "utf8");
    await expect(installMcpClient("cursor", { homeDir, serveCommand })).rejects.toMatchObject({
      code: "JSON_INVALID",
    });
    expect(await fsp.readFile(cursorPath, "utf8")).toBe(broken);

    const probe = await probeMcpClients({ homeDir, serveCommand });
    expect(probe.clients[0].jsonInvalid).toBe(true);
  });
});
