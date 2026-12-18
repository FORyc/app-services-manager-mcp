# TODO & Roadmap

记录 `spring-boot-mcp` 接下来要做的事与待开发功能，防止遗忘。

## 接下来的行动

- [ ] 创建 GitHub 仓库并推送本地 `main` 分支代码
- [ ] 推送 `v0.2.0` 标签，验证 GitHub Actions 自动打包 macOS（arm64 / x64）与 Windows（x64）桌面安装包及应用内更新检测

## 规划中的功能

### 1. 软件自身运行日志与审计记录
- [x] **Daemon / MCP 内部日志**：记录守护进程启动、端口绑定、项目扫描、服务调度等内部运行日志与未捕获异常，独立落盘轮转（如 `~/.spring-mcp/system-logs/`）。
- [x] **Agent 调用日志**：记录每次 MCP 工具调用的来源、入参、耗时、返回摘要与报错信息，便于排查 AI 调用链路问题。
- [x] **桌面 UI 与 Tauri 异常日志**：捕获前端渲染错误、接口请求异常与 Tauri 壳层错误并上报持久化。
- [x] **系统日志查看入口**：在桌面端增加「系统日志 / 调用记录」视图，支持筛选、导出与一键反馈排查。

### 2. 项目运行环境依赖管理
- [x] **本地环境自动探测**：导入项目或启动前自动检测本机 JDK（及版本匹配）、Maven、Gradle、Node.js 等依赖是否齐全。
- [x] **多版本 JDK / 构建工具管理**：支持按项目或按服务指定不同 JDK 版本（如 JDK 8 / 11 / 17 / 21）与 Maven/Gradle 路径。
- [x] **缺失依赖引导与一键安装**：在缺少 JDK / Maven 等运行环境的机器上，提供清晰缺失提示，并支持自动下载/托管安装（如 Adoptium/Temurin JDK、Maven Wrapper/二进制包等）或引导配置镜像源。

### 3. 面向 Agent 友好的 Java Debug、快速编译与热发布
- [ ] **Agent 友好 Debug 能力**：提供面向 AI 的 JDWP 断点、单步/条件断点、表达式求值与变量快照读取等 MCP 工具，避免人工反复操作 IDE 调试。
- [ ] **快速增量编译**：优化 Maven / Gradle 增量编译与单模块编译策略，缩短改代码到生效的等待时间。
- [ ] **热发布 / 热重载（HotSwap）**：支持 JVM HotSwap、Spring DevTools / DCEVM / JRebel 或类文件热替换，在不断开完整重启的情况下快速生效代码改动。

### 4. 前端项目支持
- [x] **前端项目自动发现**：识别 `package.json`（含 Monorepo / pnpm / yarn / npm / Vite / Next.js / Webpack 等）及常用 dev/build 脚本与端口。
- [x] **统一纳管与联调**：将前端开发服务器与 Java 后端微服务纳入同一项目分组管理，支持一键联调启停、统一日志排查与 MCP 控制。
- [x] **前端运行环境适配**：结合依赖管理能力，自动检测并适配项目所需的 Node.js 版本（如 `.nvmrc` / `engines`）及包管理器。
