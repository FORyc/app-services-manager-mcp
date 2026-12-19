# 功能插件化开发指南（Plugin Authoring Guide）

`app-services-manager-mcp` 内置了一套零依赖、低内存的轻量级插件架构（`src/plugins/`），支持将**语言适配器、日志解析器、调试能力、环境安装器、生命周期钩子与自定义 MCP 工具**以可插拔的方式注册到 Daemon、ServiceManager 与 MCP Server 中。

当插件被禁用或卸载时，`PluginContext` 会自动执行所有已记录的 disposer，彻底释放它注册的适配器、钩子与 MCP 工具，不产生内存泄漏。

---

## 1. 插件目录位置

将自定义插件放入用户状态目录的 `plugins/` 文件夹中即可自动加载：

- **macOS / Linux**：`~/.app-services-manager-mcp/plugins/`
- **Windows**：`%USERPROFILE%\.app-services-manager-mcp\plugins\`

支持以下两种放置形态：
1. **单文件 ESM 插件**：`~/.app-services-manager-mcp/plugins/my-plugin.mjs`（或 `.js`）
2. **目录形态插件**：`~/.app-services-manager-mcp/plugins/my-plugin/index.mjs`（或 `package.json` 的 `main` 字段指向入口文件）

放入后，可在桌面控制台顶部点击 **「插件」 → 「重新扫描插件目录」**，或调用 `POST /api/plugins/reload` 即时加载，无需重启。

---

## 2. 插件接口规范（`AppPlugin`）

一个插件模块需导出 `default`（或具名导出 `plugin`）对象，满足以下结构：

```ts
export interface AppPlugin {
  id: string;
  name: string;
  version: string;
  description: string;
  category: "language" | "devtools" | "logs" | "env" | "mcp" | "custom";
  defaultEnabled?: boolean;
  configSchema?: Array<{
    key: string;
    label: string;
    type: "string" | "number" | "boolean";
    defaultValue?: string | number | boolean;
    description?: string;
  }>;
  setup(ctx: PluginContext): Promise<void> | void;
  teardown?(ctx: PluginContext): Promise<void> | void;
}
```

### `PluginContext` 可用能力

| 方法 / 属性 | 说明 |
| --- | --- |
| `ctx.registerLanguageAdapter(adapter)` | 注册标准化 `LanguageAdapter` 到 `LanguageAdapterRegistry`（禁用时自动注销） |
| `ctx.registerLogParser(parser)` | 注册自定义日志异常解析器，`getLogErrors` 时自动合并输出 |
| `ctx.registerDebugProvider(provider)` | 注册调试能力描述与元数据 |
| `ctx.registerEnvInstaller(installer)` | 注册自定义运行时/工具安装器 |
| `ctx.registerMcpTool(tool)` | 注册自定义 MCP 工具，启用时动态暴露给 AI Agent，禁用时自动隐藏 |
| `ctx.registerHook(name, handler)` | 注册生命周期钩子：`beforeServiceStart` / `afterServiceStart` / `serviceReady` / `serviceStop` / `logError` |
| `ctx.getConfig()` | 获取已持久化的插件配置（自动与 `configSchema` 默认值合并） |
| `ctx.logger` | 作用域日志器（`info` / `warn` / `error`），统一写入系统日志 |

---

## 3. 完整示例：单文件 `.mjs` 插件

将以下内容保存为 `~/.app-services-manager-mcp/plugins/hello-python-plugin.mjs`：

```js
export default {
  id: "custom-python-helper",
  name: "Python FastAPI 扩展插件",
  version: "0.1.0",
  description: "演示如何在一个插件中同时注册语言适配器、自定义 MCP 工具与生命周期钩子。",
  category: "language",
  configSchema: [
    {
      key: "notifyOnReady",
      label: "服务就绪时打印提示日志",
      type: "boolean",
      defaultValue: true,
      description: "开启后在 serviceReady 钩子触发时写入系统日志",
    },
    {
      key: "defaultPort",
      label: "默认端口",
      type: "number",
      defaultValue: 8000,
    },
  ],

  setup(ctx) {
    const cfg = ctx.getConfig();

    // 1) 注册自定义语言适配器（禁用插件时自动从 LanguageAdapterRegistry 移除）
    ctx.registerLanguageAdapter({
      metadata: {
        id: "python",
        displayName: "Python (FastAPI / Uvicorn)",
        description: "示例 Python 服务适配器",
        version: "0.1.0",
        serviceKinds: ["python"],
        buildTools: ["pip", "uv", "poetry"],
        capabilities: {
          discovery: true,
          envDetection: false,
          dependencyConfig: false,
          lifecycle: true,
          healthCheck: true,
          logErrorParsing: false,
          debug: false,
          fastCompile: false,
          hotReload: false,
        },
      },
      id: "python",
      matchesService(service) {
        return service.kind === "python";
      },
      async discover() {
        return [];
      },
      detectStartupReady(line) {
        return { ready: /Uvicorn running on|Application startup complete/i.test(line) };
      },
      getDefaultHealthUrl(service) {
        return service.port ? `http://127.0.0.1:${service.port}/health` : undefined;
      },
    });

    // 2) 注册自定义 MCP 工具（启用时动态暴露给 Cursor / Claude Code）
    ctx.registerMcpTool({
      name: "python_plugin_ping",
      description: "示例插件自定义 MCP 工具：返回当前插件配置与运行状态。",
      inputSchema: {
        type: "object",
        properties: {
          echo: { type: "string", description: "可选回显文本" },
        },
      },
      async handler(args) {
        return {
          ok: true,
          plugin: "custom-python-helper",
          defaultPort: cfg.defaultPort ?? 8000,
          echo: args.echo ?? "pong",
        };
      },
    });

    // 3) 注册服务生命周期钩子
    ctx.registerHook("serviceReady", (payload) => {
      if (cfg.notifyOnReady !== false) {
        ctx.logger.info(`Service ready: ${payload.serviceName}`, payload);
      }
    });
  },

  teardown(ctx) {
    ctx.logger.info("Python helper plugin tearing down.");
  },
};
```

---

## 4. 错误隔离与持久化

- **错误隔离**：如果某个外部插件存在语法错误、导出结构不合法或在 `setup()` 中抛出异常，Daemon **不会崩溃**；该插件会在 `GET /api/plugins` 与桌面端插件管理弹窗中以 **「加载失败」** 状态展示具体报错信息。
- **状态与配置持久化**：所有插件的启用/禁用状态及配置表单保存在 `<stateDir>/plugins.json` 中，重启 Daemon 后自动恢复。
- **Daemon REST API**：
  - `GET /api/plugins`：获取外部插件目录路径及所有插件摘要列表。
  - `POST /api/plugins/:id/toggle`：`{ "enabled": true | false }` 实时启用或禁用插件。
  - `POST /api/plugins/:id/config`：`{ "config": { ... } }` 保存插件配置并热重载已启用插件。
  - `POST /api/plugins/reload`：重新扫描 `<stateDir>/plugins/` 目录。
