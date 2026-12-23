# Changelog

All notable changes to **app-services-manager-mcp** are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.11.1] - 2026-12-23

- Maven 直接启动 Java 服务时，普通和 Manifest 类路径均优先使用同一构建中坐标匹配的模块编译输出，缺少输出时沿用 Maven 解析的 JAR。
- 关闭主窗口时退出桌面端并移除托盘图标。默认保留 Daemon 和运行中的服务；开启「关闭界面时停止服务」后随桌面端停止。
- Windows 通知区域使用蓝绿色品牌彩图，便于识别应用。
- 启动页关闭按钮采用与主窗口一致的透明样式，保留悬停、按下和键盘焦点反馈。
- 标签构建允许发布成功生成的非空安装包，并保留失败平台的检查状态。没有有效安装包、普通分支或已取消的构建跳过发布，AppImage 构建失败后跳过其残留文件。

## [0.11.0] - 2026-12-23

- 服务列表支持勾选可见行并批量启动、停止或重启，按项目与服务定位并报告跳过或失败的结果。
- 系统日志及 Agent 记录可直接关闭，依赖与编译提示条的按钮支持间距和换行。
- 修复 Windows 多字节输出跨分片和常见中文代码页乱码，合并连续日志的磁盘追加，保留原有全量构建命令。

## [0.10.0] - 2026-12-23

- Daemon 分别报告进程运行状态、就绪证据与监听 PID 归属。启动组展示成员等待进度，超时记录失败，并返回中间件告警。
- MCP 变更操作返回统一目标标识与 `opId` 回执，支持关联失败摘要及按游标读取脱敏日志。四态任务队列支持安全取消与重复变更请求去重。
- 桌面端展示服务就绪状态与启动组等待进度，可从操作回执跳转并筛选对应日志，查看任务状态。

## [0.9.0] - 2026-12-22

v0.9.0 补齐全技术栈「从 0 到运行」依赖安装与全量编译能力，重构桌面端 38px 一体化标题栏、单一侧栏与整页通用 MCP 接入中心，并重点修复 Java Classpath 排序、服务发现误识别与 Windows 稳定性问题。

### Added
- **全技术栈依赖安装与全量编译**：新增 `src/runtime/projectBuilder.ts` 与项目就绪检测；新增 4 个安装/构建 HTTP 接口及 `install_dependencies` / `build_project` / `build_service` 三个 MCP 工具（总计 19 个），接入任务队列并发控制与任务取消信号；桌面端新增顶部就绪横幅、单服务快捷操作胶囊、详情抽屉分层构建操作、任务队列徽标/取消以及底部日志抽屉自动聚焦与完成状态徽标。
- **整页通用 MCP 接入中心**：覆盖 Cursor、Claude Code、Claude Desktop、Codex CLI（TOML 无损合并）、VS Code、Windsurf、Cline 7 大主流客户端，并新增 Pi / 通用客户端独立字段复制、自定义路径 JSON/TOML 备份与无损合并（`POST /api/mcp/clients/custom`）及真实 `stdio` 握手自检（`POST /api/mcp/selftest`）。

### Changed
- **38px 一体化自定义标题栏与单一 220px 侧边栏**：Tauri 桌面端切换无边框自定义标题栏（38px，集成拖拽、窗口控制与主题/MCP/设置入口），移除 48px 左侧图标栏收口为单一 220px 可折叠侧边栏，四套主题皮肤全量适配。
- **统一版本号** `0.9.0`。

### Fixed
- **Java Classpath 依赖树 DFS 排序与致命错误快速失败**：`FastCompiler` 按 Maven `dependency:tree` 深度优先顺序生成类路径（对齐 IDEA 声明顺序），并在启动日志命中致命异常时立即快速失败并清理子进程。
- **服务发现误识别过滤**：过滤 IDEA 临时运行配置与非服务工具类入口，降低误发现。
- **Windows 稳定性加固**：加固 Windows 下进程树终止、任务取消、编码与桌面打包流程。

## [0.8.0] - 2026-12-22

v0.8.0 在 v0.7.1 低内存扫描架构上增加本机中间件状态感知，并移除公开仓库不再需要的 GitHub Token 更新配置。

### Added
- **本地中间件状态感知**：扫描期从 `application*.yml` / `application*.yaml` / `application*.properties`、`docker-compose*` / `compose*`、`.env` / `.env.local` / `.env.development` 提取指向本机的 MySQL、Redis、Nacos、PostgreSQL、RabbitMQ、Kafka、MongoDB 以及 compose 本地端口映射。只落盘 `{ type, name, host, port, sourceFile, serviceName? }`，写入 `project-index.json`；配置文件纳入 mtime 指纹；`unregisterProject` 清理中间件缓存。
- **按需探测**：`GET /api/middleware`（`?projectRoot=`、`?refresh=1`）、MCP `check_middleware_status`、启动服务/启动组前用 `net.createConnection` TCP 探测（单端口 ≤300ms，并发限流）。Nacos 可选附加 HTTP `/nacos/v1/console/health/readiness`。结果内存缓存 8 秒。Daemon **不新增**后台轮询。`GET /api/snapshot` 复用缓存，无缓存且无本机依赖时不阻塞。
- **启动前轻提醒**：`start_service` / `start_launch_group` 发现未启动本机依赖时仍正常启动，返回 `middlewareWarnings`，绝不硬阻断。
- **桌面端超轻量 UI**：状态栏「队列」旁「中间件 2/3」（无依赖隐藏）；未启动时琥珀色 Popover；服务行微徽标；概览 Tab 本地依赖胶囊；6 秒琥珀色 Toast +「查看依赖」。主题 CSS 变量适配 4 套皮肤。

