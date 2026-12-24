import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

// 在独立目录安装传入的候选包，仅连接本次启动的守护进程。
const tgz = path.resolve(process.argv[2]);
const root = await fs.mkdtemp(path.join(path.dirname(tgz), "smoke-"));
const state = path.join(root, "state");
const project = path.join(root, "sample");
const env = { ...process.env, APP_SERVICES_MCP_STATE_DIR: state, APP_SERVICES_MCP_PROJECTS: project };
let daemon;
let client;
let port;
try {
  await fs.mkdir(project);
  const reservation = net.createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const servicePort = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  await fs.writeFile(path.join(project, "serve.cjs"), 'require("node:http").createServer((q,r)=>r.end("sample")).listen(' + servicePort + ',"127.0.0.1")');
  await fs.writeFile(path.join(project, ".app-services-mcp.yaml"), JSON.stringify({services:{sample:{
    kind:"frontend", modulePath:".", port:servicePort, command:[process.execPath,path.join(project,"serve.cjs")]
  }}}));
  await fs.writeFile(path.join(project, "package.json"), JSON.stringify({name:"sample", scripts:{dev:"vite",build:"node -e \"console.log('sample-built')\""}, devDependencies:{vite:"*"}}));
  await fs.writeFile(path.join(root, "package.json"), '{"private":true}');
  const npm = process.env.npm_execpath;
  assert.ok(npm, "请通过 npm run smoke:npm 调用");
  const install = spawnSync(process.execPath, [npm, "install", "--ignore-scripts", "--no-audit", "--no-fund", tgz], { cwd:root, env, stdio:"inherit" });
  assert.equal(install.status, 0);
  const require = createRequire(path.join(root, "package.json"));
  const pkg = require("app-services-manager-mcp/package.json");
  const cli = path.resolve(path.dirname(require.resolve("app-services-manager-mcp/package.json")), pkg.bin["asm-mcp"]);
  await fs.access(path.join(root, "node_modules", ".bin", process.platform === "win32" ? "asm-mcp.cmd" : "asm-mcp"));
  daemon = spawn(process.execPath, [cli,"daemon","--port","0","--project",project], {cwd:root,env,stdio:"ignore",windowsHide:true});
  for (let attempt=0; attempt<200; attempt++) {
    assert.equal(daemon.exitCode, null);
    const record = await fs.readFile(path.join(state,"daemon.json"),"utf8").then(JSON.parse).catch(() => null);
    if (record?.pid === daemon.pid) { port = record.port; break; }
    await delay(100);
  }
  assert.ok(port);
  const sdk = createRequire(cli);
  const load = name => import(pathToFileURL(sdk.resolve("@modelcontextprotocol/sdk/client/" + name)).href);
  const {Client} = await load("index.js");
  const {StdioClientTransport} = await load("stdio.js");
  client = new Client({name:"asm-smoke",version:"1"});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[cli,"serve","--port",String(port),"--project",project],env,cwd:root}));
  assert.equal(client.getServerVersion().version,pkg.version);
  const {tools} = await client.listTools();
  for (const name of ["list_services","build_service","get_system_logs","get_agent_calls"]) assert.ok(tools.some(t=>t.name===name));
  const list = await client.callTool({name:"list_services",arguments:{}});
  assert.ok(!list.isError && JSON.stringify(list.content).includes("sample"));
  const build = await client.callTool({name:"build_project",arguments:{projectRoot:project,clean:false}});
  assert.ok(!build.isError && !JSON.stringify(build.content).includes('"failed"'), JSON.stringify(build.content));
  assert.equal(build.content[0].type,"text");
  assert.ok(JSON.parse(build.content[0].text).opId);
  const serviceCall = async name => {
    const result = await client.callTool({name, arguments:{projectRoot:project,serviceName:"sample"}});
    assert.ok(!result.isError, JSON.stringify(result.content));
    return JSON.parse(result.content[0].text);
  };
  try {
    assert.ok((await serviceCall("start_service")).ready);
    assert.equal(await (await fetch("http://127.0.0.1:" + servicePort)).text(), "sample");
    assert.ok((await serviceCall("check_health")).portListening);
  } finally {
    assert.ok((await serviceCall("stop_service")).stopped);
  }
  console.log(process.platform, pkg.version, tools.length, "项工具，独立安装、握手、服务发现、构建、启动、健康检查与停止通过");
} finally {
  await client?.close();
  if (daemon && daemon.exitCode === null) {
    const done = once(daemon,"close");
    const base = "http://127.0.0.1:" + port;
    const ping = port && await fetch(base + "/ping").then(r=>r.json()).catch(()=>null);
    if (ping?.pid === daemon.pid) {
      await fetch(base + "/api/shutdown",{method:"POST"}).catch(()=>null);
    } else daemon.kill();
    await done;
  }
  await fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
