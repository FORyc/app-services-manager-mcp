<p align="center">
  <img src="./assets/logo.png" alt="App Services Manager MCP Logo" width="112" height="112" />
</p>

# app-services-manager-mcp

面向 AI Agent 的多语言本地应用服务管理 MCP Server + 低内存跨平台桌面控制台。

本软件是一个**面向 AI Agent 的多语言本地应用服务管理器**，通过 Agent 友好的 MCP 工具统一管理、启动、停止、查看日志和检查本地应用服务。内置 **Java/Spring Boot、前端（Vite / Next.js 等）、Python（uv / venv / poetry + FastAPI / Flask / Django）与 Go（go.mod / cmd/*）** 四类服务适配器。它同时提供运行环境依赖管理、日志与异常排查能力，适合 AI Coding Agent（Cursor、Claude Code 等）进行本地多服务开发联调。

采用 **「常驻 Daemon + 极简 MCP 层 + 零框架桌面端 / Tauri v2 跨平台原生壳」** 架构，专为本地多微服务开发联调设计，全面支持 **macOS (Apple Silicon / Intel)、Windows 与 Linux**（`.deb` / `.rpm` / `.AppImage`）。

---

## 功能列表

> 当前版本：`v0.11.1`（更新日志见 [CHANGELOG.md](./CHANGELOG.md)，后续规划见 [TODO.md](./TODO.md)）。每次新增功能均会同步更新本清单。

### 1. 项目导入与多项目隔离
- **自动扫描微服务**：支持 Maven 和 Gradle 多模块项目，自动识别 `@SpringBootApplication` 启动类、`application.yml` / `.properties` 配置及 `${VAR:default}` 占位符；同时扫描 Python（`pyproject.toml` / `requirements.txt` / `manage.py`）与 Go（`go.mod` / `cmd/*` / 根 `main.go`）。
- **Java 扫描剪枝**：IDEA Run Config 已提供 `mainClass` 时跳过源码扫描；否则优先按 `*Application` / `*Bootstrap` / `*Main` / `*Starter`（含 `.java` / `.kt`）浅层优先查找启动类，避免整文件读取大量业务源码。
- **优先读取 IntelliJ IDEA 运行配置**：自动解析 `.run/*.run.xml` / `.run/*.xml`（项目共享运行配置，最高优先级）、`.idea/runConfigurations/*.xml` 和 `.idea/workspace.xml`（仅截取 `<component name="RunManager">` 片段再解析，避免把数 MB 的 workspace 建成完整对象树），复用 IDEA 中的 VM 参数、Program 参数、Active Profiles、环境变量、工作目录、`ALTERNATIVE_JRE_PATH` 与 `SHORTEN_COMMAND_LINE`（优先级：`.app-services-mcp.yaml` > IDEA 配置 > 配置文件）。
- **多项目严格隔离**：支持同时导入多个项目并自定义项目别名，不同项目中的同名服务以 `项目名/服务名` 严格区分，互不串扰。
- **配置共享持久化**：桌面端导入或移除的项目保存在 `~/.app-services-manager-mcp/projects.json`，MCP Server 实时同步。
- **导入/移除刷新发现缓存**：`importProject()` 在 `listServices` 前清除该项目的 `discoveryCache` 与 `project-index.json` 条目，重新导入即可看到新增模块；`unregisterProject()` 同步清理发现缓存、project-index、日志环与 FastCompiler 的 Maven classpath 磁盘缓存，避免残留。
- **扫描子进程与 project-index 缓存（v0.7.0）**：发现走短命 `fork` 子进程（Windows `windowsHide`，退出销毁 stdio/IPC），结果写入 `<stateDir>/project-index.json`。`listServices` / `getProjectSummaries` 按 pom / package.json / go.mod / 配置文件等 mtime 指纹判断是否失效；指纹未变则读缓存、不进扫描器。同一项目并发扫描共用一个 in-flight Promise。扫描深度/文件/模块数早停，避免大仓库拖垮 Daemon RSS。扫描期同时提取本机中间件引用（见第 23 节），`application*.yml` / `docker-compose*.yml` / `.env` 等纳入指纹；`unregisterProject()` 一并清理中间件缓存。
- **聚合快照**：`GET /api/snapshot` 一次返回项目、服务、统计、启动组、Agent 活动、任务队列与中间件摘要（复用 8 秒缓存；无缓存且无本机依赖时不阻塞）；桌面端刷新优先走该接口。

### 2. 服务生命周期与调试控制
- **启停与重启**：支持单个服务的启动、停止、重启，并可在启动时切换 Spring Profile。
- **外部进程识别**：通过端口探测与 `jps` 自动识别已在 IDEA 或命令行手动启动的服务，防止重复启动与误杀外部进程。
- **跨平台进程树清理**：停止服务时在 macOS/Linux 先杀进程组再兜底清理子孙 PID、在 Windows 使用 `taskkill /T /F`，避免残留僵尸进程并释放监听端口。
- **一键 Debug 模式**：支持携带 JDWP 远程调试端口启动服务。
- **编译与健康检查**：支持启动前自动编译 Maven 上游依赖模块、监听启动就绪信号，并支持调用 Spring Boot Actuator `/health` 做健康检查。
- **无 spring-boot-maven-plugin 时的 java 启动**：当模块及其父 POM 未声明 `spring-boot-maven-plugin`、但已解析到 `mainClass`（含 IDEA `SpringBootApplicationConfigurationType`）时，不再调用 `mvn spring-boot:run`，改为 `java <jvmArgs> -Dspring.profiles.active=<profile> -cp … <mainClass> <programArgs>`；复用 FastCompiler 的 Maven classpath 缓存（`dependency:build-classpath -DincludeScope=runtime` + `target/classes`），并尊重项目级 `-s settings.xml` / `-Dmaven.repo.local`。启动前会排除 test 依赖，并拆掉冲突的 SLF4J / Log4j 绑定（如同时存在 `slf4j-log4j12`、`logback-classic`、`log4j-over-slf4j` 时丢弃 `slf4j-log4j12` 与原生 `log4j`，避免委托环导致进程立刻退出）。Windows 或 IDEA `SHORTEN_COMMAND_LINE=MANIFEST` 时自动生成临时 Manifest classpath JAR，避免 Windows 8191 字符上限；若配置了 `ALTERNATIVE_JRE_PATH` 则优先使用该 JRE 的 `java`。
- **首次未编译自动补编译**：走 `java -cp` / Manifest 启动前检查 `target/classes` 与 `mainClass` 对应 `.class`；缺失则自动编译该模块（复用现有编译链路、尊重 `-s settings.xml` / `-Dmaven.repo.local`），成功后再启动，失败返回明确错误。

### 3. 日志管理与异常排查
- **滚动持久化落盘**：每个服务日志按 `~/.app-services-manager-mcp/logs/<项目名>/<服务名>/current.log` 自动落盘（单文件默认 5 MB、保留 3 份轮转），支持一键导出 `.log`、复制和清空。
- **实时流式查看**：桌面端通过 SSE 实时推送日志，支持按日志级别、关键词、正则表达式筛选、仅看启动日志以及暂停/恢复自动滚动。
- **多服务日志 Tab**：底部日志抽屉可同时打开最多 5 个服务 Tab（服务名、状态点、关闭按钮 `×`）；点击切换当前服务的实时日志流与筛选状态；超出上限时自动淘汰最久未激活的 Tab；关闭当前 Tab 切到相邻 Tab，全部关闭则收起抽屉。
- **Java 异常堆栈聚合**：自动把多行 `Exception`、`\tat ...` 和 `Caused by:` 聚合成去重后的异常卡片，统计出现次数并高亮提取底层 `Root Cause`。

### 4. AI 专属 MCP 能力
- **16 个标准 MCP 工具**：面向 Cursor、Claude Code 等 AI 客户端提供 `list_services`、`start_service`、`stop_service`、`restart_service`、`get_logs`（支持 `errorsOnly`）、`check_health`、`check_environment`、`debug_java_service`、`compile_service`、`hot_reload_service`、`list_task_queue`、`cancel_queued_task`、`list_launch_groups`、`start_launch_group`、`stop_launch_group` 和 `check_middleware_status`。
- **低 Token 排查**：返回结构化 `errorSummary` 与同名服务消歧提示，便于 AI 自主启停服务与定位根因。
- **常驻轻量化 Daemon**：MCP 客户端退出或重启时，后台受管微服务保持运行。

### 5. 极低内存跨平台桌面端
- **macOS / Windows / Linux 三端支持**：基于 Tauri v2 打包（macOS `.dmg` / `.app`、Windows `.exe` / `.msi`、Linux `.deb` / `.rpm` / `.AppImage`），亦可通过 `asm-mcp ui` 独立窗口启动。
- **暗色启动 Loading / 失败诊断页**：桌面壳内置 `desktop/splash`（暗色画布 `#0c0e14`），打开软件立即显示 Loading，不再闪出 WebView2 `ERR_CONNECTION_REFUSED`。就绪后切入 `http://127.0.0.1:<port>` 控制台；失败时展示中文原因、可折叠诊断，并提供「重试启动」「打开日志目录」。
- **安装升级自动换新 Daemon**：桌面壳启动时以 HTTP `GET /api/health` 判定就绪（必须 200 且非 `shuttingDown`，不再只看 TCP 端口）。若端口可连但返回 503、版本与当前安装包不一致或无法解析，则 `POST /api/shutdown`，最多约 5 秒等待端口释放，仍不退出则按 `~/.app-services-manager-mcp/daemon.json`（及 `state.json`）中的 PID 兜底终止，再拉起当前安装包自带的 `dist/cli.js`，并轮询直到 `/api/health` 返回 200。系统日志事件 `tauri.daemon_upgraded` 记录 `fromVersion -> toVersion`。
- **Windows 安装前停旧版**：NSIS `NSIS_HOOK_PREINSTALL` 在解包前优雅停止 47891 Daemon、按 `daemon.json` / `state.json` PID 结束进程树、关闭旧桌面壳（含早期 `spring-boot-mcp-desktop.exe`），并结束占用安装目录 `dist` / `_up_\_up_\dist` 的 `node.exe`；并对「应用和功能」中的 App Services Manager MCP / Spring Boot MCP 旧卸载项执行静默卸载；**绝不删除** `%USERPROFILE%\.app-services-manager-mcp` 用户数据。钩子不得把 NSIS `$OUTDIR` 改到 `$PLUGINSDIR`。桌面包将 Daemon 资源映射为 `dist/`（不再打进 `_up_/_up_/dist`），且不含 `cli.d.ts` 等声明文件。`tauri.conf.json` 固定 WiX `upgradeCode` 与 NSIS `installMode: currentUser`，避免重复条目。
- **超低内存占用**：零框架原生前端（约 44 KB）；桌面端与 CLI 拉起 Daemon 时为 Node 增加 `--max-old-space-size=128`，目标空载/导入大项目后常驻 RSS < 100 MB。`asm-mcp daemon` 动态导入 Daemon，不加载 MCP SDK / zod；日志环按服务懒创建。
- **原生菜单、托盘与四区骨架（v0.7.0）**：Tauri 原生菜单（文件 / 服务 / 启动组 / 查看 / 帮助）与系统托盘（Windows 使用彩色应用图标，macOS 使用模板图标，Linux 使用浅色单色图标）。关闭主窗口或选择菜单、托盘中的「退出」都会退出桌面端并移除托盘图标。默认保留后台 Daemon 和运行中的服务；开启「关闭界面时停止服务」后，退出时会停止 Daemon 及其受管服务。界面四区：48px Activity Bar、36px Status Bar、主工作区（服务 / 启动组 / 活动与日志）、整页设置。日志抽屉默认 180px；全部停止与移除项目为页面内两步确认。
- **内存透明展示**：36px 状态条「内存」项显示 Daemon RSS，hover 与副标题补充实际 `heapUsedMB`。
- **可视化操作**：支持系统原生文件夹选择器导入项目、按项目折叠分组展示服务、实时状态统计与内存监控。
- **v0.4.0 界面瘦身**：侧栏 224px；设置 5 Tab（外观与皮肤 / 插件管理 / 运行环境 / 版本与更新 / 关闭行为）；顶栏 44px + MCP 接入；36px 状态条；筛选胶囊「全部 / 运行中 / 失败 / 后端 / 前端」；服务行 52–58px，环境告警与队列徽标必显；右侧 380px 详情抽屉；日志抽屉可拖高，支持最多 5 个服务日志 Tab。
- **冷启动 3 步引导**：未导入项目时展示「检测运行环境（JDK / Maven / Node / Python（uv / venv / poetry）/ Go）→ 导入首个项目 → 一键接入 Cursor / Claude Code」。

### 6. 版本与更新管理
- **版本号统一同步**：通过 `npm run version:bump` 一键同步 CLI、Daemon、MCP、Tauri 桌面端以及内置插件（跟 `package.json` 主版本，不再硬编码 `0.2.0`）的版本号。
- **应用内更新检查**：桌面端「设置 → 版本与更新」仅保留当前版本、最新版本、检查更新与前往下载。匿名请求公开仓库 GitHub `/releases/latest`；网络异常或 HTTP 403/429 限流时提示「检查更新受限或网络异常，请稍后重试或直接打开 Releases 页面查看」，不再要求配置 Token。发现新版本时左下角版本号旁显示「有新版本」徽标。
- **公开仓库零 Token**：主仓库已 Public，不再读取、写入或透传用户 GitHub Token；`POST /api/version/token` 已移除。老用户 `settings.json` 中的遗留 `githubToken` 字段升级后忽略并在下次写入时清理。
- **自动发版流水线**：内置 GitHub Actions 配置，推送 `v*` 标签即可自动构建 macOS（Apple Silicon + Intel）、Windows（x64）与 Linux（x64：`.deb` / `.rpm` / `.AppImage`）安装包并发布到 Releases。

### 7. 软件自身运行日志与审计记录
- **Daemon / MCP 内部运行日志**：以结构化 JSONL 记录守护进程启动与端口绑定、项目导入/移除/扫描、服务启停/重启/失败、HTTP 5xx 错误、MCP 内部错误，以及 `uncaughtException` / `unhandledRejection` 未捕获异常；独立落盘到 `~/.app-services-manager-mcp/system-logs/system.jsonl`（单文件默认 5 MB、最多 3 份轮转），内存环形缓冲（默认 1000 条）启动时从文件尾反向读取最近 1000 行水合（读完关闭 fd），重启后日志不丢失。
- **Agent 调用审计日志**：每次 MCP 工具调用（全部 16 个 MCP 工具）都会记录调用方（MCP clientInfo 或 `APP_SERVICES_MCP_CLIENT`）、脱敏截断后的入参、耗时、成功/失败、返回摘要与错误信息，写入 `~/.app-services-manager-mcp/system-logs/agent-calls.jsonl`；Daemon 不可达时 MCP 进程直接落盘，保证记录不丢失。环境变量值只记 key 或 `***`，严禁明文落入系统日志或审计日志。
- **桌面 UI 与 Tauri 异常上报**：前端捕获 `window.error`、`unhandledrejection` 以及接口请求失败（非 2xx / 网络错误，带递归保护），Tauri 壳层把启动、Node 解析、Daemon 拉起失败等写入同一系统日志，统一通过 `POST /api/system-logs/report` 汇总。
- **系统日志查看入口**：状态条「系统日志」芯片（有 ERROR 时显示红色计数角标）切入底部日志抽屉的「系统日志 / Agent 调用记录」Tab，含来源/级别/关键词筛选、展开堆栈与 Meta、实时更新，以及 Agent 调用记录（工具/状态筛选、耗时与统计），支持导出 `.jsonl`、清空和「复制排查信息」一键反馈。

### 8. 项目运行环境依赖管理
- **本地环境自动探测**：自动扫描本机 JDK（`JAVA_HOME`、`PATH`、SDKMAN、macOS/Linux/Windows 标准安装目录与托管目录）、Maven、Gradle、Node.js（`PATH`、nvm、fnm、Volta 与托管目录）、`npm`/`pnpm`/`yarn`/`bun`，以及 Python（`uv` / `poetry` / `python3`/`python`）与 Go 工具链；自动提取 `pom.xml`/`build.gradle` 要求的 Java 版本与 `.nvmrc`/`package.json` 要求的 Node 版本和包管理器。
- **多版本按项目/服务切换与启动预检**：支持在桌面端或 `~/.app-services-manager-mcp/env-config.json` 为全局、单个项目或单个服务指定 JDK / Maven / Gradle / Node 版本（优先级：服务覆盖 > 项目覆盖 > `.app-services-mcp.yaml` > 自动匹配 > 全局默认 > 系统 PATH）；启动前执行预检，缺失依赖时给出明确安装引导。
- **镜像源配置与一键托管安装**：内置官方源与国内镜像源（清华 / 阿里云 / npmmirror）预设，支持一键下载安装托管版 Adoptium Temurin JDK（17 / 21 等）、Apache Maven 与 Node.js LTS 至 `~/.app-services-manager-mcp/runtimes/`，并通过 SSE 实时推送安装进度。

### 9. 前端项目支持与全栈统一纳管
- **前端与 Monorepo 自动发现**：自动识别独立前端仓库、`pnpm-workspace.yaml` / `package.json#workspaces` Monorepo 以及 Java + 前端混合全栈项目，支持 Vite、Next.js、Nuxt、Vue CLI、CRA、Angular、Webpack、Astro、SvelteKit 等框架，自动推断包管理器、可运行脚本（`dev`/`start`/`serve`/`preview`）与监听端口。
- **全栈统一启停、日志与健康检查**：前端应用与 Spring Boot 微服务在同一项目分组下统一展示与联调，支持脚本切换、就绪检测、外部进程识别、HTTP 健康检查以及 JS/TS/Vite/Webpack 报错堆栈聚合；全部 7 个 MCP 工具均支持统一控制前后端服务。

### 10. 关闭界面时停止服务开关
- **侧边栏开关「关闭界面时停止服务」**：位于侧边栏底部版本号上方，用于控制关闭桌面 UI 后 MCP / Daemon 后台服务是否跟随一起关闭；设置持久化到 `<stateDir>/settings.json` 的 `stopDaemonOnUiClose` 字段（默认 `false`，即关闭界面后 Daemon / MCP 服务继续在后台常驻，AI 会话可继续使用）。
- **Tauri 原生窗口关闭**：开启后，Tauri 桌面壳在窗口/应用退出时读取该设置，向 `POST /api/shutdown` 发送优雅关闭请求（停止所有受管服务并退出 Daemon），并等待端口真正释放；超时则强杀托管进程。失败时仅终止由本窗口拉起的 Daemon 进程，并将处理结果写入系统日志。
- **仅桌面壳退出可停 Daemon**：`isTauriShell()` 识别 `?shell=tauri`、`sessionStorage.asm_shell` 与 `__TAURI__`。**只有** Tauri 原生壳窗口关闭（`handle_ui_close`）在开关开启时才会 `POST /api/shutdown`。普通浏览器刷新或关闭标签**不得**误停 Daemon，前端不再注册 `pagehide` / `sendBeacon("/api/shutdown")`。
- **设置 API**：`GET /api/settings` / `POST /api/settings` 读写设置，合并写入时保留 `settings.json` 中的其他字段（如 `updateRepo`、`queueConcurrency`、`queueMaxSize`）。

### 11. Agent 友好的 Java Debug、混合快速增量编译与标准 HotSwap 热发布
- **JDWP 回环安全加固**：远程调试默认绑定 `127.0.0.1:<port>`（不再暴露 `*:<port>`），防止无鉴权 JDWP 端口被局域网访问。
- **按需附着 Arthas MCP 调试代理（零常驻内存）**：启动 Java 服务时不预装 Agent；仅在调用 `debug_java_service` 时按需拉起 Arthas 4.x MCP Streamable HTTP（支持自动下载 `arthas-boot.jar` 与官方/阿里云镜像切换），提供精选非阻塞诊断动作（`watch` / `trace` / `stack` / `thread` / `ognl` / `jad` / `sc` / `sm` / `list_tools`），默认空闲 10 分钟或服务停止时自动断开。
- **混合快速增量编译（`compile_service`）**：Maven 项目在 `pom.xml` 未变更且仅改动 1~5 个 `.java` 文件时，直接复用缓存 classpath 调用 `javac-fast`（零常驻内存）；遇 `pom.xml` 变更、多文件改动或 Lombok/MapStruct 注解处理失败时自动回退至 `mvnd`（`-Dmvnd.idleTimeout=10m`）或 `mvn`；Gradle 项目启用 `-Dorg.gradle.daemon.idletimeout=600000` 增量编译；统一输出结构化编译报错位置。
- **双路径标准热发布（`hot_reload_service`）**：默认先增量编译，若服务已开启 JDWP 则通过原生 TypeScript JDWP `RedefineClasses` 直接热替换字节码（零额外 Agent）；未开启 JDWP 时自动回退至 Arthas `retransform`（不与 `watch`/`trace` 冲突）；遇到新增/删减方法或字段等结构性变更时明确返回 `requiresRestart: true` 与重启建议。
- **桌面端快捷操作**：Java 服务卡片新增「增量编译」「热发布」按钮，并在 Arthas 附着时显示 `Arthas :<port>` 徽标与「断开 Debug」按钮。

### 12. 按项目自定义依赖脚手架版本与专属依赖配置文件
- **按项目/按服务版本化覆盖**：支持在 `env-config.json` 与「运行环境」弹窗中按项目分别指定 JDK、Maven、Gradle、Node.js 的具体版本（`jdkVersion` / `mavenVersion` / `gradleVersion` / `nodeVersion`）或可执行路径以及前端包管理器（`npm` / `pnpm` / `yarn` / `bun`）；所选版本未安装时在启动前预检给出明确缺失提示与一键安装引导。
- **专属依赖配置文件管理与自动注入**：支持按项目指定相对或绝对路径的 Maven `settings.xml`（自动注入 `-s`）、Maven 自定义本地仓库（`-Dmaven.repo.local=...`）、Gradle `init.gradle` / `init.gradle.kts`（`--init-script`）、`GRADLE_USER_HOME` 以及前端 `.npmrc`（`NPM_CONFIG_USERCONFIG` / `npm_config_userconfig`），在增量编译、上游模块安装（`buildUpstream`）、classpath 缓存（变更 `settings.xml` 或本地仓库自动失效重建）及服务启动全链路生效。
- **桌面端本地文件/目录选择器**：Daemon 提供 `GET /api/fs/browse?path=...&mode=file|dir&ext=...`，在 Tauri 桌面端与 Web 控制台的「运行环境」弹窗中均可直接浏览选择 `settings.xml`、`init.gradle`、`.npmrc` 或本地仓库目录，并实时展示文件存在状态徽标。

### 13. 标准化语言适配器体系与脚手架接入流程
- **统一 `LanguageAdapter` 接口与注册表**（`src/languages/`）：抽象项目发现、运行环境探测、依赖配置注入、生命周期启动与就绪判断、默认健康检查与日志异常聚合六大标准能力，内置 `JavaLanguageAdapter`、`FrontendLanguageAdapter`、`PythonLanguageAdapter` 与 `GoLanguageAdapter`，并通过 `GET /api/languages` 动态暴露语言元数据与能力声明。
- **标准化接入指南与脚手架模板**：提供中文接入文档（`docs/LANGUAGE_ADAPTER_GUIDE.md`）、适配器与测试模板（`templates/language-adapter/`）以及一键脚手架命令 `npm run scaffold:language -- <id> --name "<Name>"`，新语言只需实现适配器并注册即可自动联动桌面端、Daemon 与 MCP 工具。


### 14. 轻量级功能插件化架构与第三方插件加载
- **零依赖插件核心与自动清理机制**（`src/plugins/`）：定义 `AppPlugin` 与 `PluginContext`，支持插件注册语言适配器、自定义日志解析器、调试能力、环境安装器、生命周期钩子（`beforeServiceStart` / `afterServiceStart` / `serviceReady` / `serviceStop` / `logError`）以及动态 MCP 工具；禁用插件时自动调用 disposer 彻底释放全部已注册资源。
- **内置模块化插件**：将现有核心能力封装为 `builtin-java`（Java/Spring Boot）、`builtin-frontend`（Frontend/Node.js）、`builtin-python`（uv / venv / poetry）、`builtin-go`（`go run`）与 `builtin-java-devtools`（Arthas Debug / 快速编译 / HotSwap），支持独立启停且 100% 向后兼容；内置插件版本统一跟随 `package.json` 主版本。
- **外部插件目录与错误隔离**：自动扫描 `~/.app-services-manager-mcp/plugins/` 下的 `.mjs` / `.js` 文件与插件子目录，跨平台采用 `pathToFileURL` 动态导入并进行完整错误隔离（坏插件仅标记为加载失败，绝不拖垮 Daemon），启停状态与配置持久化至 `<stateDir>/plugins.json`。
- **桌面端「插件管理」面板与 API**：提供 `GET /api/plugins`、`POST /api/plugins/:id/toggle`、`POST /api/plugins/:id/config` 与 `POST /api/plugins/reload`，桌面端顶栏新增「插件」管理弹窗支持启停开关、配置表单保存与一键重新扫描，配套中文开发指南（`docs/PLUGIN_GUIDE.md`）。配置表单输入框 100% 宽度、数字框约 104px，保存按钮右边缘与启用开关齐平。

### 15. 配置化软件皮肤与界面样式管理
- **基于 `theme.json` 的零框架皮肤系统**（`src/runtime/themeManager.ts`）：通过 `~/.app-services-manager-mcp/theme.json` 统一定义配色方案、字体族、字号、圆角与布局密度（紧凑 / 标准 / 宽松），内置 **4 套精选预设皮肤**：`dark-default`（深邃暗黑）、`light-clean`（清爽亮白）、`nord-slate`（北欧灰蓝）与 `midnight-emerald`（极夜翠绿）。
- **严格样式校验与防注入**：所有颜色值严格校验安全 CSS 颜色格式（`#RGB` / `#RRGGBB` / `#RRGGBBAA` / `rgb()` / `rgba()` / `hsl()` / `hsla()`），字体名自动剥离危险字符，字号（`12~18px`）与圆角（`0~20px`）自动边界限幅，彻底杜绝 CSS 注入。
- **桌面端实时换肤、微调与导入导出**：顶栏新增「外观」管理弹窗，支持 4 套预设一键切换、主色/背景/面板/文字拾色器、圆角与字号滑块、布局密度切换实时预览，以及 JSON 皮肤文件导出/导入与恢复默认；搭配首屏 `localStorage` 缓存，消除启动黑白闪烁，并完整适配暗/亮色下的日志面板与 Linux WebKitGTK 下拉框可读性。
- **主题管理 REST API**：提供 `GET /api/theme`、`POST /api/theme`、`POST /api/theme/import` 与 `POST /api/theme/reset`。

### 16. 任务队列与编译/启动负载控制
- **全局调用队列**：桌面端与 MCP 的 `start` / `restart` / `compile` / `hot_reload` 重负载操作进入同一队列，避免同时编译或启动多个项目时把本机或构建服务器打满；`stop`、健康检查、日志查询不排队，可立即执行以释放负载。
- **可配置并发与队列容量**：桌面端「任务队列」面板可设置**同时执行数**（默认 2，范围 1~16）与**队列大小**（等待槽，默认 32，范围 1~200），持久化到 `<stateDir>/settings.json` 的 `queueConcurrency` / `queueMaxSize`；面板会显示本机 CPU 核数与建议并发（Maven/Gradle 自身已多核并行，建议保持较低并发）。
- **同服务串行**：同一服务的重任务即使还有空闲并发槽也会排队执行（避免一边编译一边启动同一模块）。
- **队列可视化与控制**：顶栏角标与侧边栏摘要展示运行/等待数量；面板支持暂停调度、取消排队任务、清空最近记录；服务卡片显示「排队中 / 执行中」徽标；项目分组提供「全部启动」（走队列）与「全部停止」（立即执行）。
- **队列满与取消语义**：等待槽满时新提交返回 HTTP `429` / `QUEUE_FULL`；取消排队中的任务会使对应 HTTP/MCP 调用返回 `409` / `QUEUE_CANCELLED`。运行中的任务不能通过取消队列中止（请用停止服务）。
- **Agent 可观测**：MCP 新增 `list_task_queue` 与 `cancel_queued_task`，AI 在批量启停前可查看队列并取消等待项。

### 17. 冷启动引导与 MCP 一键无损接入
- **3 步空状态**：未导入任何项目时，主区按固定顺序展示：1 检测运行环境（JDK / Maven / Node / Python / Go）→ 2 导入首个项目 → 3 一键接入 Cursor / Claude Code。
- **探测 / 备份 / 增量合并**：桌面端「设置 → 通用」探测 `~/.cursor/mcp.json` 与 `~/.claude.json`；写入前复制 `*.bak.<时间戳毫秒>` 备份（同名冲突追加序号）；只合并 `mcpServers.app-services-manager`（command 为当前 Node + `dist/cli.js serve`），保留该条目上用户已加的额外字段（如 `env`），并保留其他 MCP 服务与 Claude Code 的其余字段。配置文件根节点若不是 JSON 对象（数组 / null / 原始值）则拒绝覆盖，前端降级复制 JSON。
- **API**：`GET /api/mcp/clients` 返回探测结果与将要写入的 serve 命令；`POST /api/mcp/clients/install`（`{ "client": "cursor" | "claude-code" }`）执行创建 / 合并 / 已是最新三种动作。

### 18. 单服务可视化参数覆盖
- **隔离存储**：覆盖项持久化到 `~/.app-services-manager-mcp/service-overrides.json`，按 `projectRoot + serviceName` 隔离；**绝不改写**用户仓库内的 `.idea` / `.run` XML 或源码。
- **覆盖字段与优先级**：端口、Profile / 前端 script、JVM 参数（字符串按空白安全拆分，支持单双引号与按行；**已是数组则禁止二次拆分**，避免 Windows 路径被切开）、Program 参数、环境变量（键值对）。生效优先级：**界面覆盖 > `.app-services-mcp.yaml` > IDEA Run Configuration > 默认配置**。
- **不静默重启**：服务正在运行时保存覆盖不自动重启，返回 `pendingRestart`；抽屉展示「重启后生效」并提供「立即重启」。
- **桌面端**：右侧详情抽屉拆「概览 / 参数覆盖」两 Tab；有自定义覆盖时服务行与抽屉顶部显示轻量蓝底「已覆盖」徽标。底部「保存覆盖」（主蓝）+「恢复默认」（页面内两步确认，不用 `window.confirm`）。

### 19. 启动组 Launch Groups 与 dependsOn
- **读写分离**：兼容读取 `.app-services-mcp.yaml` 的 `groups`（只读）；桌面端增改删持久化到 `<stateDir>/groups.json`。
- **DAG 编排**：保存前与启动前做环检测，发现循环依赖拦截并返回路径（如 `A -> B -> A`）。拓扑序启动、逆序停止；等待上游健康/就绪后再启动下游；前置等待时服务行琥珀色「等待依赖 · &lt;服务名&gt;」。
- **失败短路**：上游失败或超时则中止下游，清晰回报 `started` / `failed` / `skipped` 与阻塞原因。
- **MCP**：`list_launch_groups`、`start_launch_group`、`stop_launch_group`。
- **桌面端**：左侧栏可折叠「启动组」区（带 + 新建）；选中后主区展示组内服务与依赖顺序，顶栏「按序启动 / 全部停止」。编辑时实时环检测用 `var(--red)` 标红并禁用保存。

### 20. 端口冲突诊断与一键释放
- **跨平台占用诊断**：返回 `pid`、`processName`、`commandLine`、`canKill`、`denyReason`（Linux `ss`/`lsof` + `/proc`，macOS `lsof` + `ps`，Windows `netstat`/`Get-NetTCPConnection` + PowerShell/CIM）。
- **白名单**：严禁杀死 Daemon 自身、桌面壳父进程、系统关键进程（PID 0/1/4、systemd/init/launchd/System/csrss.exe/wininit.exe/services.exe/lsass.exe 等）以及非当前用户进程。
- **不静默杀外部进程**：释放接口校验目标 pid 与 `confirm=true`；终止后轮询直到端口真正释放。MCP `start_service` 遇端口冲突默认不杀非托管进程，返回结构化 `portConflict`；仅当显式传 `killOccupant` + `confirmPid` 且仍受白名单保护时才释放。
- **桌面端**：`external_running` 或端口冲突时服务行端口旁琥珀色「端口被占」徽标；抽屉顶部冲突诊断条。「释放端口」与「释放并启动」红色描边 + 页面内两步点击确认（第一次变为「确认终止 PID xxxx?」）；`canKill:false` 时禁用并显示原因。

### 21. Agent 实时活动条
- **Daemon 环形缓冲**：最近 50 条 MCP 工具调用活动（start/finish 同 id 更新），`GET /api/agent-activity?limit=50`；SSE `agent_activity` 推送，前端 2.5s 轮询兜底。
- **脱敏**：入参走 `sanitizeForLog` 递归 `redactSecretsInText`（含单引号字典与 `credentials`），摘要/错误再抹 env、token、password、Bearer，严禁明文进入活动条或 API。
- **MCP 终态与超时**：stdio MCP 等待启动就绪；超时且进程仍存活则记 `running` + `ready: false`，并作为 Agent 活动 `error`（显式「without waiting」除外）。
- **桌面端位置与尺寸**：位于 36px 状态条与筛选栏之间。空闲且无近期未关闭活动时高度 **0px 隐藏**；有活动时 **34px** 单行，圆角 8px、`var(--bg-card)`、边框、左侧 3px 状态色。左摘要 12px 省略；右侧「查看日志 / 报错」切入日志 Tab，「近期」弹出最近 10 条 +「查看完整审计」，`×` 手动收起。配色走 4 套皮肤 CSS 变量（`--agent-bar-*`）。

### 22. Python 与 Go 语言适配器
- **Python**：识别 `pyproject.toml` / `requirements.txt` / `manage.py` 与 FastAPI / Flask / Django；运行时优先级 `uv.lock`+`uv` > `.venv`/`venv` > poetry > `python3`/`python`。接入端口、日志、健康检查、参数覆盖与启动组。服务行 **PYTHON / UV** 琥珀浅底徽标。
- **Go**：识别 `go.mod`、`cmd/*` 各服务与根 `main.go`，使用 `go run`。服务行 **GO** 青蓝浅底徽标。
- **停止清整棵进程树**：POSIX 进程组 + 子孙 PID 兜底，Windows `taskkill /T /F`；设置页与冷启动探测卡片补充 Python（uv / venv / poetry）与 Go。Java / Node 启动路径零回归。

### 23. 本地中间件状态感知（v0.8.0）
- **扫描期提取、零常驻解析**：复用短命扫描子进程，从 `application*.yml` / `application*.yaml` / `application*.properties`、`docker-compose*.yml` / `compose*.yml`、`.env` / `.env.local` / `.env.development` 提取指向本机（`127.0.0.1` / `localhost`）的 MySQL、Redis、Nacos、PostgreSQL、RabbitMQ、Kafka、MongoDB，以及 docker-compose 声明的本地端口映射。只落盘 `{ type, name, host, port, sourceFile, serviceName? }`，严禁提取、打印或持久化用户名、密码、token 或完整连接串。
- **按需探测、绝不后台轮询**：仅在 `GET /api/middleware`（`?projectRoot=`、`?refresh=1`）、MCP `check_middleware_status`、启动服务/启动组前探测。原生 `net.createConnection` TCP，单端口超时 ≤300ms、并发限流；Nacos 可选附加 HTTP `/nacos/v1/console/health/readiness`。结果内存缓存 8 秒。Daemon **不新增**任何定时轮询器。
- **启动前轻提醒、不硬阻断**：`start_service` / `start_launch_group`（HTTP 与 MCP）在有未启动本机依赖时仍正常启动，并返回 `middlewareWarnings`。
- **桌面端超轻量 UI**：不加一级导航、不加新弹窗。底部 24px 状态栏在「队列」旁显示「中间件 2/3」（无依赖时隐藏）；存在未启动项时琥珀色「⚠ 中间件 1/3」，点击向上弹出 320×300 Popover。服务行仅在缺依赖时显示「缺 MySQL」/「缺 N 项依赖」微徽标。概览 Tab 并排胶囊 + 刷新。启动成功且有警告时右下角 6 秒琥珀色 Toast，带「查看依赖」。

### 24. 全技术栈「从 0 到运行」一键安装依赖与全量编译（v0.9.0）
- **就绪状态自动检测**：导入项目后按技术栈自动识别就绪状态（Java Maven/Gradle 的本地仓库/编译产物、前端 Node.js 的 `node_modules`、Python 的 `.venv`/uv/poetry、Go 的 `go.mod`），发现未安装依赖或未编译时在顶部呈现轻量化就绪横幅与单服务快捷操作胶囊，支持「一键安装并编译」「安装项目依赖」「全量编译项目」。
- **任务队列与实时日志流**：新增 `install_dependencies`、`build_project`、`build_service` 三个 MCP 工具与对应 Daemon HTTP 接口，所有安装/构建任务均受任务队列并发控制并支持随时取消（`cancel_queued_task` / 取消按钮），输出实时汇聚至底部日志抽屉并展示完成/失败状态徽标。

### 25. Tauri 桌面端 38px 一体化自定义标题栏与单一 220px 侧边栏（v0.9.0）
- **无边框自定义标题栏**：移除传统系统标题栏与多余菜单占位，重构为 38px 一体化自定义标题栏（拖拽区、项目上下文、主题/MCP/设置/日志快捷入口及窗口最小化/最大化/关闭控制），兼顾 macOS / Windows / Linux 视觉一致与 4 套主题皮肤适配。
- **单一 220px 可折叠侧边栏**：移除左侧 48px 二级图标导航栏，收口为单一 220px 项目与服务侧边栏，显著扩大服务主视图与日志区域。

### 26. 整页通用 MCP 接入中心与真实 stdio 握手自检（v0.9.0）
- **7 大主流客户端 + 通用字段 + 自定义无损合并**：统一支持 Cursor、Claude Code、Claude Desktop、Codex CLI（TOML）、VS Code、Windsurf、Cline 的探测、自动备份与增量无损写入，同时提供 Pi / 通用客户端独立字段一键复制，以及任意路径 JSON/TOML 配置文件的无损合并写入（`POST /api/mcp/clients/custom`）。
- **真实 stdio 握手自检**：通过 `POST /api/mcp/selftest` 实际拉起 MCP `stdio` 子进程完成协议握手与 `tools/list` 校验，直观反馈握手耗时与暴露工具清单。

### 27. Java Classpath 依赖树排序、精准服务发现与 Windows 稳定性加固（v0.9.0）
- **Classpath DFS 依赖树排序与致命错误快速失败**：`FastCompiler` 按 Maven `dependency:tree` 深度优先顺序（对齐 IDEA / Maven 声明序）组织 `java -cp` / Manifest 类路径，避免类冲突；启动期命中致命异常（如 `ClassNotFoundException` / `NoSuchMethodError` / `UnsupportedClassVersionError` 等）立即快速失败并清理残留子进程。
- **IDEA 临时配置与工具类误识别过滤**：扫描器精准过滤 IDEA 临时运行配置、纯工具类及非服务入口类，降低误识别与噪音。
- **Windows 稳定性加固**：修复 Windows 下子进程清理、路径/编码处理与并发构建取消等边界问题，全平台桌面构建与运行更稳健。

### 28. 服务就绪与操作追踪（v0.10.0）

- 桌面端统一显示项目与服务标识，可从操作回执按 `opId` 跳转到对应日志。
- 服务区分运行（Running）与就绪（Ready），检查监听端口的 PID 归属。启动组按成员有界等待就绪，超时后记录失败原因。
- 操作失败摘要关联脱敏日志，支持按游标续读。四态任务队列支持安全取消，并对重复的变更请求去重。

### 29. 服务多选与日志面板（v0.11.0）

服务列表可逐行勾选或全选可见行。批量启动适用于已停止或失败的服务，停止和重启适用于受管运行中的服务，需再次点击确认。筛选、折叠或切换项目会移除范围外的选择。系统日志与服务日志共用面板顶部的关闭按钮。

Windows 进程输出按完整行优先解码 UTF-8，遇到无效 UTF-8 时回退至 GBK。构建日志连续到达时会合并落盘，项目全量编译继续使用原有 reactor 与 clean 语义。

---

## 核心特性

1. **优先适配 IntelliJ IDEA 服务配置（`.idea` / `.run`）**
   - 导入项目时，自动优先解析 `.run/*.run.xml` / `.run/*.xml`（IntelliJ 2020+ 项目共享运行配置）、`.idea/runConfigurations/*.xml` 与 `.idea/workspace.xml`（仅截取 `RunManager` 片段解析）。
   - 自动提取并真实应用 IDEA 配置中的 **Active Profiles**、**VM Parameters**（含 `-Dserver.port=...` 等）、**Program Parameters**（含 `--server.port=...` 等）、**Environment Variables**、**Working Directory**（支持 `$PROJECT_DIR$` / `$MODULE_DIR$` 宏展开）、**ALTERNATIVE_JRE_PATH** 与 **SHORTEN_COMMAND_LINE**。
   - 同一模块下存在多个 IDEA 运行配置（如 `dev` 与 `local`）时全部保留，桌面端清晰展示 `IDEA` 徽章及生效的启动参数。
   - 无 `spring-boot-maven-plugin` 的多模块 Maven（如 EDAS / Pandora Boot）在已知 mainClass 时改为 `java -cp` / Manifest 缩短命令行启动，避免 `No plugin found for prefix 'spring-boot'`。
2. **应用日志管理与 Java/Spring 异常排查**
   - **磁盘滚动持久化日志**：每个受管服务的日志自动持久化至 `~/.app-services-manager-mcp/logs/<项目名>/<服务名>/current.log`，默认单文件上限 **5 MB**、自动轮转保留 **3 份历史文件**（`.1.log` ~ `.3.log`）。
   - **Java/Spring 堆栈自动聚合与 Root Cause 提取**：自动将跨行的 `Exception` / `Error` / `ERROR` 日志、`\tat ...`、`Caused by: ...`、`... N more` 聚合为结构化异常卡片，按异常类型去重计数并高亮根因（`Root Cause`），大幅缩短排错时间。
   - **SSE 实时日志流与日志排查面板**：桌面端升级为 **「日志排查面板」**（`实时日志` / `异常堆栈 (N)` / `系统日志` / `Agent 调用记录`），通过 `GET /api/logs/stream` 实时推送日志，支持级别筛选（`ALL/ERROR/WARN/INFO`）、关键词/正则搜索、仅看启动日志、暂停/继续滚动、磁盘体积徽章、一键导出 `.log` 与清空日志；可同时打开最多 5 个服务 Tab，各自保留筛选状态，超出上限淘汰最久未激活的 Tab。
   - **MCP 诊断增强**：`get_logs` 工具新增 `errorsOnly` 参数，并随结果返回紧凑的 `errorSummary`（总异常数、去重异常数与 Top 异常摘要），便于 AI Agent 快速定位启动或运行期故障。
3. **软件版本管理与更新检查**
   - **单源版本号同步**：通过 `npm run version:sync` / `npm run version:bump <version>`（`scripts/sync-version.mjs`）一键同步 `package.json`、`desktop/package.json`、`desktop/src-tauri/tauri.conf.json`、`desktop/src-tauri/Cargo.toml` 以及 Daemon/MCP 内置版本号，并维护 `CHANGELOG.md`。
   - **在线更新检测与仓库配置**：`GET /api/version`（支持 `?check=1` 强制刷新，默认 10 分钟缓存）对比 GitHub Releases 最新版本（SemVer 规范，3 秒超时并优雅降级处理离线/未配置/限流状态）；支持通过桌面端或 `POST /api/version/repo` 配置 GitHub `owner/repo`。公开仓库匿名访问 `/releases/latest`，不再使用用户 GitHub Token。
   - **桌面端版本管理**：侧边栏左下角展示当前版本胶囊及新版本提示徽标，点击打开 **「版本与更新」**（设置 → 版本）查看当前版本、运行环境、最新版本，并可检查更新或前往下载。
4. **macOS / Windows / Linux 原生桌面端支持（低内存、零 Electron 负担）**
   - **内置零框架 Web 桌面端**（纯原生 HTML/CSS/JS，直接由常驻 Daemon 提供服务；Daemon Node 限制 `--max-old-space-size=128`，目标常驻 **RSS < 100 MB**，UI 内存卡片展示 RSS 与 `heapUsedMB`）。
   - **跨平台一键独立窗口**：`asm-mcp ui` 自动拉起后台 Daemon，并在 **macOS**（优先 Chrome/Edge `--app` 模式，回退 `open`）、**Windows**（优先 Edge/Chrome `--app` 模式，回退系统浏览器）与 Linux 下打开独立应用窗口。
   - **Tauri v2 跨平台原生安装包**（`desktop/`）：打开即显示内置暗色 Loading 页（`desktop/splash`），Daemon HTTP 就绪后再切入控制台；失败可重试或打开日志目录。
     - **macOS**：支持 Apple Silicon（`aarch64-apple-darwin`）与 Intel（`x86_64-apple-darwin`）`.dmg` / `.app`，内置 Finder 启动场景下的多路径 Node 解析（Homebrew / `/usr/local` / nvm / fnm / volta / `PATH`）。
     - **Windows**：支持 `.exe`（NSIS）与 `.msi` 安装包，复用系统 WebView2 且拉起后台 Daemon 时自动设置 `CREATE_NO_WINDOW`，彻底避免黑框闪烁。
     - **Linux**：支持 `.deb`、`.rpm` 与 `.AppImage`（x64），复用系统 WebKitGTK 4.1；桌面启动器 PATH 不含 Node 时依次回退到托管运行时（`~/.app-services-manager-mcp/runtimes/node`）、nvm、fnm、volta、asdf、`/usr/local/bin`、`/usr/bin`、`/snap/bin`；安装包内置 `dist/cli.js`、桌面 UI 与生产依赖（`dist/node_modules`），无需另行 `npm install`。
   - **GitHub Actions 自动跨平台发版**：推送 `v*` 标签或手动触发 `.github/workflows/release-desktop.yml` 即可自动构建 macOS（arm64 + x64）、Windows（x64）与 Linux（x64）安装包并发布到 GitHub Releases。
5. **两层架构、多项目隔离与安全启停**
   - **常驻 Daemon**（默认监听 `127.0.0.1:47891`，仅本机回环，不提供局域网暴露；状态写入 `~/.app-services-manager-mcp/daemon.json`）：统一托管子进程、日志与项目注册表，AI 会话断开后微服务依然保活。
   - 结合端口探测与 `jps -l` 区分 `stopped` / `starting` / `running` / `failed` / `external_running`，**绝不误杀外部进程**；POSIX 使用进程组停止，Windows 使用 `taskkill /PID <pid> /T /F`。

---

## 多项目隔离与按项目展示

可以同时导入多个项目，不同项目里的同名服务（例如 `mall-cloud/user-service` 与 `crm-platform/user-service`）会被完全区分开：

- **唯一项目名 `projectName`**：优先使用导入时填写的「项目别名」；未填时使用文件夹名。若两个项目文件夹同名且都没有别名，会按导入顺序自动区分成 `demo-app`、`demo-app-2`。别名持久化在 `~/.app-services-manager-mcp/projects.json`，可通过 `PATCH /api/projects` 修改。
- **复合服务 ID `serviceId`**：每个服务都带有 `projectName`、`projectRoot` 和 `serviceId = <projectName>/<serviceName>`。进程、日志缓冲、磁盘日志文件、健康检查与 SSE 事件均按 `<项目绝对路径>::<服务名>` 隔离。
- **MCP 调用定位规则**：
  1. 传了 `project`（项目名、别名或项目路径；`projectRoot` 仍然兼容）时，只在该项目内查找；
  2. 否则如果 `serviceName` 是 `<projectName>/<serviceName>` 形式的完整 serviceId，就精确定位到该项目；
  3. 否则在所有已注册项目中查找：只匹配到 1 个就使用它；匹配到多个时返回明确的歧义错误并列出所有 serviceId，**不会猜测**。

```text
start_service  { "serviceName": "mall-cloud/user-service" }
get_logs       { "project": "crm-platform", "serviceName": "user-service", "errorsOnly": true }
```

---

## 暴露的 19 个 MCP 工具

| 工具名 | 作用 |
| --- | --- |
| `list_services` | 列出已导入/指定项目下的 Spring Boot 服务、IDEA 配置来源、端口、profiles、状态、PID、调试端口与运行时长 |
| `start_service` | 启动指定服务（自动应用 IDEA 的 Profile/VM/程序参数/环境变量，支持 `debug`、`buildUpstream`、`timeoutMs`），默认等待就绪；受任务队列并发限制。遇端口冲突返回结构化 `portConflict`，默认不杀外部进程；`killOccupant` + `confirmPid` 仍受白名单保护。本机中间件未启动时不阻断，附加 `middlewareWarnings` |
| `stop_service` | 按进程树安全停止受管服务（拒绝停止外部进程） |
| `restart_service` | 安全重启受管服务 |
| `get_logs` | 按条件检索日志（`lines`、`level`、`keyword`、`startupOnly`、`errorsOnly`），同时返回结构化 `errorSummary` 异常摘要 |
| `check_health` | 检查进程存活、TCP 端口监听与 Actuator `/health`（或前端服务 HTTP 根路径）状态 |
| `check_environment` | 探测本机 JDK / Maven / Gradle / Node / 包管理器、镜像源配置与各项目依赖缺失/版本不匹配诊断 |
| `debug_java_service` | 按需附着 Arthas MCP 执行安全限流 Java 诊断（`status`/`attach`/`detach`/`watch`/`trace`/`stack`/`thread`/`ognl`/`jad`/`sc`/`sm`/`list_tools`），空闲自动断开 |
| `compile_service` | Java 混合快速增量编译（`javac-fast` → `mvnd`/`mvn` 或 Gradle 增量编译），返回结构化编译错误与新生成的 `.class` 列表；受任务队列并发限制 |
| `hot_reload_service` | 增量编译并热发布 Java 类（JDWP `RedefineClasses` 优先，无 JDWP 时回退 Arthas `retransform`；结构性变更返回 `requiresRestart: true`）；受任务队列并发限制 |
| `list_task_queue` | 查看编译/启动任务队列（并发、容量、暂停状态、运行中/排队中/最近完成） |
| `cancel_queued_task` | 取消排队中的任务（可省略 `taskId` 以取消全部等待项；运行中的任务请用 `stop_service`） |
| `list_launch_groups` | 列出 YAML + UI 启动组（成员与 dependsOn） |
| `start_launch_group` | 按拓扑序启动一组服务；环检测失败返回环路路径；上游失败则短路下游。本机中间件未启动时不阻断，附加 `middlewareWarnings` |
| `stop_launch_group` | 按逆序停止一组受管服务（拒绝杀外部进程） |
| `check_middleware_status` | 按需探测本机中间件在线状态（可选 `projectRoot` / `refresh`），返回清单、端口、来源文件与汇总；8 秒缓存，无后台轮询 |
| `install_dependencies` | 按项目或服务自动安装依赖（Java Maven/Gradle、Node.js npm/pnpm/yarn/bun、Python uv/pip/poetry、Go），接入任务队列与实时日志流 |
| `build_project` | 对指定项目执行全量编译/构建，接入任务队列、支持取消并实时输出构建日志 |
| `build_service` | 对指定服务执行全量编译/构建，接入任务队列、支持取消并实时输出构建日志 |

---

## Daemon HTTP API 速览（日志、版本与系统日志）

| 接口 | 说明 |
| --- | --- |
| `GET /api/logs?projectRoot=...&serviceName=...` | 查询内存环形缓冲日志（支持 `lines` / `level` / `keyword` / `startupOnly` / `errorsOnly`）与磁盘日志文件统计 |
| `GET /api/logs/errors?projectRoot=...&serviceName=...` | 获取聚合去重后的 Java/Spring 异常堆栈列表与 `Root Cause` |
| `GET /api/logs/stream?projectRoot=...&serviceName=...` | SSE 实时日志推送流（`event: log_line`） |
| `GET /api/logs/download?projectRoot=...&serviceName=...` | 下载当前服务完整磁盘日志（`Content-Disposition: attachment`） |
| `POST /api/logs/clear` | 清空指定服务的内存日志缓冲与磁盘持久化日志文件 |
| `GET /api/health`（别名 `GET /ping`） | Daemon 存活检查：正常时返回 `ok`、PID、监听地址与端口、版本与运行时长；正在关闭时立即返回 HTTP `503` `{ ok: false, shuttingDown: true, pid, version }`，避免新开桌面实例把旧进程误判为可用 |
| `GET /api/version`（`?check=1`） | 获取当前版本、运行平台、GitHub 仓库配置与最新版本检测结果（匿名访问公开 Releases；403/限流/离线返回友好提示） |
| `POST /api/version/repo` | 保存用于检测更新的 GitHub `owner/repo` 至 `~/.app-services-manager-mcp/settings.json` |
| `GET /api/middleware`（`?projectRoot=`、`?refresh=1`） | 按需探测本机中间件 TCP 连通性（8 秒缓存；`refresh=1` 强制刷新），不含任何密钥字段 |
| `GET /api/mcp/clients` | 探测 Cursor（`~/.cursor/mcp.json`）与 Claude Code（`~/.claude.json`）MCP 配置，返回是否已接入、其他服务名与将写入的 serve 命令 |
| `POST /api/mcp/clients/install` | `{ "client": "cursor" \| "claude-code" }`：备份后增量合并 `app-services-manager`，不覆盖其他 MCP 服务 |
| `GET /api/settings` | 读取应用设置 `{ stopDaemonOnUiClose, updateRepo?, queueConcurrency, queueMaxSize }`（`stopDaemonOnUiClose` 默认 `false`，队列默认并发 2 / 容量 32） |
| `POST /api/settings` | 合并保存应用设置（含 `queueConcurrency` 1~16、`queueMaxSize` 1~200）至 `<stateDir>/settings.json`，不影响其他字段 |
| `GET /api/queue` | 任务队列快照（配置、CPU 核数、建议并发、运行中/排队中/最近完成） |
| `POST /api/queue/pause` | `{ paused: boolean }` 暂停或恢复调度（不持久化；运行中任务不受影响） |
| `POST /api/queue/:id/cancel` | 取消一个排队中的任务 |
| `POST /api/queue/cancel-all` | 取消全部排队中的任务 |
| `POST /api/queue/clear` | 清空最近完成记录 |
| `GET /api/overrides` | 读取单服务 UI 参数覆盖（`projectRoot` + `serviceName`） |
| `PUT /api/overrides` | 保存覆盖到 `<stateDir>/service-overrides.json`；运行中不重启，返回 `pendingRestart` |
| `DELETE /api/overrides` | 清除覆盖、恢复 yaml/IDEA/默认 |
| `GET /api/launch-groups` | 列出 YAML + UI 启动组 |
| `POST /api/launch-groups` | 新建 UI 启动组（保存前环检测） |
| `PUT /api/launch-groups/:id` | 更新 UI 启动组 |
| `DELETE /api/launch-groups/:id` | 删除 UI 启动组（YAML 组只读） |
| `POST /api/launch-groups/:id/start` | 拓扑序启动 |
| `POST /api/launch-groups/:id/stop` | 逆序停止 |
| `GET /api/ports/diagnose` | 诊断端口占用者（`port` 或 `projectRoot`+`serviceName`） |
| `POST /api/ports/release` | `{ pid, confirm: true, startAfter? }` 显式确认后终止占用进程并等待端口释放 |
| `POST /api/shutdown`（兼容 `POST /shutdown`） | 停止所有受管服务并退出 Daemon；同时接受 `application/json` 与 `text/plain` 请求体（支持 `navigator.sendBeacon`） |
| `GET /api/system-logs` | 查询软件运行日志（支持 `source` / `level` / `keyword` / `limit`），返回 ERROR 计数与磁盘统计（`bytes` / `files`） |
| `GET /api/system-logs/agent-calls` | 查询 Agent/MCP 工具调用审计记录（支持 `tool` / `status=ok\|error` / `keyword` / `limit`），返回 `total` / `errors` / `avgDurationMs` 统计 |
| `GET /api/system-logs/stream` | SSE 实时推送 `system_log` 与 `agent_call` 事件 |
| `GET /api/system-logs/download?kind=system\|agent` | 下载完整系统日志或调用记录 JSONL（附件下载） |
| `POST /api/system-logs/clear` | 清空日志，`{ "kind": "system" \| "agent" \| "all" }` |
| `POST /api/system-logs/report` | UI / Tauri / MCP 上报结构化日志 `{ source, level, event, message, stack?, meta? }` |
| `POST /api/system-logs/agent-call` | MCP 进程上报一次工具调用审计记录 |
| `GET /api/env`（`?refresh=1`） | 获取本机已探测运行时清单、镜像配置、各项目依赖诊断及安装任务 |
| `POST /api/env/config`（别名 `/api/env/override`） | 保存镜像源预设及全局/项目/服务级 JDK、Maven、Gradle、Node、包管理器版本与 `settings.xml` / `init.gradle` / `.npmrc` 等专属依赖配置 |
| `GET /api/fs/browse?path=...&mode=file\|dir&ext=...` | 浏览本机目录或按扩展名筛选配置文件（用于导入项目及选择 `settings.xml` / `init.gradle` / `.npmrc`） |
| `GET /api/languages` | 返回当前注册的所有语言适配器元数据（`id`、`displayName`、`kind`、`capabilities`、`dependencyConfigFields`） |
| `POST /api/env/install` | 触发一键托管安装（`{ "kind": "jdk" \| "maven" \| "node", "version": "..." }`） |
| `GET /api/env/install-jobs` | 查询当前及历史运行环境安装任务进度 |
| `GET /api/services/:id/debug/status` | 查看指定 Java 服务的 Arthas MCP 附着状态与端口 |
| `POST /api/services/:id/debug/attach` / `detach` / `exec` | 按需附着、断开或执行精选 Arthas MCP 诊断动作 |
| `POST /api/services/:id/compile` | 触发 Java 混合快速增量编译并返回结构化诊断与编译类列表 |
| `POST /api/services/:id/hot-reload` | 触发增量编译 + JDWP / Arthas `retransform` 双路径热发布 |

---

## 快速开始

### 1. 安装与构建

需要 Node.js >= 20：

```bash
npm install
npm run build
npm test
```

### 2. 启动可视化桌面端（macOS / Windows / Linux）

```bash
# 自动启动常驻 Daemon 并以独立桌面窗口打开控制台
node dist/cli.js ui
```

也可直接在浏览器访问 `http://127.0.0.1:47891/`。

Linux 下 `asm-mcp ui` 优先使用 Chrome / Chromium / Edge / Brave 的 `--app` 独立窗口模式（同时在 PATH 与 `/usr/bin`、`/opt/google/chrome`、`/snap/bin` 中查找），否则回退 `xdg-open`；在无图形界面的服务器 / SSH / 容器中（未设置 `DISPLAY` / `WAYLAND_DISPLAY`）不会崩溃，而是直接打印控制台 URL，可通过浏览器或 SSH 端口转发访问。

### 3. 在 Cursor 中配置 MCP

推荐在桌面端「设置 → 通用」对 Cursor 执行一键接入（探测现有配置、备份后增量合并）。也可手动编辑用户级 `~/.cursor/mcp.json`；无需硬编码 `--project`（会自动读取桌面端已导入的所有项目）：

```json
{
  "mcpServers": {
    "app-services-manager": {
      "command": "node",
      "args": [
        "D:\\project\\app-services-manager-mcp\\dist\\cli.js",
        "serve"
      ]
    }
  }
}
```

### 4. 在 Claude Code 中配置 MCP

推荐在桌面端「设置 → 通用」对 Claude Code 一键接入（写入 `~/.claude.json` 的 `mcpServers`，不覆盖其他字段）。也可使用 CLI：

```bash
claude mcp add app-services-manager -- node /path/to/app-services-manager-mcp/dist/cli.js serve
```

---

## macOS / Windows / Linux 原生桌面端构建 & 自动发版

`desktop/` 目录提供了 **Tauri v2** 原生桌面壳，复用了系统原生 WebView（macOS WKWebView / Windows WebView2），并将编译后的 `dist/` 一并作为桌面端资源打包。

### 本地构建

前置要求：Node.js >= 20、Rust 工具链（`rustup`）；macOS 需安装 Xcode Command Line Tools，Windows 需安装 MSVC Build Tools 与 WebView2，Linux 需安装 WebKitGTK 等构建依赖（见下文）。

```bash
# 1. 在根目录构建 CLI / Daemon 与桌面 UI 静态资源
npm install
npm run build

# 2. 进入 desktop 构建当前系统对应的安装包
#    - macOS: 生成 .dmg 与 .app
#    - Windows: 生成 NSIS (.exe) 与 .msi
#    - Linux: 生成 .deb、.rpm 与 .AppImage
cd desktop
npm install
npm run build   # 等价于 npx tauri build；也可在根目录执行 npm run desktop:build
```

### Linux 本地打包与安装运行

前置要求（Debian / Ubuntu）：

```bash
sudo apt-get update
sudo apt-get install -y libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev \
  libgtk-3-dev patchelf rpm file build-essential curl
```

运行依赖：Node.js >= 20（`.deb` 中声明为 `Recommends: nodejs`；也可使用 nvm / fnm / volta 安装的 Node，或桌面端「运行环境」中托管安装的 Node）。

```bash
# 在根目录一键构建（先构建 dist/，其中包含内置的生产依赖 dist/node_modules）
npm install
npm run desktop:build:linux            # 生成 .deb 与 .rpm
npm run desktop:build:linux:appimage   # 生成 .AppImage
# 或 npm run desktop:build              # 当前平台全部目标（Linux 下为 .deb + .rpm + .AppImage）

# 产物位置
#   desktop/src-tauri/target/release/app-services-manager-mcp-desktop                 独立可执行文件
#   desktop/src-tauri/target/release/bundle/deb/App Services Manager MCP_<ver>_amd64.deb
#   desktop/src-tauri/target/release/bundle/rpm/App Services Manager MCP-<ver>-1.x86_64.rpm
#   desktop/src-tauri/target/release/bundle/appimage/App Services Manager MCP_<ver>_amd64.AppImage

# 安装与运行
sudo apt install "./desktop/src-tauri/target/release/bundle/deb/App Services Manager MCP_0.2.0_amd64.deb"
app-services-manager-mcp-desktop                 # 或从应用菜单启动「App Services Manager MCP」

sudo rpm -i "./desktop/src-tauri/target/release/bundle/rpm/App Services Manager MCP-0.2.0-1.x86_64.rpm"

chmod +x "./desktop/src-tauri/target/release/bundle/appimage/App Services Manager MCP_0.2.0_amd64.AppImage"
"./desktop/src-tauri/target/release/bundle/appimage/App Services Manager MCP_0.2.0_amd64.AppImage"

# 查看安装包内容（确认 dist/cli.js、dist/ui/public 与 dist/node_modules 已打包）
dpkg-deb --info "./desktop/src-tauri/target/release/bundle/deb/App Services Manager MCP_0.2.0_amd64.deb"
dpkg-deb --contents "./desktop/src-tauri/target/release/bundle/deb/App Services Manager MCP_0.2.0_amd64.deb"

# 无桌面环境的 Linux 服务器：直接使用 CLI
node dist/cli.js daemon      # 后台守护进程
node dist/cli.js ui          # 无 DISPLAY 时打印控制台 URL
curl http://127.0.0.1:47891/api/health
```

状态目录：默认为 `$HOME/.app-services-manager-mcp`（若新目录不存在而旧目录 `$HOME/.spring-mcp` 存在，则继续使用旧目录），可通过 `APP_SERVICES_MCP_STATE_DIR`（或旧版 `SPRING_MCP_STATE_DIR`）覆盖；可通过 `APP_SERVICES_MCP_NODE`（或旧版 `SPRING_MCP_NODE`）指定桌面壳启动 Daemon 所用的 Node 可执行文件。

### 版本同步与 GitHub Actions 自动发版

```bash
# 升级版本号并同步到 package.json / desktop/package.json / tauri.conf.json / Cargo.toml
npm run version:bump -- 0.3.0

# 仅校验/同步当前 package.json 版本号
npm run version:sync

# 推送标签触发 .github/workflows/release-desktop.yml 自动构建 macOS (arm64 + x64)、Windows (x64) 与 Linux (x64: .deb / .rpm / .AppImage) 安装包
git tag v0.3.0
git push origin v0.3.0
```

---

## 可选项目配置：`.app-services-mcp.yaml`（兼容旧版 `.spring-mcp.yaml`）

优先级顺序：**`.app-services-mcp.yaml`（若不存在则回退读取旧版 `.spring-mcp.yaml` / `.spring-mcp.yml`）显式覆盖 > IntelliJ IDEA 运行配置（`.idea`） > `application.yml/.properties` 自动扫描**。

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

## CLI 与环境变量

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

全局安装后可直接使用命令 `app-services-manager-mcp` 或简写 `asm-mcp`（旧命令 `spring-mcp` 仍作为兼容别名保留）。

环境变量（优先读取 `APP_SERVICES_MCP_*`，旧版 `SPRING_MCP_*` 仍然兼容）：
- `APP_SERVICES_MCP_PROJECTS`：默认项目根目录列表（逗号或分号分隔）
- `APP_SERVICES_MCP_DAEMON_PORT`：Daemon 监听端口（默认 `47891`）
- `APP_SERVICES_MCP_STATE_DIR`：状态与日志目录，日志文件位于 `<stateDir>/logs/`。默认 `~/.app-services-manager-mcp`；若新目录尚不存在而旧目录 `~/.spring-mcp` 存在，则自动继续使用旧目录，已有项目与设置无需迁移
- `APP_SERVICES_MCP_UPDATE_REPO`：用于检查更新的 GitHub 仓库（格式 `owner/repo`，亦可在桌面端版本页配置）
- `APP_SERVICES_MCP_CLIENT`：可选，覆盖 Agent 调用记录中的调用方名称（默认取 MCP 客户端的 clientInfo）
- `APP_SERVICES_MCP_NODE`：可选，指定 Tauri 桌面壳启动 Daemon 所用的 Node 可执行文件
