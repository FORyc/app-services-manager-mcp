# TODO & Roadmap

记录 `app-services-manager-mcp` 接下来要做的事与待开发功能，防止遗忘。

## 接下来的行动

- [x] 创建 GitHub 仓库并推送本地 `main` 分支代码
- [x] 推送 `v0.2.0` 标签，验证 GitHub Actions 自动打包 macOS（arm64 / x64）、Windows（x64）与 Linux（x64：`.deb` / `.rpm` / `.AppImage`）桌面安装包及应用内更新检测（已完成；线上已发至 `v0.3.7`）
- [x] **Linux 环境打包与运行支持**：Tauri v2 Linux 打包配置（`.deb` / `.rpm` / `.AppImage`）、Linux Node 多路径解析与资源定位、`asm-mcp ui` Linux/无头回退、CI 增加 `ubuntu-22.04`，并在 Linux 上实际打包与运行验证

## 迭代路线图

- [x] **v0.3.8**：本地内置暗色 Loading/失败诊断页 + 关闭重开竞态修复
- [x] **v0.4.0**：界面瘦身（顶栏收口进左侧设置、6 张 KPI 卡压成紧凑状态条、服务紧凑行 + 详情抽屉、状态筛选 + 多 Tab 可调高日志抽屉）+ 冷启动 3 步引导与 Cursor/Claude Code MCP 一键接入
- [x] **v0.5.0**：服务级参数可视化覆盖、自定义启动组（Launch Groups）+ `dependsOn` 有序启动、端口冲突诊断与一键释放
- [x] **v0.6.0**：主界面 Agent 实时活动条 + Python（`uv` / `venv` / `poetry` + FastAPI / Uvicorn / Flask / Django）与 Go（`go.mod` / `cmd/*`）适配器
- [x] **v0.7.0**：扫描子进程解耦 + project-index 缓存 + 原生菜单/托盘 + 四区骨架（Activity Bar / Status Bar / 主工作区 / 整页设置）
- [x] **v0.8.0**：本地中间件状态感知（MySQL / Redis / Nacos / Docker Compose 在线探测与启动前提醒；不含局域网暴露）+ 公开仓库移除 GitHub Token 更新配置

## 规划中的功能

### 1. 软件自身运行日志与审计记录
- [x] **Daemon / MCP 内部日志**：记录守护进程启动、端口绑定、项目扫描、服务调度等内部运行日志与未捕获异常，独立落盘轮转（如 `~/.app-services-manager-mcp/system-logs/`）。
- [x] **Agent 调用日志**：记录每次 MCP 工具调用的来源、入参、耗时、返回摘要与报错信息，便于排查 AI 调用链路问题。
- [x] **桌面 UI 与 Tauri 异常日志**：捕获前端渲染错误、接口请求异常与 Tauri 壳层错误并上报持久化。
- [x] **系统日志查看入口**：在桌面端增加「系统日志 / 调用记录」视图，支持筛选、导出与一键反馈排查。

### 2. 项目运行环境依赖管理
- [x] **本地环境自动探测**：导入项目或启动前自动检测本机 JDK（及版本匹配）、Maven、Gradle、Node.js、Python（uv / venv / poetry）与 Go 等依赖是否齐全。
- [x] **多版本 JDK / 构建工具管理**：支持按项目或按服务指定不同 JDK 版本（如 JDK 8 / 11 / 17 / 21）与 Maven/Gradle 路径。
- [x] **缺失依赖引导与一键安装**：在缺少 JDK / Maven 等运行环境的机器上，提供清晰缺失提示，并支持自动下载/托管安装（如 Adoptium/Temurin JDK、Maven Wrapper/二进制包等）或引导配置镜像源。

### 3. 面向 Agent 友好的 Java Debug、快速编译与热发布
- [x] **Agent 友好 Debug 能力**：提供面向 AI 的 JDWP 断点、单步/条件断点、表达式求值与变量快照读取等 MCP 工具，避免人工反复操作 IDE 调试。
- [x] **快速增量编译**：优化 Maven / Gradle 增量编译与单模块编译策略，缩短改代码到生效的等待时间。
- [x] **热发布 / 热重载（HotSwap）**：支持 JVM HotSwap、Spring DevTools / DCEVM / JRebel 或类文件热替换，在不断开完整重启的情况下快速生效代码改动。

### 4. 前端项目支持
- [x] **前端项目自动发现**：识别 `package.json`（含 Monorepo / pnpm / yarn / npm / Vite / Next.js / Webpack 等）及常用 dev/build 脚本与端口。
- [x] **统一纳管与联调**：将前端开发服务器与 Java 后端微服务纳入同一项目分组管理，支持一键联调启停、统一日志排查与 MCP 控制。
- [x] **前端运行环境适配**：结合依赖管理能力，自动检测并适配项目所需的 Node.js 版本（如 `.nvmrc` / `engines`）及包管理器。