### Changed
- **公开仓库检查更新**：设置 → 版本与更新仅保留当前版本 / 最新版本 / 检查更新 / 前往下载。移除 GitHub Token 输入框与「私有仓库请配置 Token」文案。后端不再读取、写入或透传用户 Token；遗留 `githubToken` 字段忽略并清理。网络异常或 GitHub 403/429 限流提示「检查更新受限或网络异常，请稍后重试或直接打开 Releases 页面查看」。
- **MCP 工具**由 15 个增至 16 个：新增只读 `check_middleware_status`。
- **统一版本号** `0.8.0`。

## [0.7.1] - 2026-12-22

v0.7.1 承接 v0.7.0 首个正式全平台安装包，修复 Windows 重启时序与桌面菜单/右键。

### Fixed
- **Windows 重启时序**：`serviceManager` 子进程 `exit` 监听若 `inst.child` 已换新则忽略迟到 exit，避免把新进程标失败。`restartService` 在 `startService` 返回 `ready: false` 且为端口冲突/暂占或进程早退时，`waitForPortIdle` 后再重试一次。`daemon.test.ts` 为 `DaemonServer` 使用独立临时 `stateDir`，`afterAll` 清理。
- **桌面菜单与右键**：项目右键「全部停止」已有二次确认，`handleProjectBatchAction("stop-all")` 可 `skipConfirm` 跳过再确认；工具栏「全部停止」仍两步。文件→设置保留 `CmdOrCtrl+,`，查看→设置去掉重复 accelerator。

## [0.7.0] - 2026-12-22

### Added
- **项目扫描与 Daemon 解耦**：短命 `fork` 扫描子进程（`scanWorker`，Windows `windowsHide` + 退出时销毁 stdio）完成后把结果写入 `<stateDir>/project-index.json`；`listServices` / `getProjectSummaries` 按发现相关文件 mtime 指纹命中缓存，未失效则不进扫描器。同项目 in-flight 扫描 Promise 去重。扫描深度/文件/模块数早停（默认深度 8、源码 12、文件 2500、模块 200）。
- **聚合快照 API**：`GET /api/snapshot` 一次返回 projects / services / stats / launchGroups / agentActivity / queue；桌面端 `refreshAll` 优先走快照，失败再回退旧接口。
- **RingLogBuffer 懒创建**：列出服务不分配日志环；真正写日志时才创建。`unregisterProject` 清理实例、日志缓冲与 project-index 条目。
- **CLI 按命令动态加载**：`asm-mcp daemon` 不静态导入 MCP Server，避免 Daemon 进程加载 `@modelcontextprotocol/sdk` / `zod`。新增 `asm-mcp scan --project <path>` 一次性扫描入口。
- **系统日志尾部反向读取**：启动时从 `system.jsonl`（及 `.1` / `.2`）文件尾反向读取最近 1000 条 JSONL 水合环形缓冲，读完即 `closeSync`，避免整文件进内存、Windows 句柄泄漏。
- **原生菜单 / 托盘 / 四区骨架**：Tauri `tray-icon` + `image-png`；macOS 使用 `tray-template-32.png`（template），其余平台 `tray-light-32.png`。菜单：文件（导入 CmdOrCtrl+O、刷新 CmdOrCtrl+R、设置 CmdOrCtrl+,、退出 CmdOrCtrl+Q）、服务（启动选中 CmdOrCtrl+Enter、停止、重启、全部启动 CmdOrCtrl+Shift+Enter、全部停止）、启动组（按序启动、全部停止、新建 CmdOrCtrl+N）、查看（服务/启动组/活动与日志 CmdOrCtrl+1/2/3）、帮助（检查更新、关于）。托盘：显示主窗口、全部启动/停止、退出。关闭窗口默认隐藏到托盘，退出才真正停壳。
- **Activity Bar + 整页设置**：左侧 48px 活动栏切换服务 / 启动组 / 活动与日志 / 设置；状态条保留；日志抽屉默认高度 180px，活动与日志视图加高。危险操作（全部停止、移除项目）页面内两步确认。

### Changed
- **sanitizeForLog 递归脱敏**：字符串走 `redactSecretsInText`（含单引号字典与 `credentials`），嵌套对象继续递归，禁止把密钥写进系统/审计/活动摘要。
- **jvmArgs 已是数组禁止二次拆分**：覆盖表单或 yaml 已给出 `string[]` 时只 trim，不再 `tokenizeArgs`，避免 Windows 路径被拆开。
- **stdio MCP 等待终态 + 超时兜底**：工具 handler 等待启动就绪；超时且进程仍存活则状态记 `running`（`ready: false`），死亡则 `failed`；`ready: false` 记 Agent 活动 `error`（「without waiting」除外）。MCP 层另有仍在运行的超时回退。

## [0.6.0] - 2026-12-22

### Added
- **Agent 实时活动条**：Daemon 保留最近 50 条 MCP 事件环形缓冲；`GET /api/agent-activity?limit=50` + SSE `agent_activity` + 轮询。UI 位于状态条与筛选栏之间：空闲且无近期未关闭活动时 0px 隐藏，有活动时 34px 单行（圆角 8px、`var(--bg-card)`、边框、左侧 3px 状态色）。左摘要 12px 省略；右「查看日志 / 报错」切日志 Tab，近期 10 条 +「查看完整审计」，`×` 手动收起。4 套皮肤使用 `--agent-bar-*` CSS 变量。入参与摘要脱敏，不暴露 env / token / 密码。
- **Python 语言适配器**：识别 `pyproject.toml` / `requirements.txt` / `manage.py` 与 FastAPI / Flask / Django；运行时探测 `uv.lock`+`uv` > `.venv`/`venv` > poetry > `python3`/`python`。接入端口、日志、健康检查、参数覆盖与启动组。服务行 PYTHON / UV 琥珀浅底徽标。
- **Go 语言适配器**：识别 `go.mod`、`cmd/*` 各服务与根 `main.go`，使用 `go run`。服务行 GO 青蓝浅底徽标。
- **设置 / 冷启动探测卡片**：补充 Python（uv / venv / poetry）与 Go 工具链探测。
- **JVM 参数按空白安全拆分**：支持单双引号与按行；覆盖表单 placeholder 提示；含单元测试。Windows 路径在引号内保持完整。

