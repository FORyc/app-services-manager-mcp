import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveDaemonNode } from "../src/runtime/daemonNode.js";
import { pickWindowsFolder } from "../src/runtime/fsBrowser.js";
import { DaemonServer } from "../src/daemon/server.js";

const roots: string[] = [];
function temporary() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asm-node-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe("后台 Node.js", () => {
  it("探测旧配置名并固定真实路径，显式配置无效时提示恢复方法", () => {
    vi.stubEnv("SPRING_MCP_NODE", process.execPath);
    vi.stubEnv("APP_SERVICES_MCP_NODE", "");
    expect(resolveDaemonNode()).toBe(fs.realpathSync.native(process.execPath));
    vi.stubEnv("APP_SERVICES_MCP_NODE", path.join(temporary(), "missing"));
    expect(() => resolveDaemonNode()).toThrow(/指定.*未找到.*清除/);
  });

  it.skipIf(!process.env.ASM_TEST_NODE18)("从实际 Node 18 启动独立入口，检索后续 PATH 或 NVM_HOME", () => {
    const root = temporary();
    const oldBin = path.join(root, "old", "node.exe");
    const compatible = path.join(root, "versions", "v22", "node.exe");
    for (const [src, dest] of [[process.env.ASM_TEST_NODE18!, oldBin], [process.execPath, compatible]]) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }
    const env = { ...process.env, USERPROFILE: root, HOME: root, LOCALAPPDATA: root, APPDATA: root,
      PATH: path.dirname(oldBin), NVM_DIR: "", NVM_HOME: "", NVM_SYMLINK: "", VOLTA_HOME: "", FNM_DIR: "",
      APP_SERVICES_MCP_STATE_DIR: root, APP_SERVICES_MCP_NODE: "", SPRING_MCP_NODE: "" };
    const cli = path.resolve("dist/cli.js");
    const run = () => spawnSync(oldBin, [cli, "help"], { env, encoding: "utf8", timeout: 12000, windowsHide: true });
    expect(execFileSync(oldBin, ["-v"], { encoding: "utf8" })).toMatch(/^v18/);
    expect(run().stderr).toContain("需要 Node.js 20");
    env.PATH += path.delimiter + path.dirname(compatible);
    expect(run().status).toBe(0);
    env.PATH = path.dirname(oldBin);
    env.NVM_HOME = path.join(root, "versions");
    expect(run().status).toBe(0);
    env.APP_SERVICES_MCP_NODE = oldBin;
    expect(run().stderr).toMatch(/指定.*v18/);
  }, 30000);
});

describe.skipIf(process.platform !== "win32")("Windows 系统选目录", () => {
  it("用真实 PowerShell 传回中文目录，经手输、浏览、导入和重新扫描保留原路径", async () => {
    const root = temporary();
    const parent = path.join(root, "中文 父目录");
    const project = path.join(parent, "中文 项目");
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "sample", scripts: {dev: "vite"}, devDependencies: {vite: "*"} }));
    vi.stubEnv("ASM_PICK_TEST", project);
    // 用固定选择代替人工点击，仍经 Windows PowerShell 的实际输出管道。
    const picked = await pickWindowsFolder("Write-Output $env:ASM_PICK_TEST");
    expect(picked).toEqual({ path: project });
    expect(await pickWindowsFolder("$null")).toEqual({ canceled: true });
    let daemon = new DaemonServer({ port: 0, stateDir: path.join(root,"state") });
    try {
      let base = "http://127.0.0.1:" + (await daemon.start()).port;
      const browse = (dir: string) => fetch(base + "/api/fs/browse?path=" + encodeURIComponent(dir));
      expect((await (await browse(project)).json()).currentPath).toBe(project);
      expect((await (await browse(parent)).json()).entries[0].path).toBe(project);
      expect((await browse(path.join(parent, "不存在"))).ok).toBe(false);
      const post = (endpoint: string) => fetch(base + endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(picked) });
      expect((await post("/api/projects")).ok).toBe(true);
      const rescan = await (await post("/api/projects/rescan")).json();
      expect(rescan.services.length).toBeGreaterThan(0);
      expect(rescan.projectRoot).toBe(project);
      await daemon.stop();
      daemon = new DaemonServer({ port: 0, stateDir: path.join(root,"state") });
      base = "http://127.0.0.1:" + (await daemon.start()).port;
      expect(await (await fetch(base + "/projects")).json()).toMatchObject({projects:[project]});
    } finally { await daemon.stop(); }
  }, 45000);
});
