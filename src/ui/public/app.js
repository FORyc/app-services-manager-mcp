const state = {
  projects: [],
  services: [],
  selectedProject: null, // null = all projects
  stats: null,
  activeLogService: null, // { projectRoot, serviceName }
  logTimer: null,
  browseParent: null,
  browseCurrent: null,
  busyKeys: new Set(),
  collapsedProjects: new Set(),
};

const STATUS_LABELS = {
  running: "运行中",
  starting: "启动中",
  stopped: "已停止",
  failed: "启动失败",
  external_running: "外部运行",
};

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showToast(msg, duration = 2800) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.add("hidden"), duration);
}

function formatUptime(sec) {
  if (sec == null) return "-";
  if (sec < 60) return sec + "s";
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return m + "m " + s + "s";
  const h = Math.floor(m / 60);
  return h + "h " + (m % 60) + "m";
}

async function api(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
  return data;
}

async function refreshAll() {
  const [projRes, svcRes, stats] = await Promise.all([
    api("/api/projects"),
    api(
      state.selectedProject
        ? "/services?projectRoot=" + encodeURIComponent(state.selectedProject)
        : "/services"
    ),
    api("/api/stats"),
  ]);
  state.projects = projRes.projects || [];
  state.services = svcRes.services || [];
  state.stats = stats;

  if (state.selectedProject && !state.projects.some((p) => p.path === state.selectedProject)) {
    state.selectedProject = null;
  }

  renderSidebar();
  renderStats();
  renderServices();
}

function renderStats() {
  const s = state.stats;
  if (!s) return;
  document.getElementById("daemonPillText").textContent =
    "Daemon · " + s.memoryRssMB.toFixed(1) + " MB";
  document.getElementById("daemonEndpoint").textContent = s.host + ":" + s.port;
  document.getElementById("kpiProjects").textContent = String(state.projects.length);
  document.getElementById("kpiMem").textContent = s.memoryRssMB.toFixed(1) + " MB";

  const list = state.services;
  document.getElementById("kpiTotal").textContent = String(list.length);
  document.getElementById("kpiRunning").textContent = String(
    list.filter((x) => x.status === "running").length
  );
  document.getElementById("kpiExternal").textContent = String(
    list.filter((x) => x.status === "external_running").length
  );
  document.getElementById("kpiFailed").textContent = String(
    list.filter((x) => x.status === "failed").length
  );
}

function renderSidebar() {
  const nav = document.getElementById("projectNav");
  const totalAll = state.projects.reduce((sum, p) => sum + p.totalServices, 0);
  const runningAll = state.projects.reduce((sum, p) => sum + p.running, 0);

  let html = `
    <div class="project-item ${state.selectedProject === null ? "active" : ""}" data-select-project="">
      <div class="project-item-main">
        <span class="dot ${runningAll > 0 ? "dot-online" : "dot-idle"}"></span>
        <span class="project-name">全部项目</span>
      </div>
      <div class="project-meta">
        <span class="pill-count">${totalAll}</span>
      </div>
    </div>
  `;

  for (const p of state.projects) {
    const active = state.selectedProject === p.path ? "active" : "";
    const dotCls = p.running > 0 ? "dot-online" : "dot-idle";
    html += `
      <div class="project-item ${active}" data-select-project="${escapeHtml(p.path)}" title="${escapeHtml(p.path)}">
        <div class="project-item-main">
          <span class="dot ${dotCls}"></span>
          <span class="project-name">${escapeHtml(p.projectName || p.name)}</span>
        </div>
        <div class="project-meta">
          <span class="pill-count">${p.running}/${p.totalServices}</span>
          <button class="icon-btn" data-rescan="${escapeHtml(p.path)}" title="重新扫描">↻</button>
          <button class="icon-btn danger" data-remove="${escapeHtml(p.path)}" title="移除项目">✕</button>
        </div>
      </div>
    `;
  }

  nav.innerHTML = html;

  const titleEl = document.getElementById("viewTitle");
  const subEl = document.getElementById("viewSubtitle");
  if (state.selectedProject) {
    const p = state.projects.find((x) => x.path === state.selectedProject);
    titleEl.textContent = p ? p.projectName || p.name : "项目服务";
    subEl.textContent = state.selectedProject;
  } else {
    titleEl.textContent = "全部项目";
    subEl.textContent = state.projects.length
      ? state.projects.length + " 个项目已接入 MCP"
      : "点击左侧「导入项目」开始";
  }
}

