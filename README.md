# spring-boot-mcp

面向 AI Coding Agent（Cursor、Claude Code 等）的 **本地多微服务 Spring Boot 服务管理与调试 MCP Server + 低内存可视化桌面控制台**。

采用 **「常驻 Daemon + 极简 MCP 层 + 零框架桌面端」** 架构，专为本地多微服务开发联调设计，支持 **Windows / macOS / Linux** 跨平台运行。

---

## 核心特性

1. **优先适配 IntelliJ IDEA 服务配置（`.idea`）**
   - 导入项目时，自动优先解析 `.idea/runConfigurations/*.xml`（共享运行配置，最高优先级）与 `.idea/workspace.xml`（`RunManager`）。
   - 自动提取并真实应用 IDEA 配置中的 **Active Profiles**、**VM Parameters**（含 `-Dserver.port=...` 等）、**Program Parameters**（含 `--server.port=...` 等）、**Environment Variables** 与 **Working Directory**（支持 `$PROJECT_DIR$` / `$MODULE_DIR$` 宏展开）。
   - 同一模块下存在多个 IDEA 运行配置（如 `dev` 与 `local`）时全部保留，桌面端清晰展示 `IDEA` 徽章及生效的启动参数。
2. **低内存可视化桌面端（零 Electron 负担）**
   - **内置零框架 Web 桌面端**（纯原生 HTML/CSS/JS，总静态资源仅 **44 KB**，直接由常驻 Daemon 提供服务，Daemon 常驻内存约 **40~75 MB RSS**，零额外框架运行时开销）。
   - **一键独立窗口启动**：执行 `spring-mcp ui` 自动拉起后台 Daemon 并以系统 Edge/Chrome 独立无地址栏应用窗口打开。
   - **可选 Tauri v2 原生桌面壳**（位于 `desktop/`）：基于系统原生 WebView（Windows WebView2 / macOS WKWebView / Linux WebKitGTK），无需打包 Chromium。
   - **可视化项目导入**：支持调用系统原生文件夹选择框（Windows/macOS/Linux）、内置目录浏览器（自动高亮 `IDEA` / `Maven` / `Gradle` 项目目录）以及路径直接输入。
   - **桌面端 <-> MCP 实时同步**：在桌面端导入的项目会持久化到 `~/.spring-mcp/projects.json`，Cursor / Claude Code 中的 MCP Server 无需反复修改 `mcp.json` 即可自动发现和管理这些项目下的服务；服务状态通过 SSE (`/api/events`) 实时推送。
3. **两层架构，跨会话保活**
   - **常驻 Daemon**（默认监听 `127.0.0.1:47891`，状态写入 `~/.spring-mcp/daemon.json`）：统一托管子进程生命周期、2000 行环形日志缓冲与服务注册表。AI 对话断开或切换新会话后，已启动的微服务依然在线。
   - **极简 Stdio MCP Server**：仅暴露 **6 个高信噪比工具**，减少工具 schema 的 token 消耗。
4. **安全启停与运行态对齐**
   - 结合端口探测与 `jps -l` 区分 `stopped` / `starting` / `running` / `failed` / `external_running`（如 IDEA 或手动终端已运行的服务），**避免端口冲突且绝不误杀外部进程**。
   - 跨平台精准进程树停止：POSIX 使用独立进程组（`process.kill(-pid)`），Windows 使用 `taskkill /PID <pid> /T /F`。

---


## 多项目隔离与按项目展示

可以同时导入多个项目，不同项目里的同名服务（例如 `mall-cloud/user-service` 与 `crm-platform/user-service`）会被完全区分开：

- **唯一项目名 `projectName`**：优先使用导入时填写的「项目别名」；未填时使用文件夹名。若两个项目文件夹同名且都没有别名，会按导入顺序自动区分成 `demo-app`、`demo-app-2`。别名会持久化到 `~/.spring-mcp/projects.json`，也可以通过 `PATCH /api/projects`（`{ "path": "...", "alias": "..." }`）修改；与其他项目冲突的别名会被拒绝。
- **复合服务 ID `serviceId`**：每个服务都会带上 `projectName`、`projectRoot` 和 `serviceId = <projectName>/<serviceName>`。进程、日志缓冲、健康检查和 SSE 事件都按 `<项目绝对路径>::<服务名>` 作为内部键，不会互相串。
- **MCP 调用定位规则**：
  1. 传了 `project`（项目名、别名或项目路径；`projectRoot` 仍然兼容）时，只在该项目内查找；
  2. 否则如果 `serviceName` 是 `<projectName>/<serviceName>` 形式的完整 serviceId，就精确定位到该项目；
  3. 否则在所有已注册项目中查找：只匹配到 1 个就使用它；匹配到多个时返回明确的歧义错误并列出所有 serviceId，**不会猜测**。
