<p align="center">
  <img src="./assets/logo.png" alt="App Services Manager MCP" width="112" height="112" />
</p>

# App Services Manager MCP

用桌面控制台或 AI 客户端管理本机开发服务。导入项目后，可以按服务安装依赖、构建、启停和查日志。桌面端和 MCP 客户端共用本机 Daemon，因此在桌面导入的项目也能在 Agent 中找到。

当前工作树版本为 **0.12.0**。公开安装包的版本和平台以 [GitHub Releases](https://github.com/FORyc/app-services-manager-mcp/releases) 为准。历史变更见 [CHANGELOG](./CHANGELOG.md)，后续计划见 [TODO](./TODO.md)。

[安装与快速上手](#安装与快速上手) · [接入 MCP](#接入-mcp-客户端) · [工具与接口参考](#工具与接口参考) · [本地构建](#开发与本地构建)

## 安装与快速上手

| 使用方式 | 从哪里开始 |
| --- | --- |
| 桌面控制台 | 从 [Releases](https://github.com/FORyc/app-services-manager-mcp/releases) 选择匹配的附件：Windows x64 使用 NSIS（.exe）或 MSI，Linux x64 按发行版选择 deb、rpm 或 AppImage。启动应用即可导入项目，无需另装 MCP npm 包。 |
| 只有终端或 AI 客户端 | 准备 Node.js 20 或更高版本和 npm，使用独立 MCP 候选包或从源码构建。无需 Desktop 或图形环境。 |

**桌面端第一次启动**

1. 打开应用，进入 **运行环境**，检查项目需要的工具链。Windows x64 的 0.12.0 NSIS 候选包内置 Daemon 专用 Node.js 22.24.0；前端项目的安装、构建和启动仍使用项目选择的 Node。macOS、Linux 桌面端需有可用的 Node.js 20 或更高版本。若 Releases 中没有匹配的 macOS 制品，可按文末步骤在本机构建。
2. 点击 **导入项目**，选择仓库根目录。项目列表会列出发现的服务、端口及就绪状态。多个工作树可分别导入并设置别名。
3. 选择一个服务，按提示安装缺少的依赖，再点击 **启动**。在服务日志抽屉查看启动输出；进程已运行但尚未就绪时，可继续检查端口和健康探测结果。

Windows 桌面使用 WebView2。覆盖安装时，若安装器报告目标目录仍被占用，先检查后台任务，再退出使用该目录的 ASM 进程和 MCP 连接。应用内的 **版本与更新** 检查 GitHub Releases；有更新时，前往 Releases 下载并自行安装。

**从终端开始**

已有独立 MCP 的本地 `.tgz` 时，在包所在目录运行以下命令。文件名按实际候选包替换。

```sh
npm install --global ./app-services-manager-mcp-0.12.0.tgz
asm-mcp --help
asm-mcp list --project "/path/to/project"
```

从源码运行时，在仓库根目录执行以下命令，把项目路径换成自己的绝对路径。`list` 会连接或启动 Daemon，并列出该项目的服务。

```sh
npm ci
npm run build:mcp
node dist/cli.js list --project "/path/to/project"
```

需要控制台时运行 `asm-mcp ui`，源码方式用 `node dist/cli.js ui`。Daemon 默认地址为 `http://127.0.0.1:47891/`，仅监听本机回环。Linux 无图形会话时，`ui` 打印访问地址。

## 接入 MCP 客户端

打开控制台的 **MCP 接入**，选择客户端，核对配置路径后写入。接入中心在修改现有配置前创建备份，合并 `app-services-manager` 条目。重新加载客户端配置后，让 Agent「列出已导入项目的服务」，检查返回的项目名和服务名。

接入中心支持 Cursor、Claude Code、Claude Desktop、Codex CLI、VS Code、Windsurf 和 Cline。Pi 或其他客户端可以复制命令和参数，也可以指定 JSON 或 TOML 配置文件。**运行自检** 会实际启动 stdio 子进程，完成握手并调用 `tools/list`。如果自检通过但客户端没有列出工具，先核对接入中心显示的配置文件路径，再重新加载该客户端。

<details>
<summary>手动配置 Cursor 或 Claude Code</summary>

把下面的条目合并到 Cursor 的 `~/.cursor/mcp.json` 或 Claude Code 的 `~/.claude.json`。示例假设 Windows 上的源码构建位于 `D:/tools/asm`。把 `command` 和 `args` 中的路径换成本机兼容 Node 可执行文件与 `dist/mcp-stdio.js` 的绝对路径；接入中心可复制这两个值。使用独立 npm 包时，入口文件位于该包的安装目录。

```json
{
	"mcpServers": {
		"app-services-manager": {
			"command": "C:/Program Files/nodejs/node.exe",
			"args": ["D:/tools/asm/dist/mcp-stdio.js"]
		}
	}
}
```

`dist/mcp-stdio.js` 是 stdio 入口。已全局安装 CLI 时，Claude Code 也可以使用以下命令。

```sh
claude mcp add app-services-manager -- asm-mcp serve
```

</details>

## 项目与服务

| 项目类型 | 发现与运行 |
| --- | --- |
| Java / Spring Boot | 识别 Maven、Gradle 模块、Spring Boot 主类与应用配置。读取 IDEA 的 `.run/*.xml`、`.idea/runConfigurations/*.xml` 和工作区运行配置，复用 Profile、JVM 参数、程序参数、环境变量和工作目录。 |
| 前端 | 从 `package.json` 的脚本和框架依赖发现应用，支持 npm、pnpm、Yarn、Bun，以及 workspaces 和 `pnpm-workspace.yaml`。项目可通过 `.nvmrc`、`.node-version` 或运行环境设置选择 Node。 |
| Python | 从 `pyproject.toml`、`requirements.txt` 或 `manage.py` 发现 FastAPI、Flask、Django 服务，可使用 uv、虚拟环境或 Poetry。 |
| Go | 识别 `go.mod`、根目录的 `main.go` 和 `cmd/*` 服务入口，使用 Go 工具链运行。 |

**指定工作树和构建目标。** 同名服务用 `serviceId` 区分，例如 `mall-cloud/order-service`。也可以传 `project` 和 `serviceName`。用 `list_services` 查看实际标识，多工作树构建时使用对应的 `projectRoot` 或 `targetId`；绑定目录与显式目标须一致。项目和服务均可单独重新编译。构建结果与运行状态分开显示，已有进程可能仍在运行，即使最近一次构建失败。

**按依赖启停。** 在启动组中组合经常一起运行的服务，用 `dependsOn` 指定依赖。ASM 等上游就绪后再启动下游，停止时按逆序执行。队列显示运行中的任务、等待原因和可取消的操作。遇到 `external_running` 或端口冲突时，先核对占用者。普通停止操作只针对受管服务。释放端口会终止指定进程，需核对 PID 并确认。

**定位失败。** 服务日志抽屉支持按启动阶段、级别和关键词筛选，可查看异常堆栈、根因和出现次数。项目编译输出归入该项目的 `@project` 日志；从操作回执的 `opId` 可查本次输出。系统日志记录 Daemon 和桌面端自身的问题，Agent 调用记录可查工具、目标、耗时及结果。MCP 客户端也可分别读取这两类记录。检查本机中间件可用 `check_middleware_status`，启动结果中的 `middlewareWarnings` 表示探测告警。

<details>
<summary>Java 启动、编译与调试</summary>

- Maven 模块及父 POM 均未声明 Spring Boot 插件、但能确定主类时，ASM 使用 `java -cp` 直接启动。启动前检查 `target/classes` 和主类字节码；缺失时尝试编译。解析运行时 classpath 失败时，启动摘要会显示可用的 Maven 错误行并脱敏。
- Maven 聚合构建可连同所需的上游模块执行。项目或服务的重新编译遇到同项目有 Java 服务运行时，Maven 走静态检查；查看回执中的模式，按提示手动重启。
- `compile_service` 支持 Java 增量编译。适用时复用缓存 classpath 调用 `javac`；缓存失效或快速编译失败时回退到构建工具。
- `debug_java_service` 按需附着 Arthas。启用 JDWP 时使用本机回环调试端口。`hot_reload_service` 可通过 JDWP 或 Arthas 替换类；遇到增删方法或字段等结构变更时，按 `requiresRestart` 提示重启。

</details>

## 常用配置

把团队共享的设置放在项目根目录的 `.app-services-mcp.yaml`。兼容旧文件名 `.spring-mcp.yaml` 和 `.spring-mcp.yml`。下面假设扫描发现了 `auth-service` 与 `order-service` 两个服务，`core` 组先启动前者。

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

同一启动参数以界面的服务覆盖为先，其次是项目 YAML、IDEA 运行配置和扫描默认值。运行中的服务保存参数后，重启才生效。YAML 声明的启动组在界面中只读；界面创建的组保存在本机。

<details>
<summary>本机设置、运行时和环境变量</summary>

状态目录默认为 `~/.app-services-manager-mcp`。若该目录不存在但旧目录 `~/.spring-mcp` 已存在，继续使用旧目录。

| 设置位置 | 用途 |
| --- | --- |
| 运行环境 / `env-config.json` | 按项目或服务指定 JDK、Maven、Gradle、Node、包管理器及版本。支持 Maven `mavenSettingsPath`、`mavenLocalRepo`，Gradle `gradleInitScript`、`gradleUserHome` 和前端 `npmrcPath`。可选择镜像并安装托管的 JDK、Maven 或 Node。 |
| 服务详情 / `service-overrides.json` | 覆盖本机端口、Profile、脚本、JVM 参数或环境变量。 |
| `projects.json`、`groups.json` | 保存已导入项目、别名及界面创建的启动组。 |
| 设置 / `settings.json` | `queueConcurrency`、`queueMaxSize` 控制并发和等待容量。`stopDaemonOnUiClose` 默认关闭；启用后退出原生桌面端会停止 Daemon 和受管服务。关闭普通浏览器标签不会触发该设置。 |
| 外观与皮肤 / `theme.json` | 选择或导入主题，调整字号和布局密度。 |
| `logs/`、`system-logs/` | 前者按项目和服务保存轮转日志；后者分别保存 `system.jsonl` 与 `agent-calls.jsonl`。 |

例如，要让一个项目使用独立的 Maven 设置和前端配置，可向 `POST /api/env/config` 提交以下 JSON。

```json
{
	"project": {
		"projectRoot": "D:/work/mall-cloud",
		"override": {
			"mavenSettingsPath": "config/settings.xml",
			"mavenLocalRepo": ".cache/maven",
			"npmrcPath": "config/dev.npmrc"
		}
	}
}
```

| 环境变量 | 用途 |
| --- | --- |
| `APP_SERVICES_MCP_PROJECTS` | 默认项目根目录，可用逗号或分号分隔。 |
| `APP_SERVICES_MCP_DAEMON_PORT` | 本机 Daemon 端口，默认 `47891`。 |
| `APP_SERVICES_MCP_STATE_DIR` | 指定状态、设置和日志目录。 |
| `APP_SERVICES_MCP_NODE` | 指定后台 Node 的绝对路径。配置无效时可清除该变量及旧名 `SPRING_MCP_NODE`，重新打开以恢复自动选择。 |
| `APP_SERVICES_MCP_UPDATE_REPO` | 指定检查更新的 GitHub 仓库，格式为 `owner/repo`。 |
| `APP_SERVICES_MCP_CLIENT` | 指定 Agent 调用记录中的客户端名称。 |

环境变量兼容相同后缀的 `SPRING_MCP_*` 旧名。

</details>

## 工具与接口参考

<details>
<summary>MCP 工具，按任务查找</summary>

客户端可通过 `tools/list` 查询当前实例提供的工具，启用的插件也可以注册工具。例如，调用 `get_logs` 时传入 `{"project":"mall-cloud","serviceName":"order-service","errorsOnly":true}`，即可查看指定项目中该服务的异常摘要。

| 任务 | 工具 |
| --- | --- |
| 查服务、环境和就绪状态 | `list_services`、`check_environment`、`check_health`、`check_middleware_status` |
| 启停服务 | `start_service`、`stop_service`、`restart_service` |
| 依赖安装与项目构建 | `install_dependencies`、`build_project`、`build_service` |
| 读取服务或操作日志 | `get_logs`、`get_service_logs`；可按 `errorsOnly` 查看异常摘要 |
| 读取系统日志和调用记录 | `get_system_logs`、`get_agent_calls` |
| Java 诊断与类替换 | `debug_java_service`、`compile_service`、`hot_reload_service` |
| 队列与取消 | `list_task_queue`、`cancel_queued_task`；取消单个任务时传 `taskId`，省略会取消全部等待项 |
| 启动组 | `list_launch_groups`、`start_launch_group`、`stop_launch_group` |

</details>

<details>
<summary>CLI 命令</summary>

全局安装提供 `asm-mcp`、`app-services-manager-mcp` 和兼容名称 `spring-mcp`。在源码目录可以用 `node dist/cli.js` 替换 `asm-mcp`。

| 命令 | 用途 |
| --- | --- |
| `asm-mcp serve` | 运行 stdio MCP 服务，也是默认命令；按需连接或启动 Daemon。 |
| `asm-mcp ui` | 打开控制台。 |
| `asm-mcp list --project "/path/to/project"` | 列出指定项目的服务和运行状态。 |
| `asm-mcp scan --project "/path/to/project"` | 执行一次项目扫描。 |
| `asm-mcp daemon --port 47891` | 在前台运行 Daemon。 |
| `asm-mcp stop-daemon` | 关闭 Daemon，并停止它管理的服务。 |

</details>

<details>
<summary>Daemon HTTP API</summary>

默认基址为 `http://127.0.0.1:47891`。查询服务时可用 `projectRoot` 和 `serviceName`；URL 路径中的 `:id` 需替换为经过 URL 编码的标识。

| 任务 | 接口 |
| --- | --- |
| 存活与概览 | `GET /api/health` 或 `GET /ping`；`GET /api/snapshot` |
| 导入、移除、改别名、重新扫描 | `GET /api/projects`、`POST /api/projects`、`DELETE /api/projects`、`PATCH /api/projects`、`POST /api/projects/rescan` |
| 浏览路径 | `GET /api/fs/browse` 支持 `path`、`mode`、`ext`；`POST /api/fs/pick-folder` 打开系统选择器 |
| 服务与构建 | `GET /api/services`；`POST /services/start`、`/services/stop`、`/services/restart`；`POST /api/projects/build`、`/api/services/build`、`/api/projects/install`、`/api/services/install` |
| 服务日志 | `GET /services/logs` 支持 `lines`、`level`、`keyword`、`startupOnly`、`errorsOnly`；`GET /api/logs/errors` 查询异常分组，`GET /api/logs/stream` 订阅 SSE，`GET /api/logs/download` 导出，`POST /api/logs/clear` 清空 |
| 操作记录 | `GET /api/operations/:id`、`GET /api/operations/:id/logs` 按 `opId` 查询；对支持重试的失败构建使用 `POST /api/operations/:id/retry` |
| 系统日志与 Agent | `GET /api/system-logs`、`GET /api/system-logs/agent-calls`、`GET /api/agent-activity`；`GET /api/system-logs/stream` 订阅，`GET /api/system-logs/download` 导出，`POST /api/system-logs/clear` 清空，`POST /api/system-logs/report` 和 `POST /api/system-logs/agent-call` 写入 |
| 连接 MCP | `GET /api/mcp/clients` 探测配置；`POST /api/mcp/clients/install` 写入所选客户端，`POST /api/mcp/clients/custom` 写入自定义文件，`POST /api/mcp/selftest` 运行握手自检 |
| 运行环境 | `GET /api/languages`、`GET /api/env`、`GET /api/middleware`；`POST /api/env/config` 或 `/api/env/override` 保存配置；`POST /api/env/install` 安装工具链，`GET /api/env/install-jobs` 查进度 |
| 服务参数与设置 | `GET /api/overrides`、`PUT /api/overrides`、`DELETE /api/overrides`；`GET /api/settings`、`POST /api/settings` |
| 任务队列 | `GET /api/queue`；`POST /api/queue/pause` 接受 `{"paused":true}`；`POST /api/queue/:id/cancel`、`/api/queue/cancel-all` 取消任务，`POST /api/queue/clear` 清空最近记录 |
| 启动组 | `GET /api/launch-groups`、`POST /api/launch-groups`；`PUT /api/launch-groups/:id`、`DELETE /api/launch-groups/:id`；`POST /api/launch-groups/:id/start`、`/api/launch-groups/:id/stop` |
| 端口冲突 | `GET /api/ports/diagnose`；`POST /api/ports/release` 需要目标端口或服务标识、占用进程的 `pid` 和 `confirm: true` |
| Java 调试 | `GET /api/services/:id/debug/status`；`POST /api/services/:id/debug/attach`、`detach`、`exec`；`POST /api/services/:id/compile`、`/api/services/:id/hot-reload` |
| 主题和插件 | `GET /api/theme`、`POST /api/theme`、`POST /api/theme/import`、`POST /api/theme/reset`；`GET /api/plugins`、`POST /api/plugins/:id/toggle`、`POST /api/plugins/:id/config`、`POST /api/plugins/reload` |
| 更新与关闭 | `GET /api/version?check=1` 检查更新，`POST /api/version/repo` 保存更新源；`POST /api/shutdown` 或 `POST /shutdown` 关闭 Daemon 及受管服务 |

</details>

## 开发与本地构建

在仓库根目录使用 Node.js 20 或更高版本。`build:mcp` 生成 CLI、MCP 和 Web 控制台。`build` 还会准备原生桌面包需要的生产依赖与资源。

```sh
npm ci
npm run typecheck
npm run build
npm test
```

**独立 npm 包。** 在根目录执行以下命令生成候选 tgz，然后通过干净安装验证握手、工具枚举和服务操作。独立包无需构建桌面壳。

```sh
npm run build:mcp
npm pack
npm run smoke:npm -- ./app-services-manager-mcp-0.12.0.tgz
```

**原生桌面端。** 准备 Rust 工具链。Windows 需要 MSVC Build Tools 和 WebView2，macOS 需要 Xcode Command Line Tools。完成根目录的 `npm run build` 后运行以下命令。

```sh
npm --prefix desktop ci
npm --prefix desktop run build
```

<details>
<summary>Linux 构建、安装与检查</summary>

Debian / Ubuntu 构建机需要 WebKitGTK 4.1 和下列打包工具。

```sh
sudo apt-get update
sudo apt-get install -y libwebkit2gtk-4.1-dev libayatana-appindicator3-dev \
  librsvg2-dev libgtk-3-dev libssl-dev patchelf rpm file xdg-utils build-essential curl wget
```

在仓库根目录选择目标。桌面可执行文件位于 `desktop/src-tauri/target/release/app-services-manager-mcp-desktop`，本机构建生成的安装包位于其同级的 `bundle/` 目录。

```sh
npm run desktop:build:linux           # deb 和 rpm
npm run desktop:build:linux:appimage  # AppImage
```

以下示例假设每个目标目录中仅有一个待安装的包。按发行版选择其中一种，运行机器上需有兼容的 Node.js。

```sh
bundle="./desktop/src-tauri/target/release/bundle"

# Debian / Ubuntu：检查元数据与内容，再安装
dpkg-deb --info "$bundle"/deb/*.deb
dpkg-deb --contents "$bundle"/deb/*.deb
sudo apt install "$bundle"/deb/*.deb
app-services-manager-mcp-desktop

# RPM 系发行版
sudo rpm -Uvh "$bundle"/rpm/*.rpm

# AppImage
chmod +x "$bundle"/appimage/*.AppImage
"$bundle"/appimage/*.AppImage
```

</details>

**构建与发布条件。** [桌面工作流](./.github/workflows/release-desktop.yml) 在推送 `v*` 标签或手动触发时构建 Windows x64 和 Linux x64，当前暂停 macOS 打包。只有在 `v*` 标签上运行、流程未取消且收集到非空安装包时，才创建或更新 GitHub Release。部分平台失败时仍可发布成功平台的安装包；Linux 的 AppImage 单独构建，失败时仍可保留 deb 和 rpm。

[独立 MCP 工作流](./.github/workflows/standalone-mcp.yml) 由手动触发，将同一个 tgz 交给 Windows、macOS 和 Linux 验证。只有三端验收通过且显式选择 `publish` 才执行 npm 发布。此流程独立于桌面构建。当前 0.12.0 的本地 npm 候选包已在 Windows 验收，三端放行是另一项检查。

新增语言可用 `npm run scaffold:language -- <语言标识> --name <显示名称>` 生成骨架。外部插件在 Daemon 进程中加载，请只安装可信插件。接口与示例见[语言适配器开发指南](./docs/LANGUAGE_ADAPTER_GUIDE.md)和[插件开发指南](./docs/PLUGIN_GUIDE.md)。维护版本时，`npm run version:bump -- <版本号>` 设置版本，`npm run version:sync` 将当前版本同步到桌面端清单。已发布版本的变化见 [CHANGELOG](./CHANGELOG.md)，待办见 [TODO](./TODO.md)。
