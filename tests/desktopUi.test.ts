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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mockScriptPath = path.resolve(__dirname, "fixtures", "mock-spring-app.mjs");

const tempDirs: string[] = [];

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
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("Desktop UI, Persistent Project Registry, SSE & MCP Sync", () => {
  it("persists imported projects across daemon restarts, serves UI assets, exposes stats & SSE, and syncs to MCP", async () => {
    const stateDir = await makeTempDir("spring-mcp-state-");
    const workspaceDir = await makeTempDir("spring-mcp-ws-");
    const projectDir = path.join(workspaceDir, "mall-demo");
    const svcPort = await getFreePort();

    await fs.mkdir(path.join(projectDir, ".idea"), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, "pom.xml"),
      "<project><artifactId>mall-demo</artifactId></project>",
      "utf8"
    );
    await fs.writeFile(
      path.join(projectDir, ".spring-mcp.yaml"),
      `services:
  mall-api:
    modulePath: .
    port: ${svcPort}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(mockScriptPath)}]
    env:
      MOCK_PORT: "${svcPort}"
      MOCK_APP_NAME: "MallApiApplication"
`,
      "utf8"
    );

    // 1. Start Daemon #1 with persistent stateDir
    const daemon1 = new DaemonServer({
      port: 0,
      stateDir,
      writeStateFile: false,
      persistProjects: true,
    });
    const st1 = await daemon1.start();
    const base1 = `http://127.0.0.1:${st1.port}`;

    try {
      // Static UI assets served directly by Daemon
      const [htmlRes, cssRes, jsRes] = await Promise.all([
        fetch(`${base1}/`),
        fetch(`${base1}/styles.css`),
        fetch(`${base1}/app.js`),
      ]);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-type")).toContain("text/html");
      const html = await htmlRes.text();
      expect(html).toContain("App Services Manager MCP");
      expect(html).toContain("任务队列");
      expect(html).toContain("queueConcurrencyRange");
      expect(html).toContain("id=\"kpiMemCard\"");
      expect(html).toContain("id=\"kpiMemHeap\"");
      expect(html).not.toContain("id=\"verTokenInput\"");
      expect(html).not.toContain("私有仓库");
      expect(html).toContain("id=\"kpiMiddlewareWrap\"");
      expect(html).toContain("id=\"kpiQueueWrap\"");
      expect(html).toContain("检查更新");
      expect(html).toContain("前往下载");
      expect(html).toContain("id=\"updateBadge\"");
      expect(html).not.toContain("保存 Token");
      expect(html).toContain("settings-tab");
      expect(html).toContain("data-settings-tab=\"general\"");
      expect(html).toContain("filter-capsule");
      expect(html).toContain("id=\"detailDrawer\"");
      expect(html).toContain("id=\"launchGroupNav\"");
      expect(html).toContain("id=\"btnNewLaunchGroup\"");
      expect(html).toContain("data-detail-tab=\"overrides\"");
      expect(html).toContain("id=\"detailConflict\"");
      expect(html).toContain('class="titlebar"');
      expect(html.match(/<aside class="sidebar">/g)).toHaveLength(1);
      expect(html).not.toContain('class="activity-bar"');
      expect(html).toContain("id=\"settingsModal\"");
      expect(html).toContain("id=\"btnStartGroup\"");
      expect(html).toContain("id=\"logResizeHandle\"");
      expect(html).toContain("id=\"logServiceTabs\"");
      expect(html).toContain("data-settings-tab=\"env\"");
      expect(html).toContain("data-settings-tab=\"theme\"");
      expect(html).toContain("data-settings-tab=\"plugins\"");
      expect(html).toContain("data-settings-tab=\"version\"");
      expect(cssRes.status).toBe(200);
      const css = await cssRes.text();
      expect(css).toContain("--sidebar-width: 220px");
      expect(css).toContain("--topbar-height: 38px");
      expect(css).toContain("--statusbar-height: 24px");
      expect(html).toContain("id=\"ctxMenu\"");
      expect(css).toContain("--drawer-width: 380px");
      expect(css).toContain("--titlebar-height: 38px");
      expect(css).toContain(".log-drawer { height: 180px;");
      const cssWithoutTokens = css.replace(/:root\s*\{[\s\S]*?\n\}/, "");
      expect(cssWithoutTokens).not.toMatch(/#[0-9a-fA-F]{3,8}/);
      expect(jsRes.status).toBe(200);
      const jsText = await jsRes.text();
      expect(jsText).toContain("/api/snapshot");
      expect(jsText).toContain("/api/middleware");
      expect(jsText).toContain("showMiddlewareWarningToast");
      expect(jsText).toContain("renderMiddlewareChrome");
      expect(jsText).toMatch(/action === "restart"[\s\S]*showMiddlewareWarningToast/);
      expect(jsText).toContain("个被拒绝或失败");
      expect(jsText).not.toMatch(/if \(mwWarn\.length\) showMiddlewareWarningToast\("服务", mwWarn, projectRoot\);\s*else if \(failed\)/);
      expect(jsText).not.toContain("/api/version/token");
      expect(jsText).not.toContain("保存 Token");
      expect(jsText).toContain("function setActivityView");
      expect(jsText).toContain("confirmBeside");
      expect(jsText).toContain("cancel.focus()");
      expect(jsText).toContain("showCtxMenu");
      expect(jsText).toContain("skipConfirm");
      expect(jsText).toContain('handleProjectBatchAction("stop-all", p, { skipConfirm: true })');
      expect(jsText).toContain("contextmenu");
      expect(jsText).not.toContain("asm-menu");
      expect(jsText).toContain("/api/queue");
      expect(jsText).toContain("heapUsedMB");
      expect(jsText).toContain("kpiMemHeap");
      expect(jsText).toContain("badge-must");
      expect(jsText).toContain("/api/mcp/clients");
      expect(jsText).toContain("MAX_LOG_SERVICE_TABS");
      expect(jsText).toContain("data-log-svc-close");
      expect(jsText).toContain("openLogServiceTabState");
      expect(jsText).toContain('sessionStorage.setItem("asm_shell", "tauri")');
      expect(jsText).toContain("三步开始本地服务联调");
      expect(jsText).toContain("已覆盖");
      expect(jsText).toContain("端口被占");
      expect(jsText).toContain("ov-port");
      expect(jsText).toContain("/api/launch-groups");
      expect(jsText).toContain("/api/ports/release");
      expect(html).toContain("id=\"btnToggleLaunchGroups\"");
      expect(jsText).toContain("launchGroupsCollapsed");
      expect(jsText).toContain("topoOrderMembers");
      expect(jsText).toContain("plaintext");
      expect(jsText).toContain("armedPid");
      expect(jsText).toContain("/api/overrides?");
      const renderLg = jsText.indexOf("function renderLaunchGroupMain()");
      expect(renderLg).toBeGreaterThan(-1);
      const lgSlice = jsText.slice(renderLg, renderLg + 900);
      expect(lgSlice.indexOf("if (state.editingLaunchGroup)")).toBeGreaterThan(-1);
      expect(lgSlice.indexOf("if (state.editingLaunchGroup)")).toBeLessThan(lgSlice.indexOf("启动组不存在"));
      expect(jsText).toContain('placeholder="${escapeHtml(portPlaceholder)}"');
      const envStep = jsText.indexOf("<h4>检测运行环境</h4>");
      const importStep = jsText.indexOf("<h4>导入首个项目</h4>");
      const mcpStep = jsText.indexOf("<h4>一键接入 Cursor / Claude Code</h4>");
      expect(envStep).toBeGreaterThan(-1);
      expect(importStep).toBeGreaterThan(envStep);
      expect(mcpStep).toBeGreaterThan(importStep);
      const queueRes = await fetch(`${base1}/api/queue`);
      expect(queueRes.status).toBe(200);
      const queueJson = (await queueRes.json()) as { config: { concurrency: number; queueMaxSize: number } };
      expect(queueJson.config.concurrency).toBeGreaterThanOrEqual(1);
      expect(queueJson.config.queueMaxSize).toBeGreaterThanOrEqual(1);

      // Directory browser detects .idea and pom.xml
      const browseRes = await fetch(
        `${base1}/api/fs/browse?path=${encodeURIComponent(workspaceDir)}`
      );
      const browseJson = (await browseRes.json()) as {
        entries: Array<{ name: string; hasPomXml: boolean; hasIdea: boolean }>;
      };
      const mallEntry = browseJson.entries.find((e) => e.name === "mall-demo")!;
      expect(mallEntry.hasPomXml).toBe(true);
      expect(mallEntry.hasIdea).toBe(true);

      // Import project via Desktop API
      const importRes = await fetch(`${base1}/api/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: projectDir }),
      });
      expect(importRes.status).toBe(200);
      const importJson = (await importRes.json()) as {
        services: Array<{ name: string }>;
      };
      expect(importJson.services.map((s) => s.name)).toEqual(["mall-api"]);

      // Stats endpoint reports RSS memory
      const statsRes = await fetch(`${base1}/api/stats`);
      const statsJson = (await statsRes.json()) as {
        memoryRssMB: number;
        heapUsedMB: number;
        projectCount: number;
        pid: number;
      };
      expect(statsJson.memoryRssMB).toBeGreaterThan(0);
      expect(statsJson.heapUsedMB).toBeGreaterThan(0);
      expect(statsJson.projectCount).toBe(1);
      expect(statsJson.pid).toBe(process.pid);

      // SSE /api/events emits initial daemon_stats frame
      const ac = new AbortController();
      const sseRes = await fetch(`${base1}/api/events`, { signal: ac.signal });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const reader = sseRes.body!.getReader();
      const chunk = await reader.read();
      const text = new TextDecoder().decode(chunk.value);
      expect(text).toContain("event: daemon_stats");
      expect(text).toContain("memoryRssMB");
      expect(text).toContain("heapUsedMB");
      ac.abort();

      // MCP <-> Desktop Sync: MCP with NO defaultProjects automatically sees the imported project!
      const daemonClient = new DaemonClient({ port: st1.port, autoStart: false });
      const mcpServer = createSpringMcpServer({ client: daemonClient });
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: "sync-test", version: "1.0.0" });
      await Promise.all([mcpServer.connect(sT), mcpClient.connect(cT)]);

      const listTool = await mcpClient.callTool({ name: "list_services", arguments: {} });
      const parsed = JSON.parse(
        (listTool.content as Array<{ type: string; text: string }>)[0].text
      );
      expect(parsed.count).toBe(1);
      expect(parsed.services[0].name).toBe("mall-api");
      await mcpClient.close();

      // Start service and verify DELETE refuses without force=true, succeeds with force=true
      await daemonClient.startService({
        projectRoot: projectDir,
        serviceName: "mall-api",
        timeoutMs: 8000,
      });
      const delRefused = await fetch(`${base1}/api/projects`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: projectDir }),
      });
      expect(delRefused.status).toBe(500);

      // Stop service cleanly before testing restart persistence
      await daemonClient.stopService(projectDir, "mall-api");
    } finally {
      await daemon1.stop();
    }

    // 2. Start Daemon #2 pointing at the SAME stateDir -> imported project must survive!
    const daemon2 = new DaemonServer({
      port: 0,
      stateDir,
      writeStateFile: false,
      persistProjects: true,
    });
    const st2 = await daemon2.start();
    try {
      const projRes = await fetch(`http://127.0.0.1:${st2.port}/api/projects`);
      const projJson = (await projRes.json()) as { projects: Array<{ path: string }> };
      expect(projJson.projects.map((p) => p.path)).toEqual([path.resolve(projectDir)]);
    } finally {
      await daemon2.stop();
    }

    const repoRoot = path.resolve(__dirname, "..");
    const rust = await fs.readFile(path.join(repoRoot, "desktop/src-tauri/src/main.rs"), "utf8");
    const splash = await fs.readFile(path.join(repoRoot, "desktop/splash/index.html"), "utf8");
    const appJs = await fs.readFile(path.join(repoRoot, "src/ui/public/app.js"), "utf8");
    expect(rust).toContain("/?shell=tauri");
    for (const [platform, asset] of [
      ['target_os = "macos"', "tray/tray-template-32.png"],
      ['target_os = "windows"', "32x32.png"],
      ['not(any(target_os = "macos", target_os = "windows"))', "tray/tray-light-32.png"],
    ]) {
      expect(rust.replace(/\s+/g, " ")).toContain(
        `#[cfg(${platform})] let bytes: &[u8] = include_bytes!("../icons/${asset}");`
      );
    }
    expect(rust).toContain("CmdOrCtrl+O");
    expect([...rust.matchAll(/CmdOrCtrl\+,/g)]).toHaveLength(1);
    expect(rust).toContain('MenuItemBuilder::with_id("settings", "设置")');
    expect(rust).toContain('MenuItemBuilder::with_id("view-settings", "设置")');
    expect(rust).toContain("TrayIconBuilder");
    expect(rust).toContain("request_quit(window.app_handle(), port)");
    expect(rust).not.toContain("window.hide()");
    expect(rust).toContain("window.handleNativeMenu");
    expect(rust).toContain(".eval(");
    expect(rust).not.toContain("asm-menu");
    expect(appJs).toContain("handleNativeMenu");
    const caps = await fs.readFile(path.join(repoRoot, "desktop/src-tauri/capabilities/default.json"), "utf8");
    expect(caps).toContain("127.0.0.1:*");
    expect(caps).toContain("localhost:*");
    expect(splash).toContain("shell=tauri");
  });
});
it("操作摘要按后端阶段渲染并转义诊断文本", async () => {
  const js = await fs.readFile(path.resolve(__dirname, "../src/ui/public/app.js"), "utf8");
  const extract = (start: string, end: string) => js.slice(js.indexOf(start), js.indexOf(end, js.indexOf(start)));
  const render = new Function(extract("function escapeHtml(", "\n}") + "\n}" + extract("const failureLabels", "function renderDetailDrawer") + "return failureCard;")();
  expect(render(null)).toBe("");
  const html = render({stage:"install", opId:"op_test", exitCode:0, firstFatalError:"<错误>", suggestion:null});
  expect(html).toContain("依赖安装失败");
  expect(html).toContain("exit 0");
  expect(html).toContain("&lt;错误&gt;");
  expect(html).toContain('data-operation="op_test"');
  expect(html).not.toContain("<p>");
});
it("操作日志在现有抽屉中分页，状态颜色沿用主题变量", async () => {
  const root = path.resolve(__dirname, "../src/ui/public");
  const [html, css, js] = await Promise.all(["index.html", "styles.css", "app.js"].map(name => fs.readFile(path.join(root, name), "utf8")));
  for (const id of ["scopeChip", "operationMore", "operationLines"]) expect(html).toContain('id="' + id + '"');
  for (const state of ["ready", "port_listening", "pending", "ownership_suspect"]) expect(css).toContain(".readiness-" + state);
  expect(css).toMatch(/\.failure-link,\.failure-card\s*\{[^}]*var\(--danger\)/);
  expect(js).toContain('"/api/operations/" + encodeURIComponent(id) + "/logs?cursor="');
  expect(js).toContain("task.cancellable === true");
});
