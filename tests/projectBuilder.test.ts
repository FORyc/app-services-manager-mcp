import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DaemonServer } from "../src/daemon/server.js";
import { DaemonClient } from "../src/daemon/client.js";
import { createSpringMcpServer } from "../src/mcp/server.js";
import { TaskQueue } from "../src/runtime/taskQueue.js";
import { executeBuildCommand, inspectReadiness, readinessCounts, resolveBuildCommands } from "../src/runtime/projectBuilder.js";
import type { DiscoveredService } from "../src/types.js";

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "asm-builder-")); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });

function service(kind: DiscoveredService["kind"], tool: DiscoveredService["buildTool"]): DiscoveredService {
  return { kind, buildTool: tool, name: "demo", projectRoot: root, moduleDir: root, modulePath: ".", profiles: [], port: 8181, actuatorBasePath: "/actuator" };
}
const write = (file: string, content = "") => fs.writeFile(path.join(root, file), content);
it.each([["", "npm"], ["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lockb", "bun"], ["bun.lock", "bun"]])("解析前端锁文件 %s", async (lock, pm) => {
  const svc = service("frontend", "npm");
  if (lock) await write(lock);
  await write("package.json", JSON.stringify({ scripts: { build: "vite build" }, dependencies: { vue: "*" } }));
  expect(await resolveBuildCommands(svc, "install", false)).toEqual([{ bin: pm, args: ["install"], cwd: root }]);
  expect((await resolveBuildCommands(svc, "full_build", false))[0].args).toEqual(["run", "build"]);
  expect((await inspectReadiness(svc)).readinessIssues[0].action).toBe("install");
  await fs.mkdir(path.join(root, "node_modules"));
  expect((await inspectReadiness(svc)).missingDependencies).toBe(false);
  await write("package.json", '{"packageManager":"yarn@4"}');
  expect((await resolveBuildCommands(svc, "install", false))[0].bin).toBe("yarn");
  expect(await resolveBuildCommands(svc, "full_build", false)).toEqual([]);
});

it("项目操作使用工作区根目录，服务构建保留子包目录", async () => {
  const svc = service("frontend", "pnpm");
  svc.moduleDir = path.join(root, "web");
  svc.modulePath = "web";
  await fs.mkdir(svc.moduleDir);
  await write("package.json", '{"workspaces":["web"],"packageManager":"pnpm@10","scripts":{"build":"root-build"}}');
  await write("web/package.json", '{"dependencies":{"vue":"*"},"scripts":{"build":"web-build"}}');
  await fs.mkdir(path.join(root, "node_modules"));
  expect((await inspectReadiness(svc)).missingDependencies).toBe(false);
  expect((await resolveBuildCommands(svc, "install", true))[0]).toMatchObject({ bin: "pnpm", cwd: root });
  expect((await resolveBuildCommands(svc, "full_build", true))[0].cwd).toBe(root);
  expect((await resolveBuildCommands(svc, "full_build", false))[0].cwd).toBe(svc.moduleDir);
});

it("解析 Maven 单模块、反应堆和 Gradle，并检测主类产物", async () => {
  const svc = service("spring-boot", "maven");
  expect((await resolveBuildCommands(svc, "install", false))[0].args).toEqual(["clean", "install", "-DskipTests"]);
  await write("pom.xml", "<project><modules><module>api</module></modules></project>");
  svc.modulePath = "api";
  svc.moduleDir = path.join(root, "api");
  svc.mainClass = "demo.Main";
  await fs.mkdir(svc.moduleDir);
  const env = { env: {}, preflightErrors: [], warnings: [], mavenBin: "custom", mavenSettingsPath: "settings.xml", mavenLocalRepo: "repo" };
  expect(await resolveBuildCommands(svc, "full_build", false, {}, env)).toEqual([{ cwd: root, bin: "custom",
    args: ["-pl", "api", "-am", "-s", "settings.xml", "-Dmaven.repo.local=repo", "clean", "install", "-DskipTests"] }]);
  expect((await resolveBuildCommands(svc, "incremental_build", false))[0].args).toEqual(["-pl", "api", "compile", "-DskipTests"]);
  expect((await resolveBuildCommands(svc, "full_build", true, { clean: false, skipTests: false }))[0].args).toEqual(["install"]);
  for (const [tool, dir] of [["maven", "target/classes"], ["gradle", "build/classes/java/main"]] as const) {
    svc.buildTool = tool;
    const classes = path.join(svc.moduleDir, dir, "demo");
    await fs.mkdir(classes, { recursive: true });
    expect((await inspectReadiness(svc)).needsBuild).toBe(true);
    await fs.writeFile(path.join(classes, "Main.class"), "");
    expect((await inspectReadiness(svc)).needsBuild).toBe(false);
  }
  const wrapper = process.platform === "win32" ? "gradlew.bat" : "gradlew";
  await write(wrapper);
  expect((await resolveBuildCommands(svc, "full_build", false))[0]).toMatchObject({ bin: path.join(root, wrapper), args: ["clean", "build", "-x", "test"] });
  expect((await resolveBuildCommands(svc, "incremental_build", false))[0].args).toEqual(["classes", "-x", "test"]);
});

