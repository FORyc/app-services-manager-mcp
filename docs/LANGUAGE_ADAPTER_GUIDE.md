# 语言适配器（LanguageAdapter）标准化接入指南

`app-services-manager-mcp` 通过统一的 `LanguageAdapter` 接口与 `LanguageAdapterRegistry` 注册表，将**项目发现、运行环境探测、依赖配置注入、生命周期启停与就绪判断、健康检查、日志异常聚合**六大能力抽象解耦。新增一门语言或框架（如 Python / Go / Rust / .NET）时，只需实现一个适配器并注册，即可自动接入桌面控制台、Daemon HTTP API 与全部 MCP 工具。

---

## 架构总览

```text
                        ┌──────────────────────────────────────────────┐
                        │         LanguageAdapterRegistry              │
                        │  register() / discoverAll() / findForService │
                        │  listMetadata() -> GET /api/languages        │
                        └──────┬───────────────┬────────────────┬──────┘
                               │               │                │
                    ┌──────────▼──┐   ┌────────▼─────┐   ┌──────▼──────────┐
                    │ JavaAdapter │   │FrontendAdapter│   │ CustomAdapter   │
                    │ (priority10)│   │ (priority 20) │   │ (Python/Go/...) │
                    └──────┬──────┘   └────────┬─────┘   └──────┬──────────┘
                           │                   │                │
        ┌──────────────────┴───────────────────┴────────────────┴──────────────────┐
        │ 1. Discovery (scanner.ts)        -> discover(ctx)                        │
        │ 2. Environment (envManager.ts)   -> checkEnvironment / resolveRuntimeEnv │
        │ 3. Dependency Config             -> applyDependencyConfig / buildUpstream│
        │ 4. Lifecycle (serviceManager.ts) -> buildLaunchSpec / detectReadiness    │
        │ 5. Health Check                  -> getDefaultHealthCheck                │
        │ 6. Logs & Errors (errorParser)   -> extractLogErrors                     │
        └──────────────────────────────────────────────────────────────────────────┘
```

---

## 五步标准化接入清单

### 第 1 步：使用脚手架生成适配器与测试骨架

```bash
npm run scaffold:language -- python --name "Python"
```

该命令会基于 `templates/language-adapter/` 生成：
- `src/languages/adapters/pythonAdapter.ts`
- `tests/pythonAdapter.test.ts`

（如需输出到临时目录预览，可追加 `--out-dir /tmp/preview`。）

### 第 2 步：实现 `LanguageAdapter` 六大核心能力

| 领域 | 接口方法 / 字段 | 职责说明 |
| --- | --- | --- |
| 1. 元数据与能力声明 | `id`, `displayName`, `kind`, `priority`, `supportedBuildTools`, `capabilities`, `dependencyConfigFields` | 描述适配器标识、排序优先级（越小越先执行）、支持的能力及 UI 可配置的依赖文件字段 |
| 2. 项目发现 | `discover(ctx)` | 扫描 `ctx.projectRoot`（含子目录/Monorepo），返回 `DiscoveredService[]` |
| 3. 运行环境与预检 | `checkEnvironment?` / `resolveRuntimeEnv?` | 探测本机运行时（如 `python3`/`uv`/`go`），校验版本与配置文件并拼装 `PATH`/环境变量 |
| 4. 依赖配置与上游构建 | `applyDependencyConfig?` / `buildUpstreamCommand?` | 注入专属配置文件（如 `pip.conf` / `GOPROXY`）与可选启动前构建命令 |
| 5. 启停、就绪与健康检查 | `matchesService`, `buildLaunchSpec?`, `detectReadiness`, `getDefaultHealthCheck` | 归属判断、构造启动 `LaunchSpec`、识别日志就绪行并提取动态端口、声明默认 HTTP/TCP 健康检查 |
| 6. 日志与异常聚合 | `extractLogErrors(entries)` | 解析语言专属异常堆栈（如 Python `Traceback`、Go `panic:`）为 `LogErrorGroup[]` |

### 第 3 步：注册到默认注册表

在 `src/languages/registry.ts` 的 `createDefaultLanguageRegistry()` 中注册新适配器：

```ts
import { PythonLanguageAdapter } from "./adapters/pythonAdapter.js";

export function createDefaultLanguageRegistry(): LanguageAdapterRegistry {
  return new LanguageAdapterRegistry()
    .register(new JavaLanguageAdapter())
    .register(new FrontendLanguageAdapter())
    .register(new PythonLanguageAdapter());
}
```

### 第 4 步：编写跨平台单元测试

确保生成的 `tests/<id>Adapter.test.ts` 覆盖：
- `discover()` 在临时目录中能正确识别服务与端口；
- `buildLaunchSpec()` 构造的命令与参数在 Windows / macOS / Linux 下均合法；
- `detectReadiness()` 能匹配典型就绪日志并提取动态端口；
- `extractLogErrors()` 能聚合多行堆栈；
- 注意：测试夹具中若在 YAML 双引号内插值路径，务必使用 `JSON.stringify(path)` 以兼容 Windows 反斜杠。

### 第 5 步：验证与联调

```bash
npm run typecheck && npm run build && npm test
curl http://127.0.0.1:47891/api/languages
```

确认 `GET /api/languages` 返回新适配器的元数据、能力标志与 `dependencyConfigFields`，且全部测试通过。

---

## 具体语言映射示例

### 示例 A：Python（FastAPI / Flask / Django）
- **发现**：扫描 `pyproject.toml` / `requirements.txt` / `manage.py`，识别 `uvicorn` / `fastapi` / `flask` / `django` 入口与 `.venv`。
- **启动**：`buildLaunchSpec` 返回 `{ command: venvPython, args: ["-m", "uvicorn", "app.main:app", "--port", String(port)], cwd, env }`。
- **就绪**：匹配 `/Uvicorn running on https?:\/\/[^:]+:(\d+)/i` 并提取端口。
- **异常解析**：将 `Traceback (most recent call last):` 至最后一行 `<ErrorType>: <message>` 聚合为 `LogErrorGroup`。

### 示例 B：Go（`go.mod` / `cmd/*`）
- **发现**：扫描 `go.mod` 与 `cmd/*/main.go`（或根目录 `main.go`）。
- **启动**：`buildLaunchSpec` 返回 `{ command: "go", args: ["run", "./cmd/api"], cwd, env }`。
- **就绪**：匹配 `/listening on .*:(\d+)/i` 或 TCP 端口探测。
- **异常解析**：聚合 `panic: ...` 与 `goroutine ...` 堆栈帧。