function renderServiceCard(svc) {
      const key = svc.projectRoot + "::" + svc.name;
      const busy = state.busyKeys.has(key);
      const isRunning = svc.status === "running";
      const isStarting = svc.status === "starting";
      const isExternal = svc.status === "external_running";
      const statusLabel = STATUS_LABELS[svc.status] || svc.status;

      const profiles = Array.from(
        new Set([...(svc.profiles || []), ...(svc.activeProfile ? [svc.activeProfile] : [])])
      );
      const profileOptions = [
        '<option value="">默认 Profile</option>',
        ...profiles.map(
          (pr) =>
            `<option value="${escapeHtml(pr)}" ${pr === svc.activeProfile ? "selected" : ""}>${escapeHtml(pr)}</option>`
        ),
      ].join("");

      const ideaBadge =
        svc.configSource === "idea"
          ? `<span class="badge badge-idea" title="来自 IDEA 运行配置: ${escapeHtml(svc.ideaConfigName || "")}">IDEA · ${escapeHtml(svc.ideaConfigName || "RunConfig")}</span>`
          : "";

      const buildBadgeCls =
        svc.buildTool === "maven"
          ? "badge-maven"
          : svc.buildTool === "gradle"
            ? "badge-gradle"
            : "";

      const paramChips = [];
      if (svc.jvmArgs && svc.jvmArgs.length > 0) {
        paramChips.push(
          `<span class="param-chip mono" title="${escapeHtml(svc.jvmArgs.join(" "))}">VM: ${escapeHtml(svc.jvmArgs.slice(0, 2).join(" "))}${svc.jvmArgs.length > 2 ? " +" + (svc.jvmArgs.length - 2) : ""}</span>`
        );
      }
      if (svc.programArgs && svc.programArgs.length > 0) {
        paramChips.push(
          `<span class="param-chip mono" title="${escapeHtml(svc.programArgs.join(" "))}">Args: ${escapeHtml(svc.programArgs.slice(0, 2).join(" "))}</span>`
        );
      }
      if (svc.envKeys && svc.envKeys.length > 0) {
        paramChips.push(
          `<span class="param-chip mono" title="${escapeHtml(svc.envKeys.join(", "))}">Env: ${svc.envKeys.length} 项 (${escapeHtml(svc.envKeys.slice(0, 2).join(", "))})</span>`
        );
      }

      const portHtml =
        isRunning || isExternal
          ? `<a class="port-link mono" href="http://127.0.0.1:${svc.port}" target="_blank">:${svc.port}</a>`
          : `<span class="mono">:${svc.port}</span>`;

      return `
        <div class="service-card" data-key="${escapeHtml(key)}">
          <div class="service-top">
            <div class="service-id">
              <span class="service-name">${escapeHtml(svc.name)}</span>
              <span class="service-id-chip mono" title="serviceId（MCP 中可用此 ID 精确定位）">${escapeHtml(svc.serviceId || svc.name)}</span>
              <span class="badge ${buildBadgeCls}">${escapeHtml(svc.buildTool.toUpperCase())}</span>
              ${ideaBadge}
              <span class="badge mono">${escapeHtml(svc.modulePath)}</span>
            </div>
            <span class="status-pill status-${svc.status}">
              <span class="dot ${isRunning ? "dot-online" : svc.status === "failed" ? "dot-offline" : "dot-idle"}"></span>
              ${statusLabel}
            </span>
          </div>

          ${paramChips.length ? `<div class="idea-params-row">${paramChips.join("")}</div>` : ""}

          <div class="service-meta-row">
            <div class="service-specs">
              <span class="spec-item">端口: <strong>${portHtml}</strong></span>
              <span class="spec-item">PID: <strong class="mono">${svc.pid ?? svc.externalProcess?.pid ?? "-"}</strong></span>
              ${svc.debugPort ? `<span class="spec-item">JDWP: <strong class="mono">:${svc.debugPort}</strong></span>` : ""}
              <span class="spec-item">运行时长: <strong class="mono">${formatUptime(svc.uptimeSeconds)}</strong></span>
            </div>

            <div class="service-actions">
              <select class="select select-sm" data-profile-for="${escapeHtml(key)}">
                ${profileOptions}
              </select>
              ${
                !isRunning && !isStarting && !isExternal
                  ? `<button class="btn btn-sm btn-success" ${busy ? "disabled" : ""} data-action="start" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">启动</button>
                     <button class="btn btn-sm btn-secondary" ${busy ? "disabled" : ""} data-action="debug" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">Debug</button>`
                  : ""
              }
              ${
                isRunning
                  ? `<button class="btn btn-sm btn-secondary" ${busy ? "disabled" : ""} data-action="restart" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">重启</button>
                     <button class="btn btn-sm btn-danger" ${busy ? "disabled" : ""} data-action="stop" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">停止</button>`
                  : ""
              }
              <button class="btn btn-sm btn-ghost" data-action="health" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">健康检查</button>
              <button class="btn btn-sm btn-ghost" data-action="logs" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">日志</button>
            </div>
          </div>
        </div>
      `;
    }

function projectLabel(projectRoot) {
  const p = state.projects.find((x) => x.path === projectRoot);
  return (p && (p.projectName || p.name)) || projectRoot.split(/[\\/]/).filter(Boolean).pop() || projectRoot;
}

function renderProjectGroup(project, services) {
  const collapsed = state.collapsedProjects.has(project.path);
  const running = services.filter((s) => s.status === "running").length;
  const total = services.length;
  const cards = services.length
    ? services.map(renderServiceCard).join("")
    : '<div class="group-empty">该项目下暂无匹配的 Spring Boot 服务</div>';
  return `
    <section class="project-group ${collapsed ? "collapsed" : ""}" data-project-root="${escapeHtml(project.path)}">
      <header class="project-group-header" data-toggle-group="${escapeHtml(project.path)}">
        <div class="project-group-left">
          <span class="chevron">${collapsed ? "▸" : "▾"}</span>
          <span class="dot ${running > 0 ? "dot-online" : "dot-idle"}"></span>
          <div class="project-group-titles">
            <div class="project-group-name">${escapeHtml(project.projectName || project.name)}</div>
            <div class="project-group-path mono">${escapeHtml(project.path)}</div>
          </div>
          <span class="pill-count ${running > 0 ? "pill-running" : ""}">${running} / ${total} 运行中</span>
        </div>
        <div class="project-group-actions">
          <button class="btn btn-xs btn-ghost" data-rescan="${escapeHtml(project.path)}">重新扫描</button>
          <button class="btn btn-xs btn-ghost danger-text" data-remove="${escapeHtml(project.path)}">移除项目</button>
        </div>
      </header>
      <div class="project-group-body">${cards}</div>
    </section>
  `;
}

function renderServices() {
  const container = document.getElementById("servicesContainer");
  const query = (document.getElementById("serviceSearch").value || "").trim().toLowerCase();
  const filtered = state.services.filter((s) => {
    if (!query) return true;
    return (
      s.name.toLowerCase().includes(query) ||
      (s.serviceId || "").toLowerCase().includes(query) ||
      (s.projectName || "").toLowerCase().includes(query) ||
      String(s.port).includes(query) ||
      s.modulePath.toLowerCase().includes(query) ||
      (s.ideaConfigName || "").toLowerCase().includes(query)
    );
  });

  document.getElementById("serviceCountBadge").textContent = String(filtered.length);

  if (state.projects.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <h3>尚未导入任何 Spring Boot 项目</h3>
        <p>导入本地项目后，将优先读取 IntelliJ IDEA 运行配置，并实时同步给 Cursor / Claude Code MCP。不同项目会按项目分组展示，同名服务互不干扰。</p>
        <button class="btn btn-primary" onclick="openImportModal()">+ 立即导入项目</button>
      </div>
    `;
    return;
  }

  const projects = state.selectedProject
    ? state.projects.filter((p) => p.path === state.selectedProject)
    : state.projects;

  const groups = projects.map((p) => {
    const svcs = filtered.filter((s) => s.projectRoot === p.path);
    return { project: p, svcs };
  });

  const visible = query ? groups.filter((g) => g.svcs.length > 0) : groups;
  if (visible.length === 0) {
    container.innerHTML = '<div class="empty-state"><h3>没有匹配的服务</h3><p>尝试清空筛选词或点击项目旁的 ↻ 重新扫描。</p></div>';
    return;
  }

  container.innerHTML = visible.map((g) => renderProjectGroup(g.project, g.svcs)).join("");
}