### Changed
- **停止必须清整棵进程树**：POSIX 先杀进程组再兜底子孙 PID；Windows 仍用 `taskkill /T /F`。补测真实父子树清理与端口释放。
- **仅桌面壳退出才 `daemon.stop`**：`isTauriShell()`（`?shell=tauri` / Tauri）窗口关闭由壳层处理；普通浏览器刷新或关标签不再 `pagehide` `sendBeacon("/api/shutdown")`。

### Fixed
- Java / Node 启动、编译与热发布路径保持零回归（Python / Go 跳过 JVM 编译与 JDWP）。

## [0.5.1] - 2026-12-22

v0.5.1 是承接 v0.5.0 全部新特性的**首个正式全平台安装包版本**（v0.5.0 因 Windows 打包测试未通过而未发 Release）。

### Fixed
- **Windows 打包 `npm test`**：`service-overrides.json` 断言改为解析 JSON 后比对 `projectRoot`（Windows 下 `JSON.stringify` 会把 `\` 转义成 `\\`，原始 `toContain(path.resolve(...))` 误报）。
- **增强 Windows 下 `restart_service` 端口释放等待与诊断日志**：restart 失败时打印 `message` 与 `recentErrorLogs`；对受管进程退出后的端口残留先 `waitForPortIdle` 再启动。`lastPid` 仅用于短暂等待，**绝不用作 `killProcessTree` 目标**，也不能绕过 `external_running` 去杀外部进程。
- **Windows 测试 `afterAll` `fs.rm` `EBUSY`**：`Daemon.stop()` 结束仍存活的受管子进程并等待端口空闲；`mcp.test.ts` 使用隔离 `stateDir`，Windows 上 `fs.rm` 带 `maxRetries` / `retryDelay`，失败仍抛出以便暴露进程泄漏。

## [0.5.0] - 2026-12-21

### Added
- **单服务可视化参数覆盖**：覆盖项持久化到 `<stateDir>/service-overrides.json`（按 projectRoot + serviceName 隔离），绝不改写用户仓库 `.idea` / `.run`。字段：port、profile/script、jvmArgs、programArgs、env。优先级：界面覆盖 > `.app-services-mcp.yaml` > IDEA Run Configuration > 默认。运行中保存不自动重启，返回 `pendingRestart`，UI 展示「重启后生效」+「立即重启」。环境变量值不写入系统/审计日志。详情抽屉拆「概览 / 参数覆盖」Tab，「已覆盖」蓝底徽标，「保存覆盖」+ 页面内两步「恢复默认」。
- **启动组 Launch Groups 与 dependsOn**：兼容读取 yaml `groups`；UI 增改删写入 `<stateDir>/groups.json`。保存前/启动前 DAG 环检测（返回 `A -> B -> A`）。拓扑序启动、逆序停止，等待上游就绪；失败短路返回 started/failed/skipped。服务行琥珀色「等待依赖 · &lt;服务名&gt;」。MCP：`list_launch_groups`、`start_launch_group`、`stop_launch_group`。侧栏可折叠启动组 + 主区按序启动/全部停止。
- **端口冲突诊断与一键释放**：跨平台诊断 pid/processName/commandLine/canKill/denyReason。白名单保护 Daemon、桌面壳、PID 0/1/4、systemd/init/launchd/csrss/lsass 等及非当前用户。释放需 `confirm=true` 且 pid 匹配，并等待端口真正空闲。MCP 启动默认不杀外部进程，返回结构化 `portConflict`。UI：「端口被占」徽标、冲突诊断条、「释放端口 / 释放并启动」两步确认。

## [0.4.0] - 2026-12-21

### Added
- **界面瘦身与冷启动引导**：侧栏固定 224px；顶栏 44px 收口（外观/插件/环境/版本进入左侧「设置」5 Tab：通用、运行环境、外观、插件、版本）；原 6 张 KPI 卡压成 36px 状态条；服务行高度 52–58px，`envWarnings` 与任务队列徽标必显，不随紧凑布局隐藏；右侧 380px 服务详情抽屉承载完整操作；日志抽屉可拖高，支持最多 5 个服务 Tab（LRU 淘汰、独立筛选与实时流），并增加系统日志 / Agent 调用 Tab；空项目展示 3 步引导（检测运行环境 → 导入首个项目 → 一键接入 Cursor / Claude Code）。
- **MCP 一键无损接入 Cursor 与 Claude Code**：`GET /api/mcp/clients` 探测 `~/.cursor/mcp.json` 与 `~/.claude.json`；`POST /api/mcp/clients/install` 写入前备份（`*.bak.<时间戳毫秒>`，同名追加序号），并增量合并 `app-services-manager` 条目（保留 `env` 等额外字段），不覆盖其他 MCP 服务。配置根节点非对象时拒绝写入。新增 `src/runtime/mcpClientConfig.ts` 与 `tests/mcpClientConfig.test.ts`。
- **主题色全量走 CSS 变量**：组件样式禁止写死暗色 hex，衍生色使用 `color-mix` 跟随当前皮肤。

### Fixed
- **Tauri splash 跳转控制台后 F5 误停 Daemon**：从 `desktop/splash` 切入 `http://127.0.0.1:<port>/?shell=tauri`；`isTauriShell()` 识别 query / `sessionStorage.asm_shell` / `__TAURI__`，桌面端不再注册 `pagehide` `sendBeacon`。
- **多服务日志 Tab 未实现**：`#logServiceTabs` 现由前端维护（最多 5 个，超出淘汰最久未激活；点击切换流与筛选；`×` 关闭单个 Tab）。
- **MCP 一键写入边界**：解析结果不是纯对象时不覆盖原文件；增量更新保留用户额外字段；备份文件名含毫秒，同秒连续写入追加序号。