### 5. 按项目自定义依赖脚手架版本与依赖配置文件
- [x] **按项目配置脚手架/构建工具版本**：支持为不同项目分别指定所需的运行与构建脚手架版本（如 Maven / Gradle / Node / 包管理器具体版本），解决多项目运行版本不一致的问题。
- [x] **界面手动指定具体依赖配置文件**：在桌面端支持按项目通过文件选择器或路径手动指定专属依赖配置文件（如不同 Maven 项目加载各自的 `settings.xml`、自定义本地仓库路径、Gradle `init.gradle`、前端 `.npmrc` 等），并在编译与启动时自动生效。

### 6. 多语言项目接入（Python、Go 等）
- [x] **Python 项目支持**：支持自动识别与纳管 Python 服务（如 FastAPI / Flask / Django、虚拟环境 `venv` / `uv` / `poetry`、`pyproject.toml` / `requirements.txt`）。
- [x] **Go 项目支持**：支持自动识别与纳管 Go 服务（`go.mod`、`cmd/*` 入口、根 `main.go` 与 `go run`）。
- [ ] **更多语言扩展**：逐步覆盖 Rust、.NET、PHP 等常见后端服务形态，与现有项目分组、日志排查及 MCP 能力统一联动。

### 7. 项目 Logo 与品牌视觉
- [x] **专属项目 Logo 设计**：设计简洁有辨识度的软件品牌 Logo，替换默认占位图标。
- [x] **全端图标与视觉统一**：同步更新桌面端 Tauri 图标（macOS `.icns` / Windows `.ico` / 各尺寸 PNG）、Web 控制台左上角标识、Favicon 以及 `README.md` 展示头图。

### 8. 项目语言接入流程标准化
- [x] **统一语言适配器规范**：抽象标准的语言/运行时接入接口（项目发现、环境探测、依赖配置、生命周期启停、就绪与健康检查、日志与异常解析）。
- [x] **接入文档与脚手架模板**：沉淀清晰的标准化接入指南与适配器模板，让新增一门语言或框架时只需按规范实现并注册即可接入全套桌面端与 MCP 能力。

### 9. 功能插件化架构
- [x] **核心与插件解耦**：建立轻量级插件机制与生命周期钩子，将语言适配器、日志解析器、调试工具、环境安装器及自定义 MCP 工具拆分为可插拔模块。
- [x] **插件管理与扩展能力**：支持插件注册、启用/禁用、配置管理与第三方/自定义插件加载，保持主程序低内存与高可扩展性。

### 10. 软件皮肤与界面样式配置化管理
- [x] **基于 Config 的主题/皮肤系统**：通过配置文件（如 `~/.app-services-manager-mcp/theme.json` 或皮肤包）定义配色、字体、圆角、间距与布局密度，内置暗色/亮色等多套预设皮肤。
- [x] **自定义与导入导出**：支持在桌面端实时切换皮肤、微调样式变量以及导入/导出皮肤配置，并保持低内存零框架渲染。

### 11. 任务队列与编译/启动负载控制
- [x] **全局调用队列**：`start` / `restart` / `compile` / `hot_reload` 受并发与队列容量限制，桌面端可配置并持久化。
- [x] **队列可视化与 Agent 工具**：桌面端任务队列面板、暂停/取消、MCP `list_task_queue` / `cancel_queued_task`。
- [x] **dependsOn 有序启动**（v0.5.0 启动组）
- [ ] **后续可选增强**：按 CPU/内存自动节流、编译与启动分池、运行中任务取消、跨项目公平调度。

### 12. 性能优化：Daemon 低内存占用优化
- [x] **Java 项目扫描剪枝**：IDEA Run Config 已提供 `mainClass` 时跳过源码扫描；否则 `findSpringBootMainClass()` 优先按命名启发式（`*Application.java` / `*Bootstrap.java` / `*Main.java` / `*Starter.java`）浅层优先查找，避免遍历并整文件读取大量业务 `.java` 文件。
- [x] **按片段解析 `.idea/workspace.xml`**：仅截取 `<component name="RunManager">...</component>` 片段交给 XML 解析器，避免将数 MB～十几 MB 的整份 `workspace.xml` 转成完整对象树。
- [x] **限制 Daemon V8 堆上限与透明展示**：桌面端与 CLI 拉起 Daemon 的 `node` 进程增加 `--max-old-space-size=128`（压低峰值 RSS，目标空载/导入大项目后常驻 < 100 MB），并在 UI 内存卡片 hover/副标题补充显示实际 `heapUsedMB`。