async function handleServiceAction(action, projectRoot, serviceName) {
  const key = projectRoot + "::" + serviceName;
  const profEl = document.querySelector(`[data-profile-for="${CSS.escape(key)}"]`);
  const profile = profEl && profEl.value ? profEl.value : undefined;

  if (action === "logs") {
    openLogDrawer(projectRoot, serviceName);
    return;
  }

  if (action === "health") {
    try {
      const res = await api(
        "/services/health?projectRoot=" +
          encodeURIComponent(projectRoot) +
          "&serviceName=" +
          encodeURIComponent(serviceName)
      );
      showToast(
        `${serviceName}: 端口 ${res.portListening ? "监听中" : "未监听"} · Actuator ${res.actuatorReachable ? (res.actuatorStatus || "可达") : "不可达"}`,
        3500
      );
    } catch (e) {
      showToast("健康检查失败: " + e.message);
    }
    return;
  }

  state.busyKeys.add(key);
  renderServices();
  try {
    if (action === "start" || action === "debug") {
      showToast(`正在启动 ${serviceName}...`);
      const res = await api("/services/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectRoot,
          serviceName,
          profile,
          debug: action === "debug",
        }),
      });
      showToast(res.message || (res.ready ? "启动成功" : "启动未就绪"), 4000);
      if (!res.ready) openLogDrawer(projectRoot, serviceName);
    } else if (action === "restart") {
      showToast(`正在重启 ${serviceName}...`);
      const res = await api("/services/restart", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectRoot, serviceName, profile }),
      });
      showToast(res.message || "重启完成", 3500);
    } else if (action === "stop") {
      const res = await api("/services/stop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectRoot, serviceName }),
      });
      showToast(res.message || "已停止");
    }
  } catch (e) {
    showToast("操作失败: " + e.message, 4000);
  } finally {
    state.busyKeys.delete(key);
    await refreshAll();
  }
}