## [0.3.8] - 2026-12-21

### Added
- **桌面端内置暗色 Loading / 失败诊断页**：Tauri 壳层改为打包 `desktop/splash`（`frontendDist: ../splash`），窗口立即 `visible: true` 显示暗色启动页，不再闪出 WebView2 `ERR_CONNECTION_REFUSED`。启动阶段展示「检测环境 / 等待旧服务释放 / 启动 Daemon / 校验就绪」；失败时提供可折叠诊断（Node / CLI / 端口 / `daemon-bootstrap.log` 尾部）以及「重试启动」「打开日志目录」。

### Fixed
- **关闭后立刻重开撞上正在退出的旧 Daemon**：`POST /api/shutdown` 立即置 `shuttingDown`；`GET /api/health` 与 `GET /ping` 在关闭过程中返回 HTTP `503`（`{ ok: false, shuttingDown: true, pid, version }`）。桌面壳用 HTTP 健康检查代替纯 TCP 探测：503、版本不一致或无法解析时等待端口释放（最长约 5 秒，仍占用则按 `daemon.json` PID 强杀）再拉起当前安装包 Daemon，并轮询直到 `/api/health` 返回 200。
- **Tauri WebView 误停服**：`pagehide` + `sendBeacon("/api/shutdown")` 仅在普通浏览器 / `asm-mcp ui` 注册；桌面端窗口关闭停服由壳层 `handle_ui_close` 负责，并等待端口真正释放。

## [0.3.7] - 2026-12-21

### Fixed
- **Windows NSIS 覆盖安装写 dist 失败**：v0.3.6 安装时报 `Error opening file for writing: ...\Temp\nssXXXX.tmp\_up_\_up_\dist\cli.d.ts`。根因有两层：① `NSIS_HOOK_PREINSTALL` 使用 `SetOutPath $PLUGINSDIR` 后未恢复 `$INSTDIR`，Tauri 随后 `File /oname=_up_\_up_\dist\...` 写到临时目录且父目录未创建；② 旧 Daemon 以独立 `node.exe` 占用已安装的 `dist`（关闭桌面壳不会带走它），覆盖 `cli.js` 等文件会被锁。安装解包前现在会 `POST /api/shutdown`、结束 47891 端口占用进程、`daemon.json`/`state.json` PID 进程树、桌面壳，以及命令行命中本产品 `dist\cli.js` / `_up_\_up_\dist` 的 `node.exe`，并等待文件解锁。钩子改为 `File /oname=$PLUGINSDIR\preinstall.ps1`，结束时 `SetOutPath $INSTDIR`。
- **安装包资源路径与多余声明文件**：`bundle.resources` 从 `../../dist`（Tauri 会打成 `_up_/_up_/dist`）改为打包 `bundled-dist` → `dist/`；`prepare-desktop-resources.mjs` 排除 `*.d.ts` 与 `*.js.map`（运行时不需要 `cli.d.ts`）。

## [0.3.6] - 2026-12-21

### Fixed
- **java -cp 排除 test 依赖并拆掉冲突 logging 绑定**：`dependency:build-classpath` 改为 `-DincludeScope=runtime`；启动前从 classpath 去掉 junit/mockito 等测试 jar，以及 `slf4j-log4j12` 与 `log4j-over-slf4j` / `logback-classic` 并存导致的 SLF4J 委托环（进程会立刻退出）。
- **Windows Release `npm test` restart / external_running**：就绪探测不再把旧进程占用端口的 health 算作新进程就绪；`running` 但 PID 已消失时回落到 stopped；Windows 上 `waitForPortIdle` 延长到 8s 并在端口未释放时再杀一次进程树。

## [0.3.5] - 2026-12-21

### Added
- **安装与启动时自动换新 Daemon**：桌面壳 `ensure_daemon_running()` 在端口可达时 `GET /api/health` 比对版本；不一致或无法解析则 `POST /api/shutdown`，轮询最多约 5 秒，仍不退出则按 `daemon.json` / `state.json` 的 PID 兜底终止，再拉起当前安装包自带 `dist/cli.js`。日志事件 `tauri.daemon_upgraded` 记录 `fromVersion -> toVersion`。
- **Windows NSIS 安装前停 Daemon / 卸旧版**：`NSIS_HOOK_PREINSTALL` 优雅停止 Daemon、关闭旧桌面壳（含早期 `spring-boot-mcp-desktop.exe`），并对 App Services Manager MCP / Spring Boot MCP 卸载项执行 `/S` 静默卸载；**不删除** `%USERPROFILE%\.app-services-manager-mcp`。固定 WiX `upgradeCode` 与 NSIS `installMode: currentUser`。
- **私有仓库 GitHub Token 检查更新**：Token 优先级 `settings.json githubToken` → `APP_SERVICES_MCP_GITHUB_TOKEN` → `GITHUB_TOKEN`，带 `Authorization: Bearer`。API/日志只返回 `hasToken`。新增 `POST /api/version/token` 持久化或清除 Token。无 Token 且 GitHub 404 提示改为说明仓库可能未发 Release 或为私有仓库。`updateAvailable` 时左下角版本号旁显示升级徽标。
- **java -cp 首次未编译自动补编译**：启动前检查 `target/classes` 与 `mainClass` 对应 `.class`，缺失则自动编译该模块（尊重 `-s settings.xml` / `-Dmaven.repo.local`），失败返回明确错误。
- **导入/移除刷新缓存**：`importProject()` 在 `listServices` 前删除 `discoveryCache`；`unregisterProject()` 同步清理 `discoveryCache` 与 FastCompiler classpath 磁盘缓存。
- **插件配置表单样式**：输入框 100% 宽度、数字框约 104px、表单间距 12px，保存按钮右边缘与启用开关齐平。
- **内置插件版本跟随主版本**：`src/plugins/builtins/*.ts` 不再硬编码 `0.2.0`，统一使用 `APP_VERSION`（`scripts/sync-version.mjs` 同步 fallback）。

