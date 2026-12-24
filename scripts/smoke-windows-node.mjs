// 参数为已隔离解包的 NSIS 目录及含 npm 的 Node 18 官方发行目录。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";

assert.equal(process.platform, "win32");
const [bundle, oldNode] = process.argv.slice(2).map(p => path.resolve(p));
const exe = path.join(bundle, "app-services-manager-mcp-desktop.exe");
const privateNode = path.join(bundle, "dist/asm-runtime/node.exe");
const system = path.join(process.env.SystemRoot, "System32");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "asm-desktop-"));
const fingerprint = "JSON.stringify([process.version,process.execPath])";
async function freePort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function verify(withProject) {
  const dir = path.join(root, withProject ? "old" : "empty");
  const state = path.join(dir, "state");
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  await fs.mkdir(dir, { recursive: true });
  const env = { ...process.env, APP_SERVICES_MCP_STATE_DIR: state, APP_SERVICES_MCP_PROJECTS: "",
    APP_SERVICES_MCP_NODE: "", SPRING_MCP_NODE: "", APP_SERVICES_MCP_DAEMON_PORT: String(port),
    USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, WEBVIEW2_USER_DATA_FOLDER: path.join(dir, "webview"),
    NVM_HOME: "", NVM_DIR: "", FNM_DIR: "", NVM_SYMLINK: "", VOLTA_HOME: "",
    npm_config_cache: path.join(dir, "npm-cache"), npm_config_audit:"false", npm_config_fund:"false",
  };
  for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
  env.Path = [withProject && oldNode, system, path.join(system,"WindowsPowerShell/v1.0")].filter(Boolean).join(";");
  const desktop = spawn(exe, [], { env, cwd: dir, windowsHide: true, stdio: "ignore" });
  const closed = once(desktop, "close");
  let daemonPid;
  let service;
  async function post(endpoint, data) {
    const res = await fetch(base + endpoint, {method:"POST", body:JSON.stringify(data), headers:{"content-type":"application/json"}});
    const json = await res.json();
    assert.ok(res.ok, endpoint + " " + JSON.stringify(json));
    return json;
  }
  try {
    for (let i = 0; i < 240; i++) {
      const record = await fs.readFile(path.join(state,"daemon.json"),"utf8").then(JSON.parse).catch(() => null);
      if (record?.port === port) {
        const ping = await fetch(base + "/ping").then(r=>r.json()).catch(()=>null);
        if (ping?.pid === record.pid) { daemonPid = record.pid; break; }
      }
      assert.equal(desktop.exitCode, null);
      await delay(125);
    }
    assert.ok(daemonPid, "未取得本次桌面进程的 Daemon 回执");
    const info = await fetch(base + "/api/snapshot").then(r=>r.json());
    assert.equal(info.version.currentVersion, "0.12.0");
    assert.equal(await fs.realpath(info.version.nodePath), await fs.realpath(privateNode));
    assert.match(info.version.nodeVersion, /^v22\./);
    if (withProject) {
      const project = path.join(dir, "中文 父目录", "前端 项目");
      const servicePort = await freePort();
      await fs.mkdir(project, {recursive:true});
      await fs.writeFile(path.join(project, ".nvmrc"), "18\n");
      await fs.writeFile(path.join(project, "record.cjs"), "require('fs').writeFileSync(process.argv[2], " + fingerprint + ")");
      await fs.writeFile(path.join(project, "serve.cjs"), "require('http').createServer((q,r)=>r.end(" + fingerprint + ")).listen(" + servicePort + ",'127.0.0.1')");
      await fs.writeFile(path.join(project, "package.json"), JSON.stringify({name:"sample",version:"1.0.0",scripts:{
        install:"node record.cjs installed.json", build:"node record.cjs built.json", dev:"node serve.cjs"
      }}));
      await fs.writeFile(path.join(project, ".app-services-mcp.yaml"), JSON.stringify({services:{sample:{
        kind:"frontend",modulePath:".",port:servicePort,defaultScript:"dev"
      }}}));
      const imported = await post("/api/projects", {path:project});
      assert.equal(imported.projectRoot, project);
      const target = {projectRoot:project, serviceName:"sample"};
      const check = async pair => {
        assert.match(pair[0], /^v18\./);
        assert.equal(await fs.realpath(pair[1]), await fs.realpath(path.join(oldNode,"node.exe")));
      };
      for (const [action, marker] of [["install","installed.json"],["build","built.json"]]) {
        await post("/api/services/" + action, target);
        await check(JSON.parse(await fs.readFile(path.join(project, marker),"utf8")));
      }
      service = target;
      assert.ok((await post("/services/start", target)).ready);
      await check(await fetch("http://127.0.0.1:" + servicePort).then(r=>r.json()));
      await post("/services/stop", target);
      service = undefined;
    }
    console.log(withProject ? "仅旧版系统 Node：安装、构建、启动均为 Node 18" : "系统 PATH 无 Node：桌面就绪", "后台", info.version.nodeVersion);
  } finally {
    if (service) await post("/services/stop", service).catch(()=>{});
    desktop.kill();
    await closed;
    const ping = await fetch(base + "/ping").then(r=>r.json()).catch(()=>null);
    if (daemonPid && ping?.pid === daemonPid) await fetch(base + "/api/shutdown", {method:"POST"}).catch(()=>{});
    for (let i = 0; daemonPid && i < 60; i++) {
      try { process.kill(daemonPid, 0); } catch { break; }
      await delay(100);
    }
  }
}

try {
  await verify(false);
  await verify(true);
} finally {
  await fs.rm(root, {recursive:true, force:true, maxRetries:8, retryDelay:300});
}
