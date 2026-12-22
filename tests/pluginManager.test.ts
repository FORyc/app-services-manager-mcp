import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LanguageAdapterRegistry } from "../src/languages/registry.js";
import type { LanguageAdapter } from "../src/languages/types.js";
import { createDefaultPluginManager } from "../src/plugins/builtins/index.js";
import { PluginManager } from "../src/plugins/pluginManager.js";
import type { AppPlugin } from "../src/plugins/types.js";
import { DaemonServer } from "../src/daemon/server.js";
import { DaemonClient } from "../src/daemon/client.js";
import { createSpringMcpServer } from "../src/mcp/server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const tmpDirs: string[] = [];

async function makeTempDir(prefix = "asm-plugin-test-"): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function createMockGoAdapter(): LanguageAdapter {
  return {
    id: "go-mock",
    displayName: "Go Mock",
    kind: "go",
    priority: 90,
    supportedBuildTools: ["go"],
    capabilities: {
      debug: false,
      fastCompile: false,
      hotReload: false,
      upstreamBuild: false,
      managedRuntimeInstall: false,
    },
    dependencyConfigFields: [],
    matchesService: (s) => (s.kind as string) === "go",
    discover: async () => [],
    detectReadiness: (_svc, line) => ({ ready: /listening on/i.test(line) }),
    getDefaultHealthCheck: (s) => ({
      type: "http",
      path: s.port ? "/healthz" : "/",
      expectedStatuses: [200],
    }),
    extractLogErrors: () => [],
  };
}