- **桌面端**：在「全部项目」视图中，服务按项目分组展示，每个项目分组都可以折叠，并显示「运行中 / 总数」、重新扫描和移除项目；日志抽屉标题显示 `项目名 / 服务名`。导入弹窗新增「项目别名（可选）」。

```text
start_service  { "serviceName": "mall-cloud/user-service" }
get_logs       { "project": "crm-platform", "serviceName": "user-service" }
```

---

## 暴露的 6 个 MCP 工具

| 工具名 | 作用 |
| --- | --- |
| `list_services` | 列出已导入/指定项目下的 Spring Boot 服务、IDEA 配置来源、端口、profiles、状态、PID、调试端口与运行时长 |
| `start_service` | 启动指定服务（自动应用 IDEA 的 Profile/VM/程序参数/环境变量，支持 `debug`、`buildUpstream`、`timeoutMs`），默认等待就绪 |
| `stop_service` | 按进程树安全停止受管服务（拒绝停止外部进程） |
| `restart_service` | 安全重启受管服务 |
| `get_logs` | 从环形缓冲按条件检索紧凑日志（`lines`、`level`、`keyword`、`startupOnly`） |
| `check_health` | 检查进程存活、TCP 端口监听与 Actuator `/health` 状态 |

---

## 快速开始

### 1. 安装与构建

需要 Node.js >= 20：

```bash
npm install
npm run build
npm test
```

### 2. 启动可视化桌面端（推荐）

```bash
# 自动启动常驻 Daemon 并以独立桌面窗口打开控制台
node dist/cli.js ui
```

也可直接在浏览器访问 `http://127.0.0.1:47891/`。

### 3. 在 Cursor 中配置 MCP

在桌面端导入项目后，Cursor 的 `.cursor/mcp.json` 甚至无需硬编码 `--project`（会自动读取桌面端已导入的所有项目）：

```json
{
  "mcpServers": {
    "spring-boot": {
      "command": "node",
      "args": [
        "D:\\project\\spring-boot-mcp\\dist\\cli.js",
        "serve"
      ]
    }
  }
}
```

> 如需在 CLI 中额外指定默认项目，仍可附加 `--project D:\\project\\your-spring-repo` 或设置环境变量 `SPRING_MCP_PROJECTS`。

### 4. 在 Claude Code 中配置 MCP

```bash
claude mcp add spring-boot -- node /path/to/spring-boot-mcp/dist/cli.js serve
```

---

## Tauri v2 原生桌面应用打包（可选）

`desktop/` 目录提供了最小化 Tauri v2 原生壳（Windows 使用系统自带 WebView2，内存占用低、无需内置 Chromium）。在 Windows 上安装 Rust 工具链后即可构建原生 `.exe` / 安装包：

```bash
# 先在根目录构建 Node Daemon
npm run build

# 进入 desktop 构建 Tauri 原生桌面端
cd desktop
npm install
npm run tauri build
```

---

## 可选项目配置：`.spring-mcp.yaml`

优先级顺序：**`.spring-mcp.yaml` 显式覆盖 > IntelliJ IDEA 运行配置（`.idea`） > `application.yml/.properties` 自动扫描**。

如需补充依赖顺序、自定义启动命令或覆盖参数，可在项目根目录放置 `.spring-mcp.yaml`：

```yaml
services:
  order-service:
    modulePath: services/order-service
    defaultProfile: dev
    port: 8081
    jvmArgs:
      - "-Xmx512m"
    env:
      NACOS_ADDR: "127.0.0.1:8848"
    dependsOn:
      - auth-service
    readiness:
      logPattern: "Started .* in [0-9.]+ seconds"
      healthUrl: "http://127.0.0.1:8081/actuator/health"
      timeoutMs: 90000

groups:
  core:
    - auth-service
    - order-service
```

---

## CLI 用法

```bash
# 启动 Stdio MCP Server（默认命令，会自动拉起后台 Daemon）
node dist/cli.js serve [--project /path/to/repo]

# 打开低内存可视化桌面端窗口
node dist/cli.js ui [--port 47891]

# 手动前台启动 Daemon
node dist/cli.js daemon --port 47891

# 命令行直接查看已发现服务与运行态
node dist/cli.js list [--project /path/to/repo]

# 关闭后台 Daemon（会同时安全停止所有受管子进程）
node dist/cli.js stop-daemon
```

环境变量：
- `SPRING_MCP_PROJECTS`：默认项目根目录列表（逗号或分号分隔）
- `SPRING_MCP_DAEMON_PORT`：Daemon 监听端口（默认 `47891`）
- `SPRING_MCP_STATE_DIR`：`daemon.json` 与 `projects.json` 状态目录（默认 `~/.spring-mcp`）

---

## 推送到 GitHub

在 GitHub 新建空仓库（例如 `spring-boot-mcp`）后执行：

```bash
git remote add origin https://github.com/<你的用户名>/spring-boot-mcp.git
git push -u origin main
```