it.each([
  { files: ["requirements.txt"], pip: true, bin: "", args: ["-m", "pip", "install", "-r", "requirements.txt"] },
  { files: ["pyproject.toml", "poetry.lock"], pip: false, bin: "poetry", args: ["install"] },
  { files: ["pyproject.toml", "poetry.lock", "uv.lock"], pip: false, bin: "uv", args: ["sync"] },
  { files: ["pyproject.toml"], pip: false, bin: "uv", args: ["sync"] },
])("PATH 中存在 uv 时根据 $files 选择安装命令", async ({ files, pip, bin, args }) => {
  const win = process.platform === "win32";
  await write(win ? "uv.exe" : "uv");
  for (const file of files) await write(file);
  const py = service("python", "pip");
  py.pythonRuntime = "venv";
  const env = { env: { PATH: root }, warnings: [], preflightErrors: [] };
  const commands = await resolveBuildCommands(py, "install", false, {}, env);
  expect(commands.at(-1)).toEqual({ cwd: root, bin: pip ? path.join(root, ".venv", win ? "Scripts/python.exe" : "bin/python") : bin, args });
});

it("检测 Python 和 Go 依赖并选择安装命令", async () => {
  const py = service("python", "pip");
  py.pythonRuntime = "venv";
  const env = { env: { PATH: "" }, warnings: [], preflightErrors: [] };
  await write("requirements.txt");
  expect((await inspectReadiness(py)).missingDependencies).toBe(true);
  expect((await resolveBuildCommands(py, "install", false, {}, env)).at(-1)?.args).toEqual(["-m", "pip", "install", "-r", "requirements.txt"]);
  await fs.mkdir(path.join(root, ".venv"));
  expect((await inspectReadiness(py)).missingDependencies).toBe(false);
  await write("poetry.lock");
  expect((await resolveBuildCommands(py, "install", false, {}, env))[0].bin).toBe("poetry");
  await write("uv.lock");
  expect((await resolveBuildCommands(py, "install", false, {}, env))[0].bin).toBe("uv");
  const go = service("go", "go");
  await write("go.mod");
  expect(readinessCounts([await inspectReadiness(go), { needsBuild: true }])).toEqual({ unreadyCount: 2, missingDepsCount: 1, unbuiltCount: 1 });
  await write("go.sum");
  expect((await inspectReadiness(go)).missingDependencies).toBe(false);
  expect((await resolveBuildCommands(go, "install", false))[0].args).toEqual(["mod", "download"]);
  expect((await resolveBuildCommands(go, "full_build", false))[0].args).toEqual(["build", "./..."]);
});

it("运行中逐行输出日志，取消后终止子进程树", async () => {
  const queue = new TaskQueue();
  let ready!: (pids: number[]) => void;
  const live = new Promise<number[]>(resolve => { ready = resolve; });
  const script = "const child = require('child_process').spawn(process.execPath, ['-e','setInterval(()=>{},10000)'], {stdio:'ignore',windowsHide:true}); console.error(process.pid,child.pid);";
  const running = queue.enqueue({ kind: "full_build", projectRoot: root, serviceName: "demo" }, (signal, setCancellable) =>
    executeBuildCommand({ cwd: root, bin: process.execPath, args: ["-e", script] }, process.env, signal,
      (line, stream) => { if (stream === "stderr") ready(line.split(" ").map(Number)); }, setCancellable));
  const pids = await live;
  const rejected = expect(running).rejects.toThrow();
  queue.cancel(queue.snapshot().running[0].id);
  await rejected;
  for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  expect(queue.snapshot().recent[0].status).toBe("cancelled");
}, 15000);