### Fixed
- **Node 预检兼容扁平安装目录**：`nodeHome` 下无 `bin/node` 时回退已探测到的 `nodeBin`（nvm-windows 等布局）。
- **Daemon 低内存占用优化**（随 0.3.4 之后合入 main，本版本一并发布）：
  - Java 扫描剪枝：IDEA Run Config 已有 `mainClass` 时跳过源码扫描；否则 `findSpringBootMainClass()` 优先 `*Application` / `*Bootstrap` / `*Main` / `*Starter` 浅层查找。
  - `.idea/workspace.xml` 仅截取 `<component name="RunManager">` 片段再解析。
  - 桌面端与 CLI 拉起 Daemon 的 Node 进程增加 `--max-old-space-size=128`；UI 内存卡片 hover/副标题展示 `heapUsedMB`。

## [0.3.4] - 2026-12-20

### Added
- **任务队列与编译/启动负载控制**：
  - 新增 `TaskQueue`（`src/runtime/taskQueue.ts`）：桌面端与 MCP 的 `start` / `restart` / `compile` / `hot_reload` 进入同一全局队列；可配置同时执行数（默认 2，1~16）与等待队列容量（默认 32，1~200），持久化于 `<stateDir>/settings.json`。
  - 同一服务的重任务串行执行；支持暂停调度、取消排队、清空最近记录。队列满返回 HTTP 429，取消排队中的调用返回 409。
  - 新增 API：`GET /api/queue`、`POST /api/queue/pause`、`POST /api/queue/:id/cancel`、`POST /api/queue/cancel-all`、`POST /api/queue/clear`；SSE 事件 `queue_update`。
  - 桌面端顶栏/侧边栏「任务队列」面板可配置并发与容量，展示运行/排队/最近完成，并提供项目「全部启动」（走队列）与「全部停止」。
  - MCP 新增 `list_task_queue`、`cancel_queued_task`（共 12 个标准工具）。
  - 新增跨平台测试 `tests/taskQueue.test.ts`。

### Fixed
- **Windows Release `npm test` Manifest 折行断言**：`MANIFEST.MF` 按 72 字节折行时 Windows 的 `file:///D:/.../foo.jar` 会被拆成 `foo.ja` + 续行 ` r`，测例改为按 JAR 规范拼接后续行后再断言；修复 v0.3.3 Windows job 失败导致未发安装包。

## [0.3.3] - 2026-12-20

### Added
- **无 `spring-boot-maven-plugin` 时的 `java -cp` / Manifest 启动**：
  - 解析 IDEA `.run/*.run.xml` 中的 `ALTERNATIVE_JRE_PATH` 与 `SHORTEN_COMMAND_LINE`。
  - 检测当前模块及其父 POM 是否声明 `spring-boot-maven-plugin`；缺失且已知 `mainClass` 时改为 `java` 直接启动，复用 FastCompiler classpath 缓存（`dependency:build-classpath` + `target/classes`），尊重 `-s settings.xml` / `-Dmaven.repo.local`。
  - Windows 或 `SHORTEN_COMMAND_LINE=MANIFEST` 时生成临时 Manifest classpath JAR，规避 Windows 8191 字符上限。

### Fixed
- **Windows 停止后端口未释放导致 restart / CI 失败**：`taskkill` 后等待监听端口真正空闲，避免新进程 `EADDRINUSE` 却把旧进程的 health 当成就绪（`tests/daemon.test.ts` 在 Windows Release 上 `pid === undefined` / `external_running` 误判为 `running`）。
- **v0.3.2 Release 未产出安装包**：Windows job 在 `npm test` 失败，macOS/Linux 包未发布。本版本一并修复后重新打 tag。

## [0.3.1] - 2026-12-20

