# spring-boot-mcp

面向 AI Coding Agent（Cursor、Claude Code 等）的 **本地多微服务 Spring Boot 服务管理与调试 MCP Server**。

采用 **「常驻 Daemon + 极简 MCP 层」** 两层架构，专为本地多微服务开发联调设计，支持 **Windows / macOS / Linux** 跨平台运行。

---

## 核心特性

1. **两层架构，跨会话保活**
   - **常驻 Daemon**（默认监听 `127.0.0.1:47891`，状态写入 `~/.spring-mcp/daemon.json`）：统一托管子进程生命周期、环形日志缓冲与服务注册表。即使 AI 对话断开、重启或切换新会话，已启动的微服务依然在线并可直接复用。
   - **极简 Stdio MCP Server**：启动时自动检测并拉起后台 Daemon，仅暴露 **6 个高信噪比工具**，减少工具 schema 的 token 消耗。
2. **自动服务识别（静态扫描 + 运行态对齐）**
   - 自动解析 Maven（`pom.xml` 多模块 `<modules>`）与 Gradle（`settings.gradle[.kts]`）。
   - 通过 `@SpringBootApplication` 扫描识别可启动服务模块，自动过滤公共依赖库模块。
   - 解析 `application.yml/.yaml/.properties` 与 `application-<profile>.*`，提取服务名、端口（支持 `${PORT:8080}` 占位符）、Actuator 路径、可用 profiles 与主类。
   - 结合端口探测与 `jps -l` 对齐运行态：区分 `stopped` / `starting` / `running` / `failed` / `external_running`（例如 IDEA 或手动终端已启动的服务），**避免端口冲突，且绝不误杀外部进程**。
3. **专为 Agent 优化的启停与日志**
   - 启动时自动检测 `mvnw` / `mvnw.cmd` / `gradlew` / `gradlew.bat`，支持指定 `profile`、一键开启 JDWP 调试端口（`debug: true`）、以及 Maven 多模块增量编译上游依赖（`buildUpstream: true`）。
   - 等待 Spring Boot 启动就绪日志（`Started ... in ... seconds`）或 Actuator `/health` 就绪后再返回；若启动失败，立即返回核心报错堆栈摘要。
   - 每个服务内置 2000 行环形日志缓冲，支持按行数、日志级别（`ERROR`/`WARN`/`INFO`）、关键词/正则、以及仅启动阶段（`startupOnly`）过滤。
   - 跨平台精准进程树停止：POSIX 使用独立进程组（`process.kill(-pid)`），Windows 使用 `taskkill /PID <pid> /T /F`，绝不按端口盲杀。

---

## 暴露的 6 个 MCP 工具

| 工具名 | 作用 |
| --- | --- |
| `list_services` | 列出指定项目（或所有已注册项目）下的 Spring Boot 服务、端口、profiles、状态、PID、调试端口与运行时长 |
| `start_service` | 启动指定服务（可选 `profile`、`debug`/ `debugPort`、`buildUpstream`、`jvmArgs`、`timeoutMs`），默认等待就绪 |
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

### 2. 在 Cursor 中配置 MCP

在 Cursor 的 `.cursor/mcp.json`（或全局 MCP 配置）中添加：

**Windows 示例：**

```json
{
  "mcpServers": {
    "spring-boot": {
      "command": "node",
      "args": [
        "D:\\project\\spring-boot-mcp\\dist\\cli.js",
        "serve",
        "--project",
        "D:\\project\\your-spring-microservices-repo"
      ]
    }
  }
}
```

**macOS / Linux 示例：**

```json
{
  "mcpServers": {
    "spring-boot": {
      "command": "node",
      "args": [
        "/path/to/spring-boot-mcp/dist/cli.js",
        "serve",
        "--project",
        "/path/to/your-spring-microservices-repo"
      ]
    }
  }
}
```

> 也可以通过环境变量 `SPRING_MCP_PROJECTS` 指定多个项目路径（逗号或分号分隔），`--project` 参数也支持多次传入。

### 3. 在 Claude Code 中配置 MCP

```bash
claude mcp add spring-boot -- node /path/to/spring-boot-mcp/dist/cli.js serve --project /path/to/your-spring-repo
```

---

## 可选项目配置：`.spring-mcp.yaml`

大多数标准 Spring Boot 项目无需配置即可自动扫描识别。如果需要补充默认 profile、JVM 参数、依赖顺序、自定义健康检查或自定义启动命令，可在项目根目录放置 `.spring-mcp.yaml`：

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
node dist/cli.js serve --project /path/to/repo

# 手动前台启动 Daemon
node dist/cli.js daemon --port 47891

# 命令行直接查看已发现服务与运行态
node dist/cli.js list --project /path/to/repo

# 关闭后台 Daemon（会同时安全停止所有受管子进程）
node dist/cli.js stop-daemon
```

环境变量：
- `SPRING_MCP_PROJECTS`：默认项目根目录列表（逗号或分号分隔）
- `SPRING_MCP_DAEMON_PORT`：Daemon 监听端口（默认 `47891`）
- `SPRING_MCP_STATE_DIR`：`daemon.json` 状态目录（默认 `~/.spring-mcp`）

---

## 推送到 GitHub

在 GitHub 新建空仓库（例如 `spring-boot-mcp`）后执行：

```bash
git remote add origin https://github.com/<你的用户名>/spring-boot-mcp.git
git push -u origin main
```