// Log Drawer
function openLogDrawer(projectRoot, serviceName) {
  state.activeLogService = { projectRoot, serviceName };
  document.getElementById("logServiceName").textContent =
    projectLabel(projectRoot) + " / " + serviceName + " · 实时日志";
  document.getElementById("logServiceName").title = projectRoot;
  document.getElementById("logDrawer").classList.remove("hidden");
  fetchLogs();
  clearInterval(state.logTimer);
  state.logTimer = setInterval(fetchLogs, 2000);
}

function closeLogDrawer() {
  state.activeLogService = null;
  clearInterval(state.logTimer);
  document.getElementById("logDrawer").classList.add("hidden");
}

async function fetchLogs() {
  if (!state.activeLogService) return;
  const { projectRoot, serviceName } = state.activeLogService;
  const level = document.getElementById("logLevelFilter").value;
  const keyword = document.getElementById("logKeywordFilter").value.trim();
  const startupOnly = document.getElementById("logStartupOnly").checked;

  const qs = new URLSearchParams({ projectRoot, serviceName, lines: "200" });
  if (level) qs.set("level", level);
  if (keyword) qs.set("keyword", keyword);
  if (startupOnly) qs.set("startupOnly", "true");

  try {
    const res = await api("/services/logs?" + qs.toString());
    document.getElementById("logMeta").textContent =
      `共缓冲 ${res.totalBuffered} 行 · 匹配 ${res.matchedCount} 行`;
    const body = document.getElementById("logBody");
    if (!res.entries || res.entries.length === 0) {
      body.textContent = "暂无匹配日志";
      return;
    }
    body.innerHTML = res.entries
      .map(
        (e) =>
          `<div class="log-line-${escapeHtml(e.level)}">[${escapeHtml(e.timestamp.slice(11, 23))}] [${escapeHtml(e.level)}] ${escapeHtml(e.message)}</div>`
      )
      .join("");
    body.scrollTop = body.scrollHeight;
  } catch (e) {
    document.getElementById("logBody").textContent = "日志加载失败: " + e.message;
  }
}

// Import Modal & Directory Browser
async function openImportModal() {
  document.getElementById("importModal").classList.remove("hidden");
  document.getElementById("importFeedback").classList.add("hidden");
  await browseDir();
}

function closeImportModal() {
  document.getElementById("importModal").classList.add("hidden");
}