it("通过守护进程执行项目和服务操作，并注册 MCP 工具", async () => {
  await fs.mkdir(path.join(root, "fixture"));
  await write("fixture/package.json", '{"name":"local-fixture","version":"1.0.0"}');
  const pkg = { name: "demo", dependencies: { "local-fixture": "file:./fixture" }, scripts: { dev: "vite" } };
  await write("package.json", JSON.stringify(pkg));
  const daemon = new DaemonServer({ port: 0, stateDir: path.join(root, ".state"), initialProjects: [root], persistProjects: false, writeStateFile: false });
  const { port } = await daemon.start();
  const base = "http://127.0.0.1:" + port;
  const client = new Client({ name: "test", version: "1" });
  const server = createSpringMcpServer({ client: new DaemonClient({ port, autoStart: false }), defaultProjects: [root] });
  try {
    const { services } = await (await fetch(base + "/api/services")).json();
    expect(services[0]).toMatchObject({ needsBuild: false, missingDependencies: true });
    const before = await (await fetch(base + "/api/projects")).json();
    expect(before.projects[0]).toMatchObject({ unreadyCount: 1, missingDepsCount: 1, unbuiltCount: 0 });
    for (const scope of ["projects", "services"]) {
      for (const action of ["install", "build"]) {
        const res = await fetch(base + "/api/" + scope + "/" + action, { method: "POST", body: JSON.stringify({
          projectRoot: root, ...(scope === "services" ? { serviceId: services[0].serviceId } : {}),
        }) });
        const body = await res.json();
        expect(body.error).toBeUndefined();
        expect(body.message).toBe(action === "build" ? "无 build 脚本，已跳过" : "已完成");
      }
    }
    const snapshot = await (await fetch(base + "/api/snapshot")).json();
    expect(snapshot.projects[0].unreadyCount).toBe(0);
    expect(snapshot.services[0].readinessIssues).toEqual([]);

    await write("package.json", JSON.stringify({ ...pkg, scripts: { ...pkg.scripts, build: "node long.cjs" } }));
    await write("long.cjs", "console.log('stream-ready'); setInterval(()=>{},10000);");
    for (const method of ["POST", "DELETE"]) {
      const query = new URLSearchParams({ projectRoot: root, serviceName: services[0].name });
      const stream = await fetch(base + "/api/logs/stream?" + query, { signal: AbortSignal.timeout(15000) });
      const reader = stream.body!.getReader();
      try {
        const build = fetch(base + "/api/services/build", { method: "POST", body: JSON.stringify({ serviceId: services[0].serviceId, requestId: method }) });
        const decoder = new TextDecoder();
        let events = "";
        while (!events.includes("[全量编译] stream-ready")) {
          const { done, value } = await reader.read();
          if (done) throw new Error("构建日志流提前关闭");
          events += decoder.decode(value, { stream: true });
        }
        const queue = await (await fetch(base + "/api/queue")).json();
        const id = queue.running[0].id;
        const cancel = await fetch(base + "/api/queue/" + id + (method === "POST" ? "/cancel" : ""), { method });
        expect(cancel.ok).toBe(true);
        expect((await build).status).toBe(409);
      } finally {
        await reader.cancel();
      }
    }
    await fetch(base + "/api/queue/pause", { method: "POST", body: JSON.stringify({ paused: true }) });
    const pending = fetch(base + "/api/projects/install", { method: "POST", body: JSON.stringify({ projectRoot: root, requestId: "queued" }) });
    await expect.poll(async () => (await (await fetch(base + "/api/queue")).json()).queued.length).toBe(1);
    const { queued } = await (await fetch(base + "/api/queue")).json();
    expect((await fetch(base + "/api/queue/" + queued[0].id, { method: "DELETE" })).ok).toBe(true);
    expect((await pending).status).toBe(409);

    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    expect((await client.listTools()).tools.map(t => t.name)).toEqual(expect.arrayContaining(["install_dependencies", "build_project", "build_service"]));
  } finally {
    await client.close();
    await server.close();
    await daemon.stop();
  }
}, 60000);