### Fixed
- **Windows 桌面端首次启动修复**：解决安装后打开直接显示 `127.0.0.1 拒绝连接 (ERR_CONNECTION_REFUSED)` 的问题。
  - 修复 Tauri WebView2 与后台 Daemon 的启动竞态：窗口启动时先隐藏，待 Daemon 监听就绪后再显式导航并显示窗口。
  - 补全 Windows 下的 Node.js 自动探测路径（`PATH`、`nvm-windows` `NVM_SYMLINK`/`NVM_HOME`/`nvm4w`、`Program Files\nodejs`、Volta、fnm、Scoop 与托管目录）。
  - 剥离 Windows `\\?\` 扩展路径前缀并采用逐段 `.join()` 查找打包内的 `dist/cli.js`。
  - 打包 `dist/` 时自动生成 `dist/package.json`（`"type": "module"`），修复 Node.js 20（`< 22.12`）下的 ESM 启动报错。
  - 将 Daemon 启动输出落盘到 `<stateDir>/system-logs/daemon-bootstrap.log`，延长等待至 12s 并检测进程早退，启动失败时展示中文诊断页替代裸浏览器错误页。

## [0.3.0] - 2026-12-20

- **软件皮肤与界面样式配置化管理（TODO #10）**：
  - 新增 `ThemeManager`（`src/runtime/themeManager.ts`）与皮肤类型定义（`src/types.ts`），内置 4 套皮肤预设（`dark-default` 深邃暗黑、`light-clean` 清爽亮白、`nord-slate` 北欧灰蓝、`midnight-emerald` 极夜翠绿），持久化至 `<stateDir>/theme.json`，并内置严格的 CSS 颜色安全校验、字体净化与字号/圆角范围限幅。
  - Daemon 新增 `GET /api/theme`、`POST /api/theme`、`POST /api/theme/import` 与 `POST /api/theme/reset` 接口。
  - 桌面端升级全量 CSS 变量与 `data-color-scheme="dark" | "light"` 双色模式适配（含日志面板与 Linux WebKitGTK `<select>` 清晰可读），顶栏新增「外观」按钮与「外观与皮肤」弹窗，支持预设切换、实时样式微调、JSON 导入导出、恢复默认以及 `localStorage` 首屏无闪烁预渲染；新增跨平台测试 `tests/themeManager.test.ts`。

- **功能插件化架构（TODO #9）**：
  - 新增轻量级零依赖插件核心 `src/plugins/types.ts` 与 `src/plugins/pluginManager.ts`，支持 `AppPlugin` / `PluginContext` 自动 disposer 清理、生命周期钩子（`beforeServiceStart` / `afterServiceStart` / `serviceReady` / `serviceStop` / `logError`）、动态 MCP 工具同步、状态与配置持久化（`<stateDir>/plugins.json`）以及基于 `pathToFileURL` 的外部 `.mjs/.js` 插件跨平台错误隔离加载。
  - 将核心内置能力封装为 3 个内置插件（`builtin-java`、`builtin-frontend`、`builtin-java-devtools`），并提供 `createDefaultPluginManager` 工厂方法，保持 100% 向后兼容。
  - 接入 `ServiceManager`、`McpServer`（启用/禁用插件实时同步动态 MCP 工具）与 `DaemonServer`（新增 `GET /api/plugins`、`POST /api/plugins/:id/toggle`、`POST /api/plugins/:id/config`、`POST /api/plugins/reload`）。
  - 桌面端顶栏新增「插件」按钮与「插件管理」弹窗，支持查看内置/外部插件状态、能力计数、开关切换、配置表单保存与重新扫描插件目录；新增中文开发指南 `docs/PLUGIN_GUIDE.md` 与跨平台单元测试 `tests/pluginManager.test.ts`。

### Changed
- **项目更名与多语言定位（`spring-boot-mcp` → `app-services-manager-mcp`）**：
  - 软件定位调整为**面向 AI Agent 的多语言本地应用服务管理 MCP Server + 低内存跨平台桌面控制台**；Spring Boot 与前端是首批内置服务适配器，Python / Go 等语言在后续规划中。
  - 包名：`package.json` → `app-services-manager-mcp`，新增可执行命令 `app-services-manager-mcp` 与 `asm-mcp`，保留 `spring-mcp` 作为兼容别名；`desktop/package.json` 与 Cargo 包名 → `app-services-manager-mcp-desktop`。
  - Tauri：`productName` → `App Services Manager MCP`，`identifier` → `com.appservices.manager.mcp`，窗口标题 → `App Services Manager MCP — 多语言本地服务控制台`，并更新打包描述。
  - MCP Server 名称 → `app-services-manager-mcp`，工具描述改为面向本地应用服务（Java/Spring Boot、前端及后续语言）；CLI 帮助、日志前缀（`[asm-mcp]`）与桌面 UI 品牌（`ASM` / App Services Manager）同步更新，「复制 MCP 配置」中的服务键改为 `app-services-manager`。
  - 状态目录默认 `~/.app-services-manager-mcp`；若新目录不存在而 `~/.spring-mcp` 存在则继续使用旧目录。新增 `APP_SERVICES_MCP_*` 环境变量（`STATE_DIR` / `DAEMON_PORT` / `PROJECTS` / `UPDATE_REPO` / `CLIENT` / `NODE`），旧版 `SPRING_MCP_*` 继续兼容（Node 与 Tauri 壳均支持）。
  - 项目配置文件优先读取 `.app-services-mcp.yaml` / `.app-services-mcp.yml`，不存在时回退 `.spring-mcp.yaml` / `.spring-mcp.yml`。
  - GitHub Actions 工作流名称与产物名称改为 `app-services-manager-mcp`。
  - 仓库目录名 `spring-boot-mcp` 保持不变。
  - `package.json` 新增 `repository` 指向 `https://github.com/FORyc/app-services-manager-mcp`；未配置自定义更新仓库时，更新检查默认使用 `FORyc/app-services-manager-mcp`。

### Added
- **项目语言接入流程标准化**（`src/languages/`）：
  - 新增标准 `LanguageAdapter` 接口与 `LanguageAdapterRegistry` 注册表，统一抽象项目发现、环境探测、依赖配置注入、启停/就绪/健康检查与日志异常解析六大生命周期能力。
  - 内置 `JavaLanguageAdapter` 与 `FrontendLanguageAdapter`，并将其接入 `scanner.ts`、`ServiceManager` 与 Daemon `GET /api/languages`（100% 向后兼容现有行为）。
  - 新增中文接入指南 `docs/LANGUAGE_ADAPTER_GUIDE.md`、`templates/language-adapter/` 模板与 `npm run scaffold:language` 脚手架脚本。