async function browseDir(targetPath) {
  try {
    const qs = targetPath ? "?path=" + encodeURIComponent(targetPath) : "";
    const res = await api("/api/fs/browse" + qs);
    state.browseCurrent = res.currentPath;
    state.browseParent = res.parentPath;
    document.getElementById("browseCurrentPath").textContent = res.currentPath;
    document.getElementById("importPathInput").value = res.currentPath;
    document.getElementById("btnBrowseUp").disabled = !res.parentPath;

    const rootsEl = document.getElementById("browseRoots");
    if (res.roots && res.roots.length > 0) {
      rootsEl.classList.remove("hidden");
      rootsEl.innerHTML = res.roots
        .map(
          (r) =>
            `<button class="btn btn-xs btn-ghost mono" data-browse="${escapeHtml(r)}">${escapeHtml(r)}</button>`
        )
        .join("");
    } else {
      rootsEl.classList.add("hidden");
    }

    const listEl = document.getElementById("browseList");
    if (!res.entries.length) {
      listEl.innerHTML = '<div class="empty-state" style="padding:20px;">当前目录无子文件夹</div>';
      return;
    }

    listEl.innerHTML = res.entries
      .map((entry) => {
        const badges = [];
        if (entry.hasIdea) badges.push('<span class="badge badge-idea">IDEA</span>');
        if (entry.hasPomXml) badges.push('<span class="badge badge-maven">Maven</span>');
        if (entry.hasGradle) badges.push('<span class="badge badge-gradle">Gradle</span>');
        if (entry.hasSpringMcpConfig) badges.push('<span class="badge">MCP</span>');

        return `
          <div class="browser-item" data-browse="${escapeHtml(entry.path)}">
            <div class="browser-item-left">
              <span>📁</span>
              <span class="mono">${escapeHtml(entry.name)}</span>
              ${badges.join("")}
            </div>
            ${
              entry.hasIdea || entry.hasPomXml || entry.hasGradle || entry.hasSpringMcpConfig
                ? `<button class="btn btn-xs btn-primary" data-quick-import="${escapeHtml(entry.path)}">导入</button>`
                : ""
            }
          </div>
        `;
      })
      .join("");
  } catch (e) {
    showImportFeedback("浏览目录失败: " + e.message);
  }
}

function showImportFeedback(msg) {
  const el = document.getElementById("importFeedback");
  el.textContent = msg;
  el.classList.remove("hidden");
}

async function importProjectPath(targetPath) {
  if (!targetPath || !targetPath.trim()) return;
  try {
    const res = await api("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        path: targetPath.trim(),
        alias: (document.getElementById("importAliasInput")?.value || "").trim() || undefined,
      }),
    });
    closeImportModal();
    state.selectedProject = res.projectRoot;
    const aliasEl = document.getElementById("importAliasInput");
    if (aliasEl) aliasEl.value = "";
    const pname = res.summary?.projectName ? "「" + res.summary.projectName + "」" : "";
    showToast(`已导入项目${pname}，识别到 ${res.services.length} 个 Spring Boot 服务`, 3500);
    await refreshAll();
  } catch (e) {
    showImportFeedback("导入失败: " + e.message);
  }
}

// SSE Real-time connection
function connectSse() {
  const es = new EventSource("/api/events");
  const dot = document.getElementById("sseDot");
  es.onopen = () => {
    dot.className = "dot dot-online";
  };
  es.onerror = () => {
    dot.className = "dot dot-offline";
  };
  es.addEventListener("daemon_stats", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (data.stats) {
        state.stats = data.stats;
        renderStats();
      }
    } catch {}
  });
  es.addEventListener("service_status", () => {
    void refreshAll();
  });
  es.addEventListener("projects_changed", () => {
    void refreshAll();
  });
}

// Wire DOM events
document.getElementById("btnOpenImport").addEventListener("click", openImportModal);
document.getElementById("btnCloseImport").addEventListener("click", closeImportModal);
document.getElementById("btnRefresh").addEventListener("click", refreshAll);
document.getElementById("serviceSearch").addEventListener("input", renderServices);

document.getElementById("btnCopyMcp").addEventListener("click", async () => {
  const snippet = JSON.stringify(
    {
      mcpServers: {
        "spring-boot": {
          command: "node",
          args: ["<path-to-spring-boot-mcp>/dist/cli.js", "serve"],
        },
      },
    },
    null,
    2
  );
  try {
    await navigator.clipboard.writeText(snippet);
    showToast("已复制 MCP 配置（桌面端导入的项目将自动同步）");
  } catch {
    showToast("复制失败，请查看 README.md 配置示例");
  }
});