describe("Plugin Architecture (PluginManager & Built-in Plugins)", () => {
  it("registers built-in java & frontend adapters and cleanly unregisters/restores on toggle", async () => {
    const stateDir = await makeTempDir();
    const languageRegistry = new LanguageAdapterRegistry();
    const pm = await createDefaultPluginManager({
      stateDir,
      languageRegistry,
      loadExternal: false,
    });

    expect(Boolean(languageRegistry.get("java"))).toBe(true);
    expect(Boolean(languageRegistry.get("frontend"))).toBe(true);
    expect(Boolean(languageRegistry.get("python"))).toBe(true);
    expect(Boolean(languageRegistry.get("go"))).toBe(true);
    expect(pm.getDebugProviders().some((d) => d.id === "java-arthas-jdwp")).toBe(true);
    const rootPkg = JSON.parse(
      await fsp.readFile(path.resolve(__dirname, "..", "package.json"), "utf8")
    ) as { version: string };
    expect(pm.get("builtin-java")?.version).toBe(rootPkg.version);
    expect(pm.get("builtin-frontend")?.version).toBe(rootPkg.version);
    expect(pm.get("builtin-java-devtools")?.version).toBe(rootPkg.version);

    // Disable builtin-frontend -> unregisters 'frontend' from LanguageAdapterRegistry
    const disabled = await pm.disable("builtin-frontend");
    expect(disabled.enabled).toBe(false);
    expect(disabled.status).toBe("disabled");
    expect(Boolean(languageRegistry.get("frontend"))).toBe(false);
    expect(Boolean(languageRegistry.get("java"))).toBe(true);

    // Re-enable builtin-frontend -> restores 'frontend'
    const enabled = await pm.enable("builtin-frontend");
    expect(enabled.enabled).toBe(true);
    expect(enabled.status).toBe("enabled");
    expect(Boolean(languageRegistry.get("frontend"))).toBe(true);

    await pm.shutdownAll();
  });

  it("registers and cleanly disposes custom plugin adapter, hook, log parser, and MCP tool", async () => {
    const stateDir = await makeTempDir();
    const languageRegistry = new LanguageAdapterRegistry();
    const pm = new PluginManager({ stateDir, languageRegistry });

    const hookEvents: Array<Record<string, unknown>> = [];
    let teardownCalled = false;

    const customPlugin: AppPlugin = {
      id: "custom-go-suite",
      name: "Custom Go Suite",
      version: "1.0.0",
      description: "Registers Go adapter, hook, log parser, and MCP tool",
      category: "custom",
      configSchema: [
        { key: "greeting", label: "Greeting", type: "string", defaultValue: "hello" },
      ],
      setup(ctx) {
        const cfg = ctx.getConfig<{ greeting: string }>();
        ctx.registerLanguageAdapter(createMockGoAdapter());
        ctx.registerHook("serviceReady", (payload) => {
          hookEvents.push({ ...payload, greeting: cfg.greeting });
        });
        ctx.registerLogParser({
          id: "go-panic-parser",
          parse: () => [
            {
              exceptionType: "GoPanic",
              message: "panic: runtime error",
              rootCause: "nil pointer dereference",
              count: 1,
              firstSeen: "2026-01-01T00:00:00Z",
              lastSeen: "2026-01-01T00:00:00Z",
              sampleStack: ["panic: runtime error"],
            },
          ],
        });
        ctx.registerMcpTool({
          name: "go_suite_ping",
          description: "Ping custom Go plugin",
          handler: async (args) => ({ greeting: cfg.greeting, args }),
        });
      },
      teardown() {
        teardownCalled = true;
      },
    };

    const summary = await pm.register(customPlugin);
    expect(summary.status).toBe("enabled");
    expect(summary.counts.languageAdapters).toBe(1);
    expect(summary.counts.hooks).toBe(1);
    expect(summary.counts.logParsers).toBe(1);
    expect(summary.counts.mcpTools).toBe(1);

    expect(Boolean(languageRegistry.get("go-mock"))).toBe(true);
    expect(pm.getLogParsers()).toHaveLength(1);
    expect(pm.getMcpTools().map((t) => t.name)).toContain("go_suite_ping");

    const toolRes = await pm.getMcpTools()[0].handler({ x: 1 });
    expect(toolRes).toEqual({ greeting: "hello", args: { x: 1 } });

    await pm.emitHook("serviceReady", { serviceName: "orders-go" });
    expect(hookEvents).toHaveLength(1);
    expect(hookEvents[0]).toMatchObject({ serviceName: "orders-go", greeting: "hello" });

    // Disable -> all registrations disposed cleanly
    await pm.disable("custom-go-suite");
    expect(teardownCalled).toBe(true);
    expect(Boolean(languageRegistry.get("go-mock"))).toBe(false);
    expect(pm.getLogParsers()).toHaveLength(0);
    expect(pm.getMcpTools()).toHaveLength(0);

    await pm.emitHook("serviceReady", { serviceName: "orders-go-2" });
    expect(hookEvents).toHaveLength(1);
  });

  it("persists enabled/disabled state and per-plugin config across PluginManager restarts", async () => {
    const stateDir = await makeTempDir();

    // First instance: disable builtin-frontend and update builtin-java-devtools config
    const pm1 = await createDefaultPluginManager({
      stateDir,
      languageRegistry: new LanguageAdapterRegistry(),
      loadExternal: false,
    });
    await pm1.disable("builtin-frontend");
    await pm1.updateConfig("builtin-java-devtools", { arthasIdleTimeoutMinutes: 25 });
    await pm1.shutdownAll();

    // Verify plugins.json was written
    const raw = await fsp.readFile(path.join(stateDir, "plugins.json"), "utf8");
    const persisted = JSON.parse(raw);
    expect(persisted.enabled["builtin-frontend"]).toBe(false);
    expect(persisted.configs["builtin-java-devtools"].arthasIdleTimeoutMinutes).toBe(25);

    // Second instance reading the same stateDir
    const reg2 = new LanguageAdapterRegistry();
    const pm2 = await createDefaultPluginManager({
      stateDir,
      languageRegistry: reg2,
      loadExternal: false,
    });
    expect(pm2.get("builtin-frontend")?.enabled).toBe(false);
    expect(Boolean(reg2.get("frontend"))).toBe(false);
    expect(Boolean(reg2.get("java"))).toBe(true);
    expect(pm2.get("builtin-java-devtools")?.config.arthasIdleTimeoutMinutes).toBe(25);

    await pm2.shutdownAll();
  });

  it("loads external .mjs plugins via pathToFileURL and isolates broken plugins without crashing", async () => {
    const stateDir = await makeTempDir();
    const pluginsDir = path.join(stateDir, "plugins");
    await fsp.mkdir(pluginsDir, { recursive: true });

    // Valid external plugin
    const goodPath = path.join(pluginsDir, "good-plugin.mjs");
    await fsp.writeFile(
      goodPath,
      `export default {
  id: "ext-good",
  name: "External Good Plugin",
  version: "0.3.0",
  description: "Loaded from temp plugins dir",
  category: "mcp",
  setup(ctx) {
    ctx.registerMcpTool({
      name: "ext_hello",
      description: "Say hello from external plugin",
      handler: () => ({ ok: true, from: "ext-good" }),
    });
  },
};
`,
      "utf8"
    );

    // Broken external plugin (throws on setup)
    const brokenSetupPath = path.join(pluginsDir, "broken-setup.mjs");
    await fsp.writeFile(
      brokenSetupPath,
      `export default {
  id: "ext-broken-setup",
  name: "Broken Setup Plugin",
  version: "0.1.0",
  description: "Throws during setup",
  category: "custom",
  setup() {
    throw new Error("boom in setup");
  },
};
`,
      "utf8"
    );

    // Broken external plugin (syntax/import error)
    const brokenImportPath = path.join(pluginsDir, "broken-import.mjs");
    await fsp.writeFile(brokenImportPath, `throw new Error("boom on import");
`, "utf8");

    const pm = new PluginManager({ stateDir, pluginsDir });
    const loaded = await pm.loadExternalPlugins();

    expect(loaded.length).toBe(3);
    const good = pm.get("ext-good");
    expect(good?.status).toBe("enabled");
    expect(good?.source).toBe("external");
    expect(pm.getMcpTools().map((t) => t.name)).toContain("ext_hello");

    const brokenSetup = pm.get("ext-broken-setup");
    expect(brokenSetup?.status).toBe("error");
    expect(brokenSetup?.error).toContain("boom in setup");

    const brokenImport = pm.get("external:broken-import");
    expect(brokenImport?.status).toBe("error");
    expect(brokenImport?.error).toContain("boom on import");

    await pm.shutdownAll();
  });

  it("exposes Daemon REST endpoints: GET /api/plugins, toggle, config, and reload", async () => {
    const stateDir = await makeTempDir("asm-daemon-plugins-");
    const daemon = new DaemonServer({
      host: "127.0.0.1",
      port: 0,
      stateDir,
      writeStateFile: false,
      persistProjects: true,
      persistLogs: false,
      persistSystemLogs: false,
    });
    await daemon.start();

    try {
      // 1. GET /api/plugins
      const listRes = await fetch(`${daemon.url}/api/plugins`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        pluginsDir: string;
        plugins: Array<{ id: string; enabled: boolean; status: string; config: Record<string, unknown> }>;
      };
      expect(listJson.pluginsDir).toBe(path.join(stateDir, "plugins"));
      expect(listJson.plugins.map((p) => p.id)).toEqual(
        expect.arrayContaining([
          "builtin-java",
          "builtin-frontend",
          "builtin-java-devtools",
          "builtin-python",
          "builtin-go",
        ])
      );

      // 2. POST /api/plugins/builtin-frontend/toggle -> false
      const toggleRes = await fetch(`${daemon.url}/api/plugins/builtin-frontend/toggle`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      expect(toggleRes.status).toBe(200);
      const toggleJson = (await toggleRes.json()) as { plugin: { id: string; enabled: boolean; status: string } };
      expect(toggleJson.plugin.enabled).toBe(false);
      expect(toggleJson.plugin.status).toBe("disabled");

      // Confirm /api/languages reflects frontend disabled!
      const langRes = await fetch(`${daemon.url}/api/languages`);
      const langJson = (await langRes.json()) as { languages: Array<{ id: string }> };
      expect(langJson.languages.map((l) => l.id)).not.toContain("frontend");
      expect(langJson.languages.map((l) => l.id)).toContain("java");

      // 3. POST /api/plugins/builtin-java-devtools/config
      const cfgRes = await fetch(`${daemon.url}/api/plugins/builtin-java-devtools/config`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ config: { arthasIdleTimeoutMinutes: 15, maxFastJavacFiles: 8 } }),
      });
      expect(cfgRes.status).toBe(200);
      const cfgJson = (await cfgRes.json()) as { plugin: { config: Record<string, unknown> } };
      expect(cfgJson.plugin.config.arthasIdleTimeoutMinutes).toBe(15);
      expect(cfgJson.plugin.config.maxFastJavacFiles).toBe(8);

      // 4. Drop an external plugin and POST /api/plugins/reload
      await fsp.mkdir(listJson.pluginsDir, { recursive: true });
      await fsp.writeFile(
        path.join(listJson.pluginsDir, "demo-reload.mjs"),
        `export default {
  id: "ext-reload-demo",
  name: "Reload Demo",
  version: "0.1.0",
  description: "Added dynamically",
  category: "custom",
  setup() {},
};
`,
        "utf8"
      );

      const reloadRes = await fetch(`${daemon.url}/api/plugins/reload`, { method: "POST" });
      expect(reloadRes.status).toBe(200);
      const reloadJson = (await reloadRes.json()) as { plugins: Array<{ id: string; status: string }> };
      expect(reloadJson.plugins.find((p) => p.id === "ext-reload-demo")?.status).toBe("enabled");
    } finally {
      await daemon.stop();
    }
  });

  it("exposes external plugin MCP tools over Daemon HTTP and remote MCP server (tools/list & tools/call)", async () => {
    const stateDir = await makeTempDir("asm-daemon-mcp-tools-");
    const pluginsDir = path.join(stateDir, "plugins");
    await fsp.mkdir(pluginsDir, { recursive: true });
    await fsp.writeFile(
      path.join(pluginsDir, "echo-tool.mjs"),
      `export default {
  id: "ext-echo-mcp",
  name: "Echo MCP",
  version: "0.1.0",
  description: "Registers qa_echo tool",
  category: "mcp",
  setup(ctx) {
    ctx.registerMcpTool({
      name: "qa_echo",
      description: "Echo input text",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string", description: "Text to echo" } },
        required: ["text"],
      },
      handler: async (args) => ({ echoed: args.text }),
    });
  },
};
`,
      "utf8"
    );

    const daemon = new DaemonServer({
      host: "127.0.0.1",
      port: 0,
      stateDir,
      writeStateFile: false,
      persistProjects: false,
      persistLogs: false,
      persistSystemLogs: false,
    });
    await daemon.start();

    try {
      const parsedUrl = new URL(daemon.url);
      const client = new DaemonClient({
        host: parsedUrl.hostname,
        port: Number(parsedUrl.port),
        stateDir,
        autoStart: false,
      });

      const tools = await client.listPluginMcpTools();
      expect(tools.map((t) => t.name)).toContain("qa_echo");

      const direct = await client.callPluginMcpTool("qa_echo", { text: "hi-daemon" });
      expect(direct).toEqual({ echoed: "hi-daemon" });

      // Remote MCP server (no in-process pluginManager, matching `cli.js serve`)
      const mcp = createSpringMcpServer({ client });
      const lowLevel = mcp.server as unknown as {
        _requestHandlers: Map<string, (req: unknown, extra: unknown) => Promise<unknown>>;
      };
      const listRes = (await lowLevel._requestHandlers.get("tools/list")!(
        { method: "tools/list", params: {} },
        {}
      )) as { tools: Array<{ name: string }> };
      expect(listRes.tools.map((t) => t.name)).toContain("qa_echo");

      const callRes = (await lowLevel._requestHandlers.get("tools/call")!(
        { method: "tools/call", params: { name: "qa_echo", arguments: { text: "via-mcp" } } },
        {}
      )) as { isError?: boolean; content: Array<{ text: string }> };
      expect(callRes.isError).toBeFalsy();
      expect(JSON.parse(callRes.content[0].text)).toEqual({ echoed: "via-mcp" });
    } finally {
      await daemon.stop();
    }
  });

  it("refreshes registered projects and /api/env/check cache when toggling builtin-frontend", async () => {
    const stateDir = await makeTempDir("asm-daemon-env-refresh-");
    const webDir = await makeTempDir("asm-web-proj-");
    await fsp.writeFile(
      path.join(webDir, "package.json"),
      JSON.stringify({ name: "demo-web", scripts: { dev: "vite" }, devDependencies: { vite: "^5.0.0" } }),
      "utf8"
    );

    const daemon = new DaemonServer({
      host: "127.0.0.1",
      port: 0,
      stateDir,
      writeStateFile: false,
      persistProjects: true,
      persistLogs: false,
      persistSystemLogs: false,
    });
    await daemon.start();

    try {
      const regRes = await fetch(`${daemon.url}/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectRoot: webDir }),
      });
      expect(regRes.status).toBe(200);

      // Disable builtin-frontend
      await fetch(`${daemon.url}/api/plugins/builtin-frontend/toggle`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      const envOff = (await (await fetch(`${daemon.url}/api/env/check`)).json()) as {
        projects: Array<{ projectRoot: string; hasFrontendServices: boolean }>;
      };
      expect(envOff.projects.find((p) => p.projectRoot === webDir)?.hasFrontendServices).toBe(false);

      // Re-enable builtin-frontend -> env check should immediately reflect hasFrontendServices: true
      await fetch(`${daemon.url}/api/plugins/builtin-frontend/toggle`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
      const envOn = (await (await fetch(`${daemon.url}/api/env/check`)).json()) as {
        projects: Array<{ projectRoot: string; hasFrontendServices: boolean }>;
      };
      expect(envOn.projects.find((p) => p.projectRoot === webDir)?.hasFrontendServices).toBe(true);
    } finally {
      await daemon.stop();
    }
  });
});