- **按项目自定义依赖脚手架版本与专属依赖配置文件**：
  - 扩展 `RuntimeOverride` / `env-config.json`，新增版本化选择（`jdkVersion` / `mavenVersion` / `gradleVersion` / `nodeVersion` / `packageManager` / `packageManagerBin`）与专属依赖配置文件（`mavenSettingsPath`、`mavenLocalRepo`、`gradleInitScript`、`gradleUserHome`、`npmrcPath`），支持相对项目根目录路径与启动前存在性预检。
  - 在 `ServiceManager`（启动与 `buildUpstream`）及 `FastCompiler`（`dependency:build-classpath`、`mvnd`/`mvn` 编译、Gradle `compileJava`）全链路注入 `-s`、`-Dmaven.repo.local`、`--init-script`、`GRADLE_USER_HOME` 与 `NPM_CONFIG_USERCONFIG`；并将 `settings.xml` 内容哈希与本地仓库路径纳入 classpath 缓存指纹以自动失效重建。
  - 扩展 `GET /api/fs/browse` 支持 `mode=file|dir` 与 `ext=` 过滤，升级「运行环境」弹窗提供按项目脚手架选择、配置文件输入/浏览选择器、存在状态徽标及重置按钮。
- **Agent 友好的 Java Debug、混合快速增量编译与标准 HotSwap 热发布**：
  - **JDWP 安全加固**：默认 JDWP 监听地址由 `address=*:<port>` 改为仅回环 `address=127.0.0.1:<port>`。
  - **Arthas MCP 按需调试代理**（`src/java/arthasManager.ts`）：零常驻内存，按需拉起 Arthas 4.x MCP Streamable HTTP（支持 JSON + SSE 响应解析与 `Mcp-Session-Id`、自动下载 `arthas-boot.jar` 与镜像回退、空闲自动断开及服务停止自动清理），通过精选 MCP 工具 `debug_java_service` 与 `/api/services/:id/debug/*` 暴露。
  - **混合快速增量编译**（`src/java/fastCompiler.ts`）：Maven 1~5 文件且 `pom.xml` 未变时走零内存 `javac-fast`（带 classpath 缓存），自动回退 `mvnd`（10m 空闲退出）/ `mvn`；Gradle 走 `compileJava` + 10m 空闲退出；统一解析结构化编译错误，通过 `compile_service` 与 `POST /api/services/:id/compile` 暴露。
  - **双路径标准 HotSwap 热发布**（`src/java/jdwpClient.ts`、`src/java/hotSwapManager.ts`）：原生 Node `net.Socket` 实现 JDWP `RedefineClasses`（显式映射 63/64/66/67/68/69/70/71 结构性变更拒绝为 `requiresRestart: true`），无 JDWP 时自动回退 Arthas `retransform`，通过 `hot_reload_service` 与 `POST /api/services/:id/hot-reload` 暴露。
  - **桌面 UI**：Java 服务卡片新增「增量编译」「热发布」按钮，Arthas 附着时显示 `Arthas :<port>` 徽标与「断开 Debug」按钮。
- **关闭界面时停止服务开关**：
  - 新增 `stopDaemonOnUiClose` 设置（默认 `false`，关闭界面后 Daemon / MCP 服务继续后台常驻），持久化于 `<stateDir>/settings.json`，合并写入并保留 `updateRepo` 等已有字段；`POST /api/version/repo` 保存更新仓库时也不再覆盖其他设置字段。
  - 新增 `GET /api/settings` 与 `POST /api/settings`（记录 `settings.update` 系统日志）；`POST /api/shutdown` 作为现有 `POST /shutdown` 的别名，停止所有受管服务并退出 Daemon，兼容 `text/plain` 请求体。
  - Tauri 桌面壳记录自身拉起的 Daemon 子进程，在应用退出时按设置决定是否调用 `POST /api/shutdown` 优雅关闭 Daemon（失败时终止自身拉起的 Daemon），并写入系统日志。
  - 桌面 UI 侧边栏底部新增「关闭界面时停止服务」开关；浏览器 / `asm-mcp ui` 模式下开启时在 `pagehide` 通过 `sendBeacon` 关闭 Daemon，Tauri 内由原生壳处理。
  - 新增 `src/runtime/settingsStore.ts` 与 `tests/settings.test.ts`。
- **Linux 打包与运行支持**：
  - `desktop/src-tauri/tauri.conf.json`：`bundle.targets` 扩展为 `dmg` / `app` / `nsis` / `msi` / `deb` / `appimage` / `rpm`，新增 `category: DeveloperTool`、简介/详细描述与 `bundle.linux`（`deb.section: devel`、`recommends: nodejs`，`appimage.bundleMediaFramework: false`）。
  - Tauri 壳（`desktop/src-tauri/src/main.rs`）：Linux 下 Node 解析依次检查 `SPRING_MCP_NODE`、`PATH`、`~/.app-services-manager-mcp/runtimes/node`、nvm（含 `NVM_DIR`）、fnm、volta、asdf、`~/.local/bin`、`/usr/local/bin`、`/usr/bin`、`/snap/bin`；`dist/cli.js` 定位支持 `.deb`/`.rpm` 的 `/usr/lib/<product>/_up_/_up_/dist`、AppImage 的 `$APPDIR` 与独立二进制旁的资源目录；Unix 下 Daemon 以独立进程组启动，关闭窗口不影响常驻 Daemon。
  - 新增 `scripts/bundle-runtime-deps.mjs`：构建时将生产依赖打包进 `dist/node_modules`，使安装包内的 `dist/cli.js` 在未执行 `npm install` 的机器上也能启动 Daemon（修复打包后缺少 `yaml` 等依赖导致 Daemon 无法启动的问题）。
  - `asm-mcp ui`：Linux 下在 PATH 及常见安装位置查找 Chrome / Chromium / Edge / Brave `--app` 模式，回退 `xdg-open`；无 `DISPLAY` / `WAYLAND_DISPLAY` 时打印控制台 URL 而不是崩溃；浏览器启动失败不再导致进程异常退出。
  - 新增 `GET /api/health`（`/ping` 的别名）。
  - 新增 npm 脚本：根目录 `desktop:build`、`desktop:build:linux`、`desktop:build:linux:appimage`，`desktop/` 下 `build:linux`、`build:linux:appimage`。
  - GitHub Actions 发版矩阵新增 `ubuntu-22.04`（Linux x64），安装 WebKitGTK 等依赖并产出 `.deb` / `.rpm` / `.AppImage` 上传到 GitHub Releases。