document.getElementById("projectNav").addEventListener("click", async (e) => {
  const rescanBtn = e.target.closest("[data-rescan]");
  if (rescanBtn) {
    e.stopPropagation();
    const p = rescanBtn.getAttribute("data-rescan");
    await api("/api/projects/rescan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: p }),
    });
    showToast("重新扫描完成");
    await refreshAll();
    return;
  }

  const removeBtn = e.target.closest("[data-remove]");
  if (removeBtn) {
    e.stopPropagation();
    const p = removeBtn.getAttribute("data-remove");
    try {
      await api("/api/projects", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: p }),
      });
      showToast("已移除项目");
      await refreshAll();
    } catch (err) {
      showToast(err.message, 4000);
    }
    return;
  }

  const item = e.target.closest("[data-select-project]");
  if (item) {
    const val = item.getAttribute("data-select-project");
    state.selectedProject = val ? val : null;
    await refreshAll();
  }
});

document.getElementById("servicesContainer").addEventListener("click", async (e) => {
  const rescanBtn = e.target.closest("[data-rescan]");
  if (rescanBtn) {
    e.stopPropagation();
    await api("/api/projects/rescan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: rescanBtn.getAttribute("data-rescan") }),
    });
    showToast("重新扫描完成");
    await refreshAll();
    return;
  }
  const removeBtn = e.target.closest("[data-remove]");
  if (removeBtn) {
    e.stopPropagation();
    try {
      await api("/api/projects", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: removeBtn.getAttribute("data-remove") }),
      });
      showToast("已移除项目");
      await refreshAll();
    } catch (err) {
      showToast(err.message, 4000);
    }
    return;
  }
  const toggle = e.target.closest("[data-toggle-group]");
  if (toggle && !e.target.closest("[data-action]")) {
    const root = toggle.getAttribute("data-toggle-group");
    if (state.collapsedProjects.has(root)) state.collapsedProjects.delete(root);
    else state.collapsedProjects.add(root);
    renderServices();
    return;
  }
  const btn = e.target.closest("[data-action]");
  if (!btn) return;
  handleServiceAction(
    btn.getAttribute("data-action"),
    btn.getAttribute("data-root"),
    btn.getAttribute("data-name")
  );
});

document.getElementById("btnNativePick").addEventListener("click", async () => {
  try {
    const res = await api("/api/fs/pick-folder", { method: "POST" });
    if (res.path) {
      document.getElementById("importPathInput").value = res.path;
      await importProjectPath(res.path);
    } else if (res.error) {
      showImportFeedback(res.error);
    }
  } catch (e) {
    showImportFeedback("打开系统文件夹失败: " + e.message);
  }
});

document.getElementById("btnSubmitImport").addEventListener("click", () => {
  importProjectPath(document.getElementById("importPathInput").value);
});

document.getElementById("btnBrowseUp").addEventListener("click", () => {
  if (state.browseParent) browseDir(state.browseParent);
});

document.getElementById("btnImportCurrentDir").addEventListener("click", () => {
  if (state.browseCurrent) importProjectPath(state.browseCurrent);
});

document.getElementById("browseList").addEventListener("click", (e) => {
  const quick = e.target.closest("[data-quick-import]");
  if (quick) {
    e.stopPropagation();
    importProjectPath(quick.getAttribute("data-quick-import"));
    return;
  }
  const row = e.target.closest("[data-browse]");
  if (row) browseDir(row.getAttribute("data-browse"));
});

document.getElementById("browseRoots").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-browse]");
  if (btn) browseDir(btn.getAttribute("data-browse"));
});

document.getElementById("btnCloseLogs").addEventListener("click", closeLogDrawer);
document.getElementById("logLevelFilter").addEventListener("change", fetchLogs);
document.getElementById("logKeywordFilter").addEventListener("input", fetchLogs);
document.getElementById("logStartupOnly").addEventListener("change", fetchLogs);
document.getElementById("btnCopyLogs").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(document.getElementById("logBody").innerText);
    showToast("已复制日志内容");
  } catch {
    showToast("复制失败");
  }
});

window.openImportModal = openImportModal;
if (window.__INITIAL_STATE__) {
  state.projects = window.__INITIAL_STATE__.projects || [];
  state.services = window.__INITIAL_STATE__.services || [];
  state.stats = window.__INITIAL_STATE__.stats || null;
  renderSidebar();
  renderStats();
  renderServices();
} else {
  refreshAll();
}
if (!new URLSearchParams(location.search).has("nosse")) {
  window.addEventListener("load", () => setTimeout(connectSse, 80));
}