- **软件自身运行日志与审计记录**：
  - 新增 `src/runtime/systemLogger.ts`：结构化、滚动 JSONL 日志（`<stateDir>/system-logs/system.jsonl` 与 `agent-calls.jsonl`，单文件默认 5 MB、最多 3 份轮转）+ 内存环形缓冲（默认 1000 条），启动时从磁盘恢复。
  - Daemon 记录启动/端口绑定/停止、项目导入/注册/移除/扫描、服务启停/重启/失败、HTTP 5xx，以及 `uncaughtException` / `unhandledRejection`；MCP 进程同样捕获未捕获异常并上报 Daemon，不可达时直接落盘。
  - MCP 6 个工具全部接入调用审计：记录调用方、脱敏截断后的入参、耗时、成功/失败、返回摘要与错误。
  - 桌面 UI 捕获前端错误、Promise 拒绝与接口请求失败并上报；Tauri 壳层将启动与 Daemon 拉起相关事件写入系统日志（Daemon 已运行时经 HTTP 上报）。
  - 新增 API：`GET /api/system-logs`、`GET /api/system-logs/agent-calls`、`GET /api/system-logs/stream`（SSE）、`GET /api/system-logs/download`、`POST /api/system-logs/clear`、`POST /api/system-logs/report`、`POST /api/system-logs/agent-call`。
  - 桌面端新增「系统日志」入口（含 ERROR 角标）与「系统日志与 Agent 调用记录」面板（筛选、实时更新、导出、清空、复制排查信息）。
- **项目运行环境依赖管理**：
  - 新增 `src/runtime/envManager.ts`：自动探测本机 JDK / Maven / Gradle / Node.js / `npm`/`pnpm`/`yarn`/`bun`，提取项目 `pom.xml`/`build.gradle`/`.nvmrc`/`package.json` 版本与包管理器要求。
  - 支持按全局/项目/服务多版本切换（持久化至 `<stateDir>/env-config.json`）、启动前依赖预检、官方源/国内镜像源切换，以及一键托管安装 Adoptium JDK / Maven / Node.js（支持 SSE 进度推送）。
  - 新增 API：`GET /api/env`、`POST /api/env/config`、`POST /api/env/install`、`GET /api/env/install-jobs`，新增第 7 个 MCP 工具 `check_environment`，桌面端新增「运行环境管理」弹窗与异常角标。
- **前端项目支持与全栈统一纳管**：
  - 新增 `src/discovery/frontendDiscovery.ts`：自动发现独立前端仓库、Monorepo（`pnpm-workspace.yaml` / `workspaces`）与 Java + 前端混合项目（Vite / Next.js / Nuxt / Vue CLI / CRA / Angular / Webpack 等），自动推断端口、脚本与 Node 版本要求。
  - `ServiceManager`、`errorParser.ts` 与桌面 UI 全面统一支持前端服务启停、脚本切换、就绪与 HTTP 健康检查以及 JS/TS/Vite 报错堆栈聚合。

## [0.2.0] - 2026-12-18

### Added
- **应用日志管理与异常排查**：
  - 持久化滚动日志文件（`<stateDir>/logs/<project>/<service>/current.log`，默认单文件 5 MB、保留 3 个归档文件）。
  - Java / Spring Boot 异常堆栈自动聚合去重（`parseLogErrorGroups` + `GET /api/logs/errors`），提取异常类型、Root Cause、出现次数与完整堆栈。
  - 新增日志管理 API：`GET /api/logs/stream`（SSE 实时推流）、`GET /api/logs/download`（导出 `.log`）、`POST /api/logs/clear`（清空内存与磁盘日志）。
  - 桌面端升级为双标签「日志排查面板」（`实时日志` + `异常堆栈`、暂停/继续自动滚动、磁盘大小显示、一键导出/清空）。
  - MCP `get_logs` 工具新增 `errorsOnly` 参数并返回紧凑 `errorSummary`。
- **软件版本管理与更新检查**：
  - 单一版本源同步脚本 `scripts/sync-version.mjs`（一键同步 `package.json`、`desktop/package.json`、`tauri.conf.json`、`Cargo.toml` 与服务端常量）。
  - 新增 `GET /api/version` 与 `POST /api/version/repo`，支持 SemVer 比对 GitHub Releases 最新版本（含 10 分钟缓存与离线优雅降级）。
  - 桌面端侧边栏新增版本号胶囊与「版本与更新管理」弹窗。
- **macOS 与 Windows 一等公民桌面端支持**：
  - 完善 Tauri v2 双平台打包配置（macOS `.dmg`/`.app` 最低 11.0，Windows NSIS `.exe`/`.msi` 原生 WebView2），补齐标准图标集。
  - Windows 后台拉起 Daemon 自动启用 `CREATE_NO_WINDOW` 避免黑框闪烁；macOS 自动检索 Homebrew/NVM/fnm/Volta 等常见 `node` 路径。
  - 新增 `.github/workflows/release-desktop.yml` 自动构建并发布 macOS（Apple Silicon + Intel）与 Windows 桌面安装包。

## [0.1.0] - 2026-12-18

### Added
- 初始 TypeScript MVP：常驻 Daemon + 极简 6 工具 Stdio MCP Server。
- Maven / Gradle 多模块自动发现、IntelliJ IDEA 运行配置优先适配（`.idea`）。
- 多项目隔离（唯一 `projectName`、复合 `serviceId` 与 MCP 歧义拦截）与按项目分组展示的低内存桌面控制台。
