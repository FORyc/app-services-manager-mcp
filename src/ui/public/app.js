let savedView = {};
try { savedView = JSON.parse(localStorage.getItem("asm.serviceView") || "{}") || {}; } catch {}
const state = {
  projects: [],
  services: [],
  selectedProject: typeof savedView.root === "string" ? savedView.root : null, // null = all projects
  stats: null,
  activeLogService: null, // { projectRoot, serviceName }
  logServiceTabs: [],
  activeLogServiceKey: null,
  activeLogTab: "live", // "live" | "errors" | "system" | "agent"
  logAutoScroll: true,
  logEventSource: null,
  logRefreshTimer: null,
  logTimer: null,
  versionInfo: null,
  browseParent: null,
  browseCurrent: null,
  busyKeys: new Set(),
  checkedServices: new Set(Array.isArray(savedView.selected) ? savedView.selected : []),
  collapsedProjects: new Set(),
  queue: null,
  statusFilter: "",
  listFilter: "all",
  selectedServiceKey: null,
  settingsTab: "theme",
  mcpClients: null,
  launchGroups: [],
  selectedLaunchGroupId: null,
  editingLaunchGroup: null,
  detailTab: "overview",
  overrideDraft: null,
  overrideLoadingKey: null,
  portKillArmed: null,
  overrideResetArmed: null,
  launchGroupsCollapsed: false,
  activityView: "services", // services | groups | logs | settings
  middleware: null,
  mwPopoverOpen: false,
};

const STATUS_LABELS = {
  running: "运行中",
  starting: "启动中",
  stopped: "已停止",
  failed: "已失败",
  external_running: "外部运行",
};

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Split JVM args by line then whitespace, keeping single/double quoted segments. */
function parseJvmArgsText(input) {
  if (input == null || String(input).trim() === "") return [];
  const tokens = [];
  const lines = String(input).split(/\r?\n/);
  for (const line of lines) {
    let current = "";
    let quote = null;
    let escaping = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (escaping) {
        current += ch;
        escaping = false;
        continue;
      }
      if (ch === "\\" && quote !== "'") {
        const next = line[i + 1];
        if (next === '"' || next === "'" || next === "\\") {
          escaping = true;
          continue;
        }
        current += ch;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = null;
        else current += ch;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (/\s/.test(ch)) {
        if (current.length > 0) {
          tokens.push(current);
          current = "";
        }
        continue;
      }
      current += ch;
    }
    if (current.length > 0) tokens.push(current);
  }
  return tokens;
}

function showToast(msg, duration = 2800) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.remove("hidden", "toast-warn");
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.add("hidden"), duration);
}

const MW_TYPE_LABELS = {
  mysql: "MySQL",
  redis: "Redis",
  nacos: "Nacos",
  postgresql: "PostgreSQL",
  rabbitmq: "RabbitMQ",
  kafka: "Kafka",
  mongodb: "MongoDB",
  "docker-compose": "Compose",
};

function mwLabel(item) {
  return item && item.name ? item.name : MW_TYPE_LABELS[item && item.type] || (item && item.type) || "中间件";
}

function middlewareForService(svc) {
  const snap = state.middleware;
  if (!snap || !snap.items || !svc) return [];
  return snap.items.filter((it) => {
    if (it.projectRoot && svc.projectRoot && it.projectRoot !== svc.projectRoot) return false;
    return !it.serviceName || it.serviceName === svc.name;
  });
}

function offlineMiddlewareForService(svc) {
  return middlewareForService(svc).filter((it) => it.online === false);
}

function showMiddlewareWarningToast(serviceName, warnings, projectRoot) {
  if (!warnings || !warnings.length) return;
  const names = warnings
    .map((w) => mwLabel(w) + " :" + w.port)
    .join("、");
  const el = document.getElementById("toast");
  el.classList.remove("hidden");
  el.classList.add("toast-warn");
  el.innerHTML =
    "已启动 " +
    escapeHtml(serviceName) +
    "，但本地 " +
    escapeHtml(names) +
    " 未启动" +
    ' <button type="button" class="toast-link" data-toast-deps="1">查看依赖</button>';
  el._deps = { projectRoot, serviceName };
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.add("hidden"), 6000);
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

const pendingSubmissions = new Map();
const buttonLocks = new Map();
let actionButton;

function buttonIdentity(button) {
  if (!button) return "";
  if (button.dataset.build) {
    const target = findServiceByKey(button.dataset.service);
    return JSON.stringify(["build",button.dataset.build,target?.projectRoot || button.dataset.projectRoot || state.selectedProject,target?.name]);
  }
  if (button.id) return button.id;
  return Object.keys(button.dataset).length ? JSON.stringify(button.dataset) : "";
}

function syncLockedButtons() {
  if (!buttonLocks.size) return;
  for (const lock of buttonLocks.values()) {
    for (const element of lock.buttons.keys()) if (!element.isConnected) lock.buttons.delete(element);
  }
  for (const button of document.querySelectorAll("button")) {
    const lock = buttonLocks.get(buttonIdentity(button));
    if (!lock) continue;
    if (!lock.buttons.has(button)) lock.buttons.set(button, button.disabled);
    button.disabled = true;
    button.setAttribute("aria-busy","true");
    button.classList.toggle("action-loading", lock.loading);
  }
}

const lockObserver = new MutationObserver(syncLockedButtons);
function lockButton(button) {
  const id = buttonIdentity(button);
  if (!id) return () => {};
  let lock = buttonLocks.get(id);
  if (!lock) {
    lock = { buttons:new Map(), count:0, loading:false };
    buttonLocks.set(id,lock);
    lockObserver.observe(document.body,{childList:true,subtree:true});
    lock.timer = setTimeout(() => { lock.loading = true; syncLockedButtons(); },150);
  }
  lock.count++;
  syncLockedButtons();
  return () => {
    if (--lock.count) return;
    clearTimeout(lock.timer);
    buttonLocks.delete(id);
    for (const [element, disabled] of lock.buttons) {
      if (!element.isConnected) continue;
      element.disabled = disabled;
      element.removeAttribute("aria-busy");
      element.classList.remove("action-loading");
    }
    if (!buttonLocks.size) lockObserver.disconnect();
  };
}

document.addEventListener("click", event => {
  const button = event.target.closest("button");
  if (buttonLocks.has(buttonIdentity(button))) {
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  actionButton = button;
  setTimeout(() => { if (actionButton === button) actionButton = null; }, 0);
}, true);
function api(url, options) {
  if (!options?.method || options.method === "GET") return requestApi(url, options);
  const key = JSON.stringify([options.method, url, options.body]);
  if (pendingSubmissions.has(key)) return pendingSubmissions.get(key);
  const unlock = lockButton(actionButton);
  const request = requestApi(url, options).finally(() => {
    pendingSubmissions.delete(key);
    unlock();
  });
  pendingSubmissions.set(key, request);
  return request;
}
async function requestApi(url, options) {
  const headers = new Headers(options && options.headers);
  if (!headers.has("x-asm-client")) headers.set("x-asm-client", "ui");
  let receiptKey;
  if (globalThis.crypto?.subtle && options?.method === "POST" && /^\/(?:api\/(?:services|projects)\/(?:build|install)|services\/(?:start|restart|stop))$/.test(url)) {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url + (options.body || "")));
    receiptKey = "asm.pending." + Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2,"0")).join("");
    try {
      const pending = JSON.parse(sessionStorage.getItem(receiptKey) || "null");
      const requestId = pending && pending.until > Date.now() ? pending.id : crypto.randomUUID();
      sessionStorage.setItem(receiptKey, JSON.stringify({id:requestId, until:Date.now()+20000}));
      headers.set("idempotency-key", requestId);
    } catch {}
  }
  const res = await fetch(url, { ...(options || {}), headers });
  if (receiptKey) { try { sessionStorage.removeItem(receiptKey); } catch {} }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || data.message || "HTTP " + res.status), {opId:data.opId});
  if (data.deduplicated === true && data.opId) {
    reusedOperations.add(data.opId);
    if (reusedOperations.size > 100) reusedOperations.delete(reusedOperations.values().next().value);
    setTimeout(() => {
      showToast("相同操作正在执行，已复用 #" + data.opId.slice(0,9), 3000);
      document.getElementById("toast").insertAdjacentHTML("beforeend", opPill(data.opId,"查看进度"));
    }, 0);
  }
  return data;
}

const QUEUE_KIND_LABELS = {
  install: "依赖安装",
  full_build: "全量编译",
  incremental_build: "增量编译",
  start: "启动",
  restart: "重启",
  compile: "编译",
  hot_reload: "热发布",
};

function findQueueTaskForService(projectRoot, serviceName) {
  const q = state.queue;
  if (!q) return null;
  const match = (t) => t.projectRoot === projectRoot && t.serviceName === serviceName;
  return (q.running || []).find(match) || (q.queued || []).find(match) || null;
}

function renderQueueChrome() {
  const q = state.queue;
  const running = q ? q.counts.running : 0;
  const queued = q ? q.counts.queued : 0;
  const active = running + queued;
  const badge = document.getElementById("queueBadge");
  if (badge) {
    badge.textContent = String(active);
    badge.classList.toggle("hidden", active <= 0);
  }
  const cap = q ? q.config.queueMaxSize : 32;
  const countEl = document.getElementById("queueSidebarCount");
  if (countEl) {
    const builds = [...(q?.running || []), ...(q?.queued || [])].filter(t => ["install","full_build","incremental_build"].includes(t.kind));
    countEl.textContent = [...new Set(builds.map(t => QUEUE_KIND_LABELS[t.kind]))].join(" · ") + (builds.length ? " " : "") + active + "/" + cap;
    countEl.classList.toggle("queue-active", active > 0);
  }
  const kpiQueue = document.getElementById("kpiQueue");
  if (kpiQueue) kpiQueue.textContent = queued + "/" + cap;
  const hint = document.getElementById("queueSidebarHint");
  if (hint) {
    const conc = q ? q.config.concurrency : 2;
    const paused = q && q.config.paused;
    hint.textContent = paused
      ? conc + " 并发 · 已暂停 · 等待 " + queued + " · 运行 " + running
      : conc + " 并发 · 等待 " + queued + " · 运行 " + running;
  }
  const card = document.getElementById("btnOpenQueueSidebar");
  if (card) card.classList.toggle("is-paused", Boolean(q && q.config.paused));
}

let refreshSequence = 0;
let lastAppliedRefresh = 0;
async function refreshAll() {
  const sequence = ++refreshSequence;
  const project = state.selectedProject;
  const snapUrl = state.selectedProject
    ? "/api/snapshot?projectRoot=" + encodeURIComponent(state.selectedProject)
    : "/api/snapshot";
  let snap;
  try {
    snap = await api(snapUrl);
  } catch {
    const [projRes, svcRes, stats, lgRes] = await Promise.all([
      api("/api/projects"),
      api(
        state.selectedProject
          ? "/services?projectRoot=" + encodeURIComponent(state.selectedProject)
          : "/services"
      ),
      api("/api/stats"),
      api("/api/launch-groups").catch(() => ({ groups: [] })),
    ]);
    snap = {
      projects: projRes.projects,
      services: svcRes.services,
      stats,
      launchGroups: lgRes.groups || [],
    };
  }
  if (sequence < lastAppliedRefresh || project !== state.selectedProject) return;
  lastAppliedRefresh = sequence;
  state.launchGroups = snap.launchGroups || [];
  state.projects = snap.projects || [];
  state.services = snap.services || [];
  state.stats = snap.stats;
  if (snap.queue) state.queue = snap.queue;
  state.middleware = snap.middleware || { items: [], total: 0, online: 0, offline: 0, checkedAt: null };

  if (state.selectedProject && !state.projects.some((p) => p.path === state.selectedProject)) {
    state.selectedProject = null;
  }

  if (savedView.log && state.services.some(s => s.projectRoot === savedView.log.projectRoot && s.name === savedView.log.serviceName)) {
    const {log} = savedView;
    savedView.log = null;
    openLogDrawer(log.projectRoot, log.serviceName);
    state.restoreLog = { ...log, scroll:Number(savedView.scroll) || 0, autoScroll:savedView.autoScroll !== false };
  }
  renderSidebar();
  renderStats();
  renderQueueChrome();
  renderMiddlewareChrome();
  renderServices();
  renderDetailDrawer();
}

function renderLocalDepsBlock(svc) {
  const items = middlewareForService(svc);
  if (!items.length) return "";
  const pills = items
    .map((it) => {
      const cls = it.online ? "is-ok" : "is-down";
      const dot = it.online ? "dot-online" : "dot-idle";
      return `<span class="mw-pill ${cls}"><span class="dot ${dot}"></span>${escapeHtml(mwLabel(it))} :${it.port}</span>`;
    })
    .join("");
  return `<div class="mw-local-deps" id="localDepsBlock">
    <div class="mw-local-deps-head">
      <span>本地依赖</span>
      <button type="button" class="icon-btn mw-refresh" id="btnDetailMwRefresh" title="刷新">↻</button>
    </div>
    <div class="mw-pills">${pills}</div>
  </div>`;
}

function renderMiddlewareChrome() {
  const wrap = document.getElementById("kpiMiddlewareWrap");
  const snap = state.middleware;
  const total = snap && typeof snap.total === "number" ? snap.total : (snap && snap.items ? snap.items.length : 0);
  if (!wrap) return;
  if (!total) {
    wrap.classList.add("hidden");
    return;
  }
  wrap.classList.remove("hidden");
  const online = snap.online != null ? snap.online : (snap.items || []).filter((i) => i.online).length;
  const offline = total - online;
  const label = document.getElementById("kpiMiddlewareLabel");
  const val = document.getElementById("kpiMiddleware");
  if (val) val.textContent = online + "/" + total;
  wrap.classList.toggle("is-down", offline > 0);
  wrap.classList.toggle("is-ok", offline === 0);
  if (label) label.textContent = offline > 0 ? "⚠ 中间件" : "中间件";
  const list = document.getElementById("mwPopoverList");
  if (list) {
    list.innerHTML = (snap.items || [])
      .map((it) => {
        const mark = it.online ? "●" : "○";
        const st = it.online ? "在线" : "未启动";
        return `<div class="mw-row ${it.online ? "is-ok" : "is-down"}">
          <div class="mw-row-left">
            <div class="mw-row-name">${mark} ${escapeHtml(mwLabel(it))} :${it.port}</div>
            <div class="mw-row-src">${escapeHtml(it.sourceFile || "")}</div>
          </div>
          <div class="mw-row-state">${st}</div>
        </div>`;
      })
      .join("");
  }
}

async function refreshMiddleware(force) {
  try {
    const qs = new URLSearchParams();
    if (state.selectedProject) qs.set("projectRoot", state.selectedProject);
    if (force) qs.set("refresh", "1");
    const q = qs.toString();
    state.middleware = await api("/api/middleware" + (q ? "?" + q : ""));
    renderMiddlewareChrome();
    renderServices();
    renderDetailDrawer();
  } catch (e) {
    showToast("中间件探测失败: " + e.message, 3500);
  }
}

function openOverviewDeps(projectRoot, serviceName) {
  const svc = state.services.find((s) => s.projectRoot === projectRoot && s.name === serviceName) || state.services.find((s) => s.projectRoot === projectRoot);
  if (svc) {
    state.selectedServiceKey = serviceKey(svc);
    state.detailTab = "overview";
    renderServices();
    renderDetailDrawer();
    const block = document.getElementById("localDepsBlock");
    if (block) block.scrollIntoView({ block: "nearest" });
  }
}

function renderStats() {
  const s = state.stats;
  if (!s) return;
  const rss = s.memoryRssMB.toFixed(1);
  const heap =
    typeof s.heapUsedMB === "number" && Number.isFinite(s.heapUsedMB)
      ? s.heapUsedMB.toFixed(1)
      : "--";
  document.getElementById("daemonPillText").textContent = "Daemon · " + rss + " MB";
  document.getElementById("daemonEndpoint").textContent = s.host + ":" + s.port;
  document.getElementById("kpiProjects").textContent = String(state.projects.length);
  document.getElementById("kpiMem").textContent = rss + " MB";
  const heapEl = document.getElementById("kpiMemHeap");
  if (heapEl) heapEl.textContent = "heap " + heap + " MB";
  const memCard = document.getElementById("kpiMemCard");
  if (memCard) {
    memCard.title = "RSS " + rss + " MB · heapUsed " + heap + " MB";
  }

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
  const context = state.projects.find(project => project.path === state.selectedProject);
  const hint = document.getElementById("titleContext");
  if (hint) hint.textContent = context
    ? (context.projectName || context.name) + " · " + context.running + "/" + context.totalServices + " 运行中"
    : "全部项目 · " + runningAll + "/" + totalAll + " 运行中";

  let html = `
    <div class="project-item ${state.selectedProject === null ? "active" : ""}" data-select-project="">
      <div class="project-item-main">
        <span class="dot ${runningAll > 0 ? "dot-online" : "dot-idle"}"></span>
        <span class="project-name">全部项目</span>
      </div>
      <div class="project-meta">
        <span class="pill-count">${runningAll}/${totalAll}</span>
      </div>
    </div>
  `;

  for (const p of state.projects) {
    const active = state.selectedProject === p.path ? "active" : "";
    const dotCls = p.unreadyCount ? "dot-unready" : p.running > 0 ? "dot-online" : "dot-idle";
    html += `
      <div class="project-item ${active}" data-select-project="${escapeHtml(p.path)}" title="${escapeHtml(p.path)}">
        <div class="project-item-main">
          <span class="dot ${dotCls}"></span>
          <span class="project-name">${escapeHtml(p.projectName || p.name)}</span>
        </div>
        <div class="project-meta">
          <span class="pill-count">${p.running}/${p.totalServices}</span>
          <button class="icon-btn" ${state.busyKeys.has("rescan:" + p.path) ? "disabled" : ""} data-rescan="${escapeHtml(p.path)}" title="重新扫描">↻</button>
          <button class="icon-btn danger" ${state.busyKeys.has("remove:" + p.path) ? "disabled" : ""} data-remove="${escapeHtml(p.path)}" title="移除项目">✕</button>
        </div>
      </div>
    `;
  }

  nav.innerHTML = html;
  renderLaunchGroupNav();

  const titleEl = document.getElementById("viewTitle");
  const subEl = document.getElementById("viewSubtitle");
  const selectedGroup = state.selectedLaunchGroupId
    ? state.launchGroups.find((g) => g.id === state.selectedLaunchGroupId)
    : null;
  if (state.editingLaunchGroup && !selectedGroup) {
    titleEl.textContent = "新建启动组";
    subEl.textContent = state.editingLaunchGroup.projectRoot || "";
  } else if (selectedGroup) {
    titleEl.textContent = "启动组 · " + selectedGroup.name;
    subEl.textContent = selectedGroup.projectRoot;
  } else if (state.selectedProject) {
    const p = state.projects.find((x) => x.path === state.selectedProject);
    titleEl.textContent = p ? p.projectName || p.name : "项目服务";
    subEl.textContent = state.selectedProject;
  } else {
    titleEl.textContent = "全部项目";
    subEl.textContent = state.projects.length
      ? state.projects.length + " 个项目已接入 MCP"
      : "点击左侧「导入项目」开始";
  }
  const startAll = document.getElementById("btnStartAll");
  const stopAll = document.getElementById("btnStopAll");
  const startGroup = document.getElementById("btnStartGroup");
  const stopGroup = document.getElementById("btnStopGroup");
  const inProject = Boolean(state.selectedProject) && !selectedGroup;
  const inGroup = Boolean(selectedGroup);
  document.getElementById("projectBuildMenu").classList.toggle("hidden", !inProject);
  if (startAll) {
    startAll.classList.toggle("hidden", !inProject);
    if (inProject) startAll.setAttribute("data-root", state.selectedProject);
  }
  if (stopAll) {
    stopAll.classList.toggle("hidden", !inProject);
    if (inProject) stopAll.setAttribute("data-root", state.selectedProject);
  }
  if (startGroup) startGroup.classList.toggle("hidden", !inGroup);
  if (stopGroup) stopGroup.classList.toggle("hidden", !inGroup);
}

function renderLaunchGroupNav() {
  const nav = document.getElementById("launchGroupNav");
  if (!nav) return;
  nav.classList.toggle("is-collapsed", Boolean(state.launchGroupsCollapsed));
  const chevron = document.getElementById("launchGroupsChevron");
  if (chevron) chevron.textContent = state.launchGroupsCollapsed ? "▸" : "▾";
  if (!state.launchGroups.length) {
    nav.innerHTML = '<div class="lg-item-meta" style="padding:4px 8px">暂无启动组</div>';
    return;
  }
  nav.innerHTML = state.launchGroups
    .map((g) => {
      const active = state.selectedLaunchGroupId === g.id ? " active" : "";
      const yaml = g.source === "yaml" ? '<span class="lg-yaml-tag">YAML</span>' : "";
      return `<div class="lg-item${active}" data-select-group="${escapeHtml(g.id)}">
        <div>
          <div class="lg-item-name">${escapeHtml(g.name)} ${yaml}</div>
          <div class="lg-item-meta">${(g.members || []).length} 个服务</div>
        </div>
      </div>`;
    })
    .join("");
}

function serviceKey(svc) {
  return svc.projectRoot + "::" + svc.name;
}

function selectionId(svc) {
  return svc.targetId || JSON.stringify([svc.projectRoot, svc.name]);
}

function findServiceByKey(key) {
  return state.services.find((s) => serviceKey(s) === key) || null;
}

function buildButton(action,label,svc) {
  const preview = svc?.readinessIssues?.find(issue=>issue.action === (action === "build" ? "full_build" : action))?.commandPreview || label;
  const busy = state.busyKeys.has(JSON.stringify([action, svc?.projectRoot || state.selectedProject, svc?.name]));
  return '<button class="btn btn-xs readiness-action" '+(busy ? 'disabled aria-busy="true"' : '')+' title="'+escapeHtml(preview)+'" data-build="'+action+'" data-service="'+escapeHtml(svc ? serviceKey(svc) : "")+'">'+label+'</button>';
}
function readinessActions(svc) {
  const task = findQueueTaskForService(svc.projectRoot,svc.name);
  if (task && (task.progress?.phase === "compiling" || ["install","full_build","incremental_build"].includes(task.kind))) {
    return buildButton("logs",(task.progress ? progressLabel(task.progress) : QUEUE_KIND_LABELS[task.kind]+"中")+" · 查看日志",svc) + (task.cancellable === true ? buildButton("cancel","取消",svc) : '<button class="btn btn-xs btn-ghost" disabled title="为避免误杀外部进程，当前任务不支持中途取消">不可取消</button>');
  }
  const recent = state.queue?.recent?.find(t=>t.serviceName === svc.name && t.projectRoot === svc.projectRoot && ["install","full_build","incremental_build"].includes(t.kind));
  if (recent?.status === "failed" && (svc.missingDependencies || svc.needsBuild)) return opPill(recent.opId || recent.id, QUEUE_KIND_LABELS[recent.kind]+"失败 · 查看日志");
  return (svc.missingDependencies ? buildButton("install","缺依赖 · 点击安装",svc) : "") + (svc.needsBuild ? '<span class="badge">未编译</span>' : "");
}
document.addEventListener("click", event => {
  const btn = event.target.closest("[data-build]");
  if (!btn) return;
  event.stopPropagation();
  const svc = btn.dataset.service ? findServiceByKey(btn.dataset.service) : null;
  if (btn.dataset.build === "dismiss") {
    state.dismissedReadiness = state.selectedProject;
    document.getElementById("readinessBanner").hidden = true;
    return;
  }
  if (btn.dataset.build === "initialize") {
    const project = state.selectedProject;
    const key = JSON.stringify(["initialize", project, null]);
    if (state.busyKeys.has(key)) return showToast("初始化正在处理中");
    state.busyKeys.add(key);
    void queueTitleBuild("install",project).then(()=>queueTitleBuild("build",project)).catch(e=>showToast(e.message))
      .finally(() => { state.busyKeys.delete(key); renderServices(); });
    return;
  }
  if (btn.dataset.build === "logs" && svc) return openLogDrawer(svc.projectRoot,svc.name);
  if (btn.dataset.build === "cancel" && svc) {
    const task = findQueueTaskForService(svc.projectRoot,svc.name);
    if (task?.cancellable === true) void api("/api/queue/"+encodeURIComponent(task.id)+"/cancel",{method:"POST"}).catch(e=>showToast(e.message));
    return;
  }
  void queueTitleBuild(btn.dataset.build, btn.dataset.projectRoot || svc?.projectRoot || state.selectedProject, svc).catch(e=>showToast(e.message));
},true);
function warnAndQueueBadges(svc, compactBuild = false) {
  const warnBadges = (svc.envWarnings || []).filter(w => !(svc.missingDependencies && w === "缺少 node_modules"))
    .map((w) => `<span class="badge badge-warn badge-must" title="运行环境提示">⚠ ${escapeHtml(w)}</span>`)
    .join("");
  const qt = findQueueTaskForService(svc.projectRoot, svc.name);
  const queueBadge = qt && !compactBuild
    ? `<span class="badge badge-queue badge-must">${qt.progress ? progressLabel(qt.progress) : qt.status === "running" ? "执行中" : "排队中"} · ${escapeHtml(QUEUE_KIND_LABELS[qt.kind] || qt.kind)}</span>`
    : "";
  const ovBadge = svc.hasOverride
    ? `<span class="badge badge-override badge-must">已覆盖</span>`
    : "";
  const pendingBadge = svc.pendingRestart
    ? `<span class="badge badge-pending badge-must">重启后生效</span>`
    : "";
  const waitBadge = svc.waitingForService ? `<span class="badge badge-waiting">等待 ${escapeHtml(svc.waitingForService)} 就绪 (<span data-wait-start="${Date.now() - (svc.waitElapsedSec || 0) * 1000}" data-wait-limit="${Number(svc.waitTimeoutSec)}">${escapeHtml(svc.waitElapsedSec)}</span>s/${escapeHtml(svc.waitTimeoutSec)}s)</span>` : svc.waitingOn
    ? `<span class="badge badge-waiting badge-must">等待依赖 · ${escapeHtml(svc.waitingOn)}</span>`
    : "";
  const mwMiss = offlineMiddlewareForService(svc);
  const mwBadge =
    mwMiss.length === 1
      ? `<span class="badge badge-mw-miss" title="${escapeHtml(mwMiss.map((m) => mwLabel(m) + " :" + m.port).join("\n"))}">缺 ${escapeHtml(mwLabel(mwMiss[0]))}</span>`
      : mwMiss.length > 1
        ? `<span class="badge badge-mw-miss" title="${escapeHtml(mwMiss.map((m) => mwLabel(m) + " :" + m.port).join("\n"))}">缺 ${mwMiss.length} 项依赖</span>`
        : "";
  const portBusy =
    hasPortConflict(svc)
      ? `<span class="badge badge-port-busy badge-must" data-open-conflict="1">端口被占</span>`
      : "";
  return (compactBuild ? "" : readinessActions(svc)) + warnBadges + queueBadge + ovBadge + pendingBadge + waitBadge + mwBadge + portBusy;
}

function renderServiceCard(svc) {
      const key = serviceKey(svc);
      const busy = state.busyKeys.has(key);
      const isRunning = svc.status === "running";
      const isStarting = svc.status === "starting" || isQueuedStart(svc);
      const isExternal = svc.status === "external_running";
      const progress = serviceProgress(svc);
      const compiling = progress?.phase === "compiling";
      const statusLabel = compiling && !isRunning ? "编译中" : serviceStatusLabel(svc);

      const isFrontend = svc.kind === "frontend";
      const isPython = svc.kind === "python";
      const isGo = svc.kind === "go";
      const profiles = Array.from(
        new Set(
          isFrontend
            ? [...(svc.scripts || []), ...(svc.activeScript ? [svc.activeScript] : []), ...(svc.defaultScript ? [svc.defaultScript] : [])]
            : [...(svc.profiles || []), ...(svc.activeProfile ? [svc.activeProfile] : [])]
        )
      );
      const selectedVal = isFrontend ? (svc.activeScript || svc.defaultScript || "") : (svc.activeProfile || "");
      const profileOptions = [
        isFrontend ? '<option value="">默认脚本</option>' : '<option value="">默认 Profile</option>',
        ...profiles.map(
          (pr) =>
            `<option value="${escapeHtml(pr)}" ${pr === selectedVal ? "selected" : ""}>${escapeHtml(pr)}</option>`
        ),
      ].join("");

      const buildBadgeCls = isFrontend
        ? "badge-pm"
        : isPython
          ? svc.pythonRuntime === "uv" || svc.buildTool === "uv"
            ? "badge-uv"
            : "badge-python"
          : isGo
            ? "badge-go"
            : svc.buildTool === "maven"
              ? "badge-maven"
              : svc.buildTool === "gradle"
                ? "badge-gradle"
                : "";
      const feBadge = isFrontend
        ? `<span class="badge badge-fe">${escapeHtml((svc.framework || "frontend").toUpperCase())}</span>`
        : isPython
          ? `<span class="badge badge-python">${escapeHtml((svc.pythonRuntime === "uv" ? "UV" : "PYTHON") + (svc.pythonFramework ? " · " + String(svc.pythonFramework).toUpperCase() : ""))}</span>`
          : isGo
            ? `<span class="badge badge-go">GO</span>`
            : "";
      const mustBadges = warnAndQueueBadges(svc, compiling);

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

      const active = state.selectedServiceKey === key ? " active" : "";
      return `
        <div class="service-card service-row${compiling ? " is-compiling" : ""}${active}" data-key="${escapeHtml(key)}" data-select-service="${escapeHtml(key)}">
          ${state.selectedLaunchGroupId ? "" : `<input type="checkbox" data-check-service="${escapeHtml(selectionId(svc))}" aria-label="选择 ${escapeHtml(projectLabel(svc.projectRoot) + " / " + svc.name)}" ${state.checkedServices.has(selectionId(svc)) ? "checked" : ""}>`}
          <div class="service-top">
            <div class="service-id">
              ${compiling ? '<div class="build-summary">' : ""}
              <span class="status-pill status-${svc.status} readiness-${escapeHtml(svc.readinessState)}" title="${escapeHtml([svc.readinessDetail,svc.readinessCheckedAt].filter(Boolean).join(" · "))}">
                <span class="dot ${isRunning ? "dot-online" : svc.status === "failed" ? "dot-offline" : "dot-idle"}"></span>
                ${statusLabel}${!compiling && (isRunning || svc.readinessState === "ownership_suspect") && readinessLabels[svc.readinessState] ? " · " + readinessLabels[svc.readinessState] : ""}
              </span>
              ${compiling ? '<div class="build-identity">' : ""}
              <span class="service-name" title="${escapeHtml(svc.name)}">${escapeHtml(svc.name)}</span>
              ${compiling ? `<small class="log-meta">${buildElapsed(progress)}${progress.quiet ? " · 暂无新输出" : ""}</small></div></div>` : ""}
              ${svc.lastFailure ? `<button class="failure-link" data-failure-key="${escapeHtml(key)}">${failureLabels[svc.lastFailure.stage]} · 看摘要</button>` : ""}
              ${svc.lastBuild ? opPill(svc.lastBuild.opId, "最近构建 · " + ({completed:"通过", failed:"失败",cancelled:"取消"}[svc.lastBuild.outcome] || "进行中")) : ""}
              ${feBadge}
              ${isPython || isGo ? "" : `<span class="badge ${buildBadgeCls}">${escapeHtml(svc.buildTool.toUpperCase())}</span>`}
              ${state.listFilter === "compare" ? `<small class="project-group-path mono">${escapeHtml(svc.projectRoot)}</small>` : ""}
              <span class="service-badges">${mustBadges}</span>
            </div>
          </div>
          <span class="spec-item">端口 <strong>${portHtml}</strong></span>
          <div class="service-actions">
            ${buildButton("build", "重新编译", svc)}
            ${
              !isRunning && !isStarting && !isExternal
                ? `<button class="btn btn-xs btn-success" ${busy ? "disabled" : ""} data-action="start" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">启动</button>`
                : ""
            }
            ${
              isStarting && serviceProgress(svc)?.phase === "compiling"
                ? "" : isRunning || isStarting
                ? `<button class="btn btn-xs btn-danger" ${state.busyKeys.has("stop:" + key) ? "disabled" : ""} data-action="stop" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">停止</button>`
                : ""
            }
            ${compiling && findQueueTaskForService(svc.projectRoot, svc.name)?.cancellable ? buildButton("cancel","取消",svc) : ""}
            <button class="btn btn-xs btn-ghost" data-action="logs" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">日志</button>
          </div>
          <select class="hidden" data-profile-for="${escapeHtml(key)}">${profileOptions}</select>
        </div>
      `;
    }

function isQueuedStart(svc) {
  const task = findQueueTaskForService(svc.projectRoot, svc.name);
  return task?.status === "running" && ["start","restart"].includes(task.kind) && !!task.progress;
}

function serviceProgress(svc) {
  return findQueueTaskForService(svc.projectRoot, svc.name)?.progress || svc.progress;
}

function progressLabel(progress) {
  if (progress.phase === "compiling") return progress.quiet ? "编译仍在运行，暂时没有新输出" : "编译中";
  if (progress.phase === "starting") return "启动中";
  return Date.now() - progress.startedAt >= 90000 ? "启动较慢 · 等待就绪" : "等待就绪";
}

function buildElapsed(progress) {
  const elapsed = Math.floor((Date.now() - progress.startedAt) / 1000);
  return `已耗时 <span data-build-start="${Number(progress.startedAt)}">${elapsed}</span> 秒`;
}

function buildDetails(progress) {
  if (progress?.phase !== "compiling") return "";
  return `<span class="log-meta">${buildElapsed(progress)}${progress.lastOutputAt ? " · 最后输出 " + fmtTime(new Date(progress.lastOutputAt).toISOString()) + " " + escapeHtml(progress.lastOutput) : ""}</span>`;
}

function serviceStatusLabel(svc) {
  const progress = serviceProgress(svc);
  if (progress) return progressLabel(progress);
  if (svc.status === "starting" && svc.uptimeSeconds >= 90) return "启动较慢 · 等待就绪 " + formatUptime(svc.uptimeSeconds);
  return STATUS_LABELS[svc.status] || svc.status;
}
const readinessLabels = { ready:"已就绪", port_listening:"端口已监听", pending:"就绪中", ownership_suspect:"进程归属存疑", unknown:"就绪状态未知" };
const failureLabels = { install:"依赖安装失败", build:"构建失败", start:"启动失败", runtime:"运行中退出", unknown:"操作失败" };
let operationView;
let operationRequest = 0;
const reusedOperations = new Set();
function breadcrumb(s) {
  return `<span class="target-project">${escapeHtml(s.projectName || projectLabel(s.projectRoot))} / </span><strong class="target-service">${escapeHtml(s.serviceName || s.name)}</strong>`;
}
function opPill(id, label) {
  return id ? `<button class="op-pill" title="${escapeHtml(id)}" data-operation="${escapeHtml(id)}">${escapeHtml(label || "#" + id.slice(0,9))}</button>` : "";
}
function failureCard(f) {
  if (!f) return "";
  const exit = f.exitCode == null ? "退出码未知" : "exit " + f.exitCode;
  return `<section class="failure-card" tabindex="-1"><strong>${failureLabels[f.stage]}</strong> · ${escapeHtml(exit)} ${opPill(f.opId)}
    <pre title="${escapeHtml(f.firstFatalError)}">${escapeHtml(f.firstFatalError || "未提取到明确致命错误行，请查看本次完整日志")}</pre>
    ${f.suggestion ? "<p>" + escapeHtml(f.suggestion) + "</p>" : ""}${opPill(f.opId,"查看本次日志")} <button class="btn btn-xs btn-ghost" data-copy-summary="${escapeHtml([f.opId,failureLabels[f.stage],exit,f.firstFatalError].filter(Boolean).join("\n"))}">复制摘要</button></section>`;
}
function renderDetailDrawer() {
  const drawer = document.getElementById("detailDrawer");
  const body = document.getElementById("detailBody");
  if (!drawer || !body) return;
  const svc = state.selectedServiceKey ? findServiceByKey(state.selectedServiceKey) : null;
  if (!svc) {
    renderPortConflictBanner(null);
    drawer.classList.add("hidden");
    return;
  }
  drawer.classList.remove("hidden");
  const key = serviceKey(svc);
  const busy = state.busyKeys.has(key);
  const isFrontend = svc.kind === "frontend";
  const isRunning = svc.status === "running";
  const isStarting = svc.status === "starting" || isQueuedStart(svc);
  const isExternal = svc.status === "external_running";
  document.getElementById("detailTitle").textContent = svc.name;
  document.getElementById("detailSubtitle").innerHTML = breadcrumb(svc) + (svc.lastOperation ? " · 最近操作 " + opPill(svc.lastOperation.opId) + ` <button class="btn btn-xs btn-ghost" data-copy-summary="${escapeHtml(svc.lastOperation.opId)}">复制</button>` : "");
  const headBadges = document.getElementById("detailHeadBadges");
  if (headBadges) {
    headBadges.innerHTML =
      (svc.hasOverride ? '<span class="badge badge-override">已覆盖</span>' : "") +
      (svc.pendingRestart ? '<span class="badge badge-pending">重启后生效</span>' : "");
  }
  document.querySelectorAll("[data-detail-tab]").forEach((el) => {
    el.classList.toggle("active", el.getAttribute("data-detail-tab") === state.detailTab);
  });
  renderPortConflictBanner(svc);
  if (state.detailTab === "overrides") {
    body.innerHTML = renderOverrideForm(svc);
    return;
  }
  const profiles = Array.from(
    new Set(
      isFrontend
        ? [...(svc.scripts || []), ...(svc.activeScript ? [svc.activeScript] : []), ...(svc.defaultScript ? [svc.defaultScript] : [])]
        : [...(svc.profiles || []), ...(svc.activeProfile ? [svc.activeProfile] : [])]
    )
  );
  const selectedVal = isFrontend ? (svc.activeScript || svc.defaultScript || "") : (svc.activeProfile || "");
  const profileOptions = [
    isFrontend ? '<option value="">默认脚本</option>' : '<option value="">默认 Profile</option>',
    ...profiles.map((pr) => `<option value="${escapeHtml(pr)}" ${pr === selectedVal ? "selected" : ""}>${escapeHtml(pr)}</option>`),
  ].join("");
  const portHtml =
    isRunning || isExternal
      ? `<a class="port-link mono" href="http://127.0.0.1:${svc.port}" target="_blank">:${svc.port}</a>`
      : `<span class="mono">:${svc.port}</span>`;
  const restartNow =
    svc.pendingRestart && isRunning
      ? `<button class="btn btn-sm btn-primary" ${busy ? "disabled" : ""} data-action="restart" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">立即重启</button>`
      : "";
  body.innerHTML = `
    ${failureCard(operationView && operationView.targetId === svc.targetId ? operationView.failureSummary : svc.lastFailure)}
    <div class="ready-diagnostics"><div>进程状态　${escapeHtml(STATUS_LABELS[svc.processState || svc.status])} · PID ${escapeHtml(svc.pid ?? "未知")} · ${formatUptime(svc.uptimeSeconds)}</div>
    <div>就绪状态　${svc.status === "starting" ? serviceStatusLabel(svc) + " · " : ""}${readinessLabels[svc.readinessState] || "未知"} · ${escapeHtml(svc.readinessDetail)}</div>
    ${buildDetails(serviceProgress(svc))}
    <div>检测时间　${svc.readinessCheckedAt ? fmtTime(svc.readinessCheckedAt) : "未知"} <button class="btn btn-xs btn-ghost" aria-label="重新检测" data-recheck title="重新检测">↻</button></div>
    ${svc.readinessState === "ownership_suspect" ? `<div class="ownership-warning">受管 PID ${escapeHtml(svc.managedPid ?? "未知")} · 监听 PID ${escapeHtml(svc.listenerPid ?? "未知")}</div>` : ""}</div>
    ${svc.missingDependencies || svc.needsBuild ? '<div class="readiness-guide">'+(svc.readinessIssues || []).map(issue=>'<small class="mono">'+escapeHtml(issue.commandPreview || issue.label)+'</small>').join("")+'</div>' : ""}
    <div class="service-badges">${warnAndQueueBadges(svc)}</div>
    <div class="service-specs">
      <span class="spec-item">端口: <strong>${portHtml}</strong></span>
      <span class="spec-item">PID: <strong class="mono">${svc.pid ?? svc.externalProcess?.pid ?? "-"}</strong></span>
      ${svc.debugPort ? `<span class="spec-item">JDWP: <strong class="mono">:${svc.debugPort}</strong></span>` : ""}
      ${svc.arthasAttached ? `<span class="badge badge-arthas">Arthas :${svc.arthasHttpPort || ""}</span>` : ""}
      <span class="spec-item">运行时长: <strong class="mono">${formatUptime(svc.uptimeSeconds)}</strong></span>
      <span class="spec-item">模块: <strong class="mono">${escapeHtml(svc.modulePath)}</strong></span>
    </div>
    ${paramChipsFor(svc)}
    ${renderLocalDepsBlock(svc)}
    <select class="select select-sm" data-profile-for="${escapeHtml(key)}">${profileOptions}</select>
    <div class="service-actions" style="flex-wrap:wrap">
      ${buildButton("install","安装依赖",svc)}
      ${restartNow}
      ${
        !isRunning && !isStarting && !isExternal
          ? `<button class="btn btn-sm btn-success" ${busy ? "disabled" : ""} data-action="start" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">启动</button>` +
            (isFrontend ? "" : ` <button class="btn btn-sm btn-secondary" ${busy ? "disabled" : ""} data-action="debug" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">Debug</button>`)
          : ""
      }
      ${
        isRunning
          ? `<button class="btn btn-sm btn-secondary" ${busy ? "disabled" : ""} data-action="restart" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">重启</button>` : ""
      }
      ${isStarting && serviceProgress(svc)?.phase === "compiling" ? "" : isRunning || isStarting ? `<button class="btn btn-sm btn-danger" ${state.busyKeys.has("stop:" + key) ? "disabled" : ""} data-action="stop" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">停止</button>`
          : ""
      }
      ${
        ["maven","gradle"].includes(svc.buildTool)
          ? buildButton("incremental","增量编译",svc) +
            (isRunning
              ? ` <button class="btn btn-sm btn-accent" ${busy ? "disabled" : ""} data-action="hot-reload" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">热发布</button>`
              : "") +
            (svc.arthasAttached
              ? ` <button class="btn btn-sm btn-ghost danger-text" ${busy ? "disabled" : ""} data-action="debug-detach" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">断开 Debug</button>`
              : "")
          : ""
      }
      <button class="btn btn-sm btn-ghost" data-action="health" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">健康检查</button>
      <button class="btn btn-sm btn-ghost" data-action="logs" data-root="${escapeHtml(svc.projectRoot)}" data-name="${escapeHtml(svc.name)}">日志</button>
    </div>
  `;
}

function hasPortConflict(svc) {
  if (!svc) return false;
  if (svc.managedPid && svc.listenerPid === svc.managedPid) return false;
  if (svc.status === "starting" || svc.status === "running") {
    return !!(svc.managedPid && svc.listenerPid && svc.readinessState === "ownership_suspect");
  }
  return svc.status === "external_running" || !!svc.portOccupant;
}

function diagnoseServicePort(svc) {
  return api("/api/ports/diagnose?" + new URLSearchParams({projectRoot: svc.projectRoot, serviceName: svc.name}));
}

function renderPortConflictBanner(svc) {
  const el = document.getElementById("detailConflict");
  if (!el) return;
  const pid = svc?.listenerPid || svc?.portOccupant?.pid || svc?.externalProcess?.pid;
  let view = state.portOccupantCache;
  if (view?.svc !== svc || view?.pid !== pid || view?.port !== svc?.port || !hasPortConflict(svc)) {
    state.portOccupantCache = view = null;
    state.portKillArmed = null;
  }
  if (!hasPortConflict(svc) || view?.vacant) {
    el.classList.add("hidden");
    el.innerHTML = "";
    return;
  }
  el.classList.remove("hidden");
  if (!view) {
    view = state.portOccupantCache = { svc, pid, port: svc.port, occupant: null };
    void loadPortOccupant(view);
  }
  const occ = view.occupant;
  const displayPid = occ?.pid || pid;
  const canKill = occ?.canKill && occ.pid;
  const deny = occ && occ.denyReason;
  const armed = state.portKillArmed && state.portKillArmed.key === serviceKey(svc);
  const armedAction = armed ? state.portKillArmed.action : "";
  const armedPid = armed ? state.portKillArmed.pid : null;
  const releaseLabel = armed && armedAction === "release" ? `确认终止 PID ${armedPid}?` : "释放端口";
  const startLabel = armed && armedAction === "release-start" ? `确认终止 PID ${armedPid}?` : "释放并启动";
  el.innerHTML = `
    <div><strong>端口 ${svc.port} 被占用</strong> · ${escapeHtml((occ && occ.processName) || "未知进程")} · PID ${displayPid || "?"}</div>
    ${occ && occ.commandLine ? `<div class="conflict-cmd">${escapeHtml(occ.commandLine)}</div>` : ""}
    ${deny ? `<div class="ov-hint">${escapeHtml(deny)}</div>` : ""}
    <div class="port-conflict-actions">
      <button class="btn btn-xs btn-danger-outline" data-port-action="release" ${!canKill ? "disabled" : ""}>${releaseLabel}</button>
      <button class="btn btn-xs btn-danger-outline" data-port-action="release-start" ${!canKill ? "disabled" : ""}>${startLabel}</button>
    </div>
  `;

}

function isCurrentPortView(view) {
  if (!view || view !== state.portOccupantCache) return false;
  const svc = findServiceByKey(state.selectedServiceKey);
  return svc === view.svc && svc.port === view.port && hasPortConflict(svc)
    && (svc.listenerPid || svc.portOccupant?.pid || svc.externalProcess?.pid) === view.pid;
}

async function loadPortOccupant(view) {
  try {
    const { occupant } = await diagnoseServicePort(view.svc);
    if (!isCurrentPortView(view)) return;
    if (!occupant) {
      view.vacant = true;
      state.portKillArmed = null;
      renderPortConflictBanner(view.svc);
      return;
    }
    if (occupant.port === view.port && (!view.pid || occupant.pid === view.pid)) {
      view.occupant = occupant;
      renderPortConflictBanner(view.svc);
    }
  } catch {
    // 诊断不可用时保留快照提示，禁用释放按钮。
  }
}

function isPlaintextOverrideDraft(key) {
  return Boolean(state.overrideDraft && state.overrideDraft.key === key && state.overrideDraft.plaintext);
}

function overrideDraftFromApi(svc, ov) {
  const rec = ov && typeof ov === "object" ? ov : {};
  const env = rec.env && typeof rec.env === "object" ? rec.env : {};
  return {
    key: serviceKey(svc),
    plaintext: true,
    port: rec.port != null && rec.port !== "" ? String(rec.port) : "",
    profile: rec.profile || rec.script || "",
    programArgs: Array.isArray(rec.programArgs) ? rec.programArgs.join(" ") : "",
    jvmArgs: Array.isArray(rec.jvmArgs) ? rec.jvmArgs.join("\n") : "",
    envRows: Object.keys(env).length
      ? Object.entries(env).map(([k, v]) => ({ key: k, value: v == null ? "" : String(v) }))
      : [{ key: "", value: "" }],
  };
}

async function ensureOverrideDraft(svc) {
  const key = serviceKey(svc);
  if (isPlaintextOverrideDraft(key)) return;
  if (state.overrideLoadingKey === key) return;
  state.overrideLoadingKey = key;
  try {
    const res = await api(
      "/api/overrides?projectRoot=" +
        encodeURIComponent(svc.projectRoot) +
        "&serviceName=" +
        encodeURIComponent(svc.name)
    );
    if (state.selectedServiceKey !== key) return;
    state.overrideDraft = overrideDraftFromApi(svc, res.override || {});
  } catch {
    if (state.selectedServiceKey !== key) return;
    state.overrideDraft = overrideDraftFromApi(svc, {});
  } finally {
    if (state.overrideLoadingKey === key) state.overrideLoadingKey = null;
  }
  if (state.selectedServiceKey === key && state.detailTab === "overrides") renderDetailDrawer();
}

function renderOverrideForm(svc) {
  const key = serviceKey(svc);
  if (!isPlaintextOverrideDraft(key)) {
    void ensureOverrideDraft(svc);
    return `<div class="ov-hint">正在加载参数覆盖…</div>`;
  }
  const ov = state.overrideDraft;
  const isFrontend = svc.kind === "frontend";
  const envRows = ov.envRows
    .map(
      (row, i) => `<div class="ov-env-row">
        <input class="input" data-env-key="${i}" placeholder="Key" value="${escapeHtml(row.key || "")}" />
        <input class="input" data-env-val="${i}" placeholder="Value" value="${escapeHtml(row.value || "")}" />
        <button type="button" class="btn btn-xs btn-ghost" data-env-del="${i}">×</button>
      </div>`
    )
    .join("");
  const resetArmed = state.overrideResetArmed === key;
  const portPlaceholder = svc.port != null ? String(svc.port) : "";
  return `<form class="ov-form" id="overrideForm">
    <div class="ov-field"><label>端口</label><input class="input ov-port" type="number" id="ovPort" min="1" max="65535" value="${escapeHtml(ov.port)}" placeholder="${escapeHtml(portPlaceholder)}" /></div>
    <div class="ov-field"><label>${isFrontend ? "脚本" : "Profile"}</label><input class="input" id="ovProfile" value="${escapeHtml(ov.profile || "")}" /></div>
    <div class="ov-field"><label>Program 参数</label><input class="input" id="ovProgramArgs" value="${escapeHtml(ov.programArgs || "")}" /></div>
    <div class="ov-field"><label>环境变量</label>${envRows}
      <button type="button" class="btn btn-xs btn-ghost" id="ovEnvAdd">+ 添加</button>
    </div>
    <div class="ov-field"><label>JVM 参数</label><textarea class="input ov-jvm" id="ovJvmArgs" placeholder="按空白拆分，支持单双引号；也可一行一个。例：-Xmx512m -Dfoo=&quot;bar baz&quot;">${escapeHtml(ov.jvmArgs || "")}</textarea></div>
    ${svc.pendingRestart ? '<div class="ov-hint">服务正在运行，保存后需重启生效</div>' : ""}
    <div class="ov-actions">
      <button type="button" class="btn btn-primary" id="ovSave">保存覆盖</button>
      <button type="button" class="btn btn-ghost" id="ovReset">${resetArmed ? "确认恢复默认？" : "恢复默认"}</button>
    </div>
  </form>`;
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
    : '<div class="group-empty">该项目下暂无匹配的应用服务</div>';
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
          <button class="btn btn-xs btn-secondary" data-build="build" data-project-root="${escapeHtml(project.path)}" ${state.busyKeys.has(JSON.stringify(["build",project.path,null])) ? "disabled" : ""}>重新编译项目</button>
          <button class="btn btn-xs btn-success" data-action="start-all" data-root="${escapeHtml(project.path)}" title="将已停止服务按队列并发逐个启动">全部启动</button>
          <button class="btn btn-xs btn-ghost" data-action="stop-all" data-root="${escapeHtml(project.path)}" title="立即停止本项目受管运行中的服务（不排队）">全部停止</button>
          <button class="btn btn-xs btn-ghost" ${state.busyKeys.has("rescan:" + project.path) ? "disabled" : ""} data-rescan="${escapeHtml(project.path)}">重新扫描</button>
          <button class="btn btn-xs btn-ghost danger-text" ${state.busyKeys.has("remove:" + project.path) ? "disabled" : ""} data-remove="${escapeHtml(project.path)}">移除项目</button>
        </div>
      </header>
      <div class="project-group-body">${cards}</div>
    </section>
  `;
}

function paramChipsFor(svc) {
  const chips = [];
  if (svc.jvmArgs && svc.jvmArgs.length > 0) {
    chips.push(`<span class="param-chip mono" title="${escapeHtml(svc.jvmArgs.join(" "))}">VM: ${escapeHtml(svc.jvmArgs.slice(0, 2).join(" "))}${svc.jvmArgs.length > 2 ? " +" + (svc.jvmArgs.length - 2) : ""}</span>`);
  }
  if (svc.programArgs && svc.programArgs.length > 0) {
    chips.push(`<span class="param-chip mono" title="${escapeHtml(svc.programArgs.join(" "))}">Args: ${escapeHtml(svc.programArgs.slice(0, 2).join(" "))}</span>`);
  }
  if (svc.envKeys && svc.envKeys.length > 0) {
    chips.push(`<span class="param-chip mono" title="${escapeHtml(svc.envKeys.join(", "))}">Env: ${svc.envKeys.length} 项</span>`);
  }
  return chips.length ? `<div class="idea-params-row">${chips.join("")}</div>` : "";
}

function renderServices() {
  renderLogServiceTabs();
  const banner = document.getElementById("readinessBanner");
  const count = state.services.filter(s=>s.projectRoot === state.selectedProject && (s.missingDependencies || s.needsBuild)).length;
  if (!count || state.dismissedReadiness !== state.selectedProject) state.dismissedReadiness = null;
  banner.hidden = !count || state.dismissedReadiness === state.selectedProject;
  const projectServices = state.services.filter(s => s.projectRoot === state.selectedProject);
  banner.innerHTML = count ? "缺少依赖 " + projectServices.filter(s => s.missingDependencies).length + " · 未编译 " + projectServices.filter(s => s.needsBuild).length + " "+buildButton("initialize","一键安装并编译")+buildButton("install","安装项目依赖")+buildButton("build","全量编译项目")+buildButton("dismiss","收起") : "";
  const container = document.getElementById("servicesContainer");
  const query = (document.getElementById("serviceSearch").value || "").trim().toLowerCase();
  const filtered = state.services.filter((s) => {
    const lf = state.listFilter || "all";
    if (lf === "compare" && !state.services.some(other => other.name === s.name && other.projectRoot !== s.projectRoot)) return false;
    if (lf === "deps" && !s.missingDependencies || lf === "unbuilt" && !s.needsBuild) return false;
    if (lf === "running" && s.status !== "running") return false;
    if (lf === "failed" && s.status !== "failed") return false;
    if (lf === "backend" && s.kind === "frontend") return false;
    if (lf === "frontend" && s.kind !== "frontend") return false;
    if (state.statusFilter && s.status !== state.statusFilter) return false;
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

  const visibleServices = state.selectedLaunchGroupId ? [] : filtered.filter(s =>
    (!state.selectedProject || s.projectRoot === state.selectedProject) && !state.collapsedProjects.has(s.projectRoot));
  updateSelectionBar(visibleServices);

  document.getElementById("serviceCountBadge").textContent = String(filtered.length);

  if (state.projects.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <h3>三步开始本地服务联调</h3>
        <p>先检测运行环境，再导入首个项目，最后一键接入 Cursor / Claude Code。</p>
        <div class="empty-guide">
          <div class="empty-guide-step">
            <div class="empty-guide-num">1</div>
            <div>
              <h4>检测运行环境</h4>
              <p>先确认本机 JDK / Maven / Node / Python（uv / venv / poetry）/ Go 是否齐全，避免导入后才发现无法启动。</p>
              <button class="btn btn-primary" onclick="openSettings('env')">打开运行环境</button>
            </div>
          </div>
          <div class="empty-guide-step">
            <div class="empty-guide-num">2</div>
            <div>
              <h4>导入首个项目</h4>
              <p>优先读取 IntelliJ IDEA 运行配置，按项目分组隔离同名服务。</p>
              <button class="btn btn-secondary" onclick="openImportModal()">+ 导入项目</button>
            </div>
          </div>
          <div class="empty-guide-step">
            <div class="empty-guide-num">3</div>
            <div>
              <h4>一键接入 Cursor / Claude Code</h4>
              <p>探测现有 MCP 配置，备份后增量合并，不覆盖其他服务。</p>
              <button class="btn btn-ghost" onclick="openMcpModal()">打开 MCP 接入</button>
            </div>
          </div>
        </div>
      </div>
    `;
    return;
  }

  if (state.selectedLaunchGroupId) {
    container.innerHTML = renderLaunchGroupMain();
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

let selectionScope = state.selectedProject;
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) return;
  try { localStorage.setItem("asm.serviceView", JSON.stringify({root:state.selectedProject, selected:[...state.checkedServices], log:state.activeLogService, autoScroll:state.logAutoScroll, scroll:document.getElementById("logBody").scrollTop})); } catch {}
});
let selectableServices = [];

function updateSelectionBar(services) {
  if (selectionScope !== state.selectedProject) state.checkedServices.clear();
  selectionScope = state.selectedProject;
  selectableServices = services;
  const keys = new Set(services.map(selectionId));
  for (const key of state.checkedServices) if (!keys.has(key)) state.checkedServices.delete(key);
  const count = state.checkedServices.size;
  const bar = document.getElementById("selectionBar");
  bar.hidden = !keys.size;
  const all = document.getElementById("selectVisibleServices");
  all.checked = count > 0 && count === keys.size;
  all.indeterminate = count > 0 && count < keys.size;
  document.getElementById("selectionCount").textContent = "已选 " + count + " 项";
  for (const btn of bar.querySelectorAll("button")) btn.disabled = !count;
}

document.getElementById("servicesContainer").addEventListener("change", event => {
  const key = event.target.dataset.checkService;
  if (!key) return;
  if (event.target.checked) state.checkedServices.add(key);
  else state.checkedServices.delete(key);
  updateSelectionBar(selectableServices);
});

document.getElementById("selectVisibleServices").addEventListener("change", event => {
  state.checkedServices = new Set(event.target.checked ? selectableServices.map(selectionId) : []);
  renderServices();
});

async function postServiceAction(action, projectRoot, serviceName, profile, debug) {
  return api("/services/" + action, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectRoot, serviceName, profile, debug }),
  });
}

let closeConfirmation;
function confirmBeside(anchor, description) {
  closeConfirmation?.();
  if (!(anchor instanceof HTMLElement) || !anchor.isConnected) return Promise.resolve(false);
  return new Promise(resolve => {
    const box = document.createElement("div");
    box.className = "action-confirm";
    box.setAttribute("role", "alertdialog");
    box.setAttribute("aria-label", description);
    const text = document.createElement("div");
    text.textContent = description;
    const cancel = document.createElement("button");
    cancel.className = "btn";
    cancel.textContent = "取消";
    const yes = document.createElement("button");
    yes.className = "btn danger-text";
    yes.textContent = "确认";
    box.append(text, cancel, yes);
    document.body.append(box);
    const rect = anchor.getBoundingClientRect();
    box.style.left = Math.max(4, Math.min(innerWidth - box.offsetWidth - 4, rect.left)) + "px";
    box.style.top = (rect.bottom + box.offsetHeight + 6 < innerHeight ? rect.bottom + 4 : Math.max(0, rect.top - box.offsetHeight - 4)) + "px";
    let timer;
    const abort = new AbortController();
    const finish = ok => {
      closeConfirmation = undefined;
      clearTimeout(timer);
      abort.abort();
      box.remove();
      if (anchor.isConnected) anchor.focus();
      if (ok && anchor.isConnected) {
        actionButton = anchor;
        setTimeout(() => { if (actionButton === anchor) actionButton = null; }, 0);
      }
      resolve(ok && anchor.isConnected);
    };
    closeConfirmation = () => finish(false);
    cancel.onclick = closeConfirmation;
    yes.onclick = () => finish(true);
    cancel.focus();
    document.addEventListener("pointerdown", event => {
      if (!box.contains(event.target)) finish(false);
    }, { capture:true, signal:abort.signal });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape") finish(false);
    }, { signal:abort.signal });
    const check = () => {
      if (abort.signal.aborted) return;
      clearTimeout(timer);
      if (!box.matches(":hover, :focus-within")) timer = setTimeout(() => finish(false), 8000);
    };
    box.onpointerleave = check;
    box.onfocusout = () => queueMicrotask(check);
    box.onfocusin = box.onpointerenter = () => clearTimeout(timer);
  });
}

document.getElementById("selectionBar").addEventListener("click", event => {
  const action = event.target.closest("[data-selection]")?.dataset.selection;
  if (action) void handleCheckedServices(action);
});

async function handleCheckedServices(action) {
  if (state.activityView !== "services" || selectionScope !== state.selectedProject || state.selectedLaunchGroupId) return;
  if (action === "clear") {
    state.checkedServices.clear();
    renderServices();
    return;
  }
  const selected = selectableServices.filter(s => state.checkedServices.has(selectionId(s)));
  const targets = selected.filter(s => !state.busyKeys.has(serviceKey(s)) &&
    !s.ownershipSuspect && s.readinessState !== "ownership_suspect" &&
    (action === "start" ? ["failed", "stopped"].includes(s.status) : s.status === "running"));
  if (!targets.length) return showToast("当前状态不可执行，已跳过 " + selected.length + " 项");
  if (action !== "start") {
    if (!await confirmBeside(document.activeElement, (action === "stop" ? "停止 " : "重启 ") + targets.length + " 个已选服务？")) return;
  }
  for (const svc of targets) state.busyKeys.add(serviceKey(svc));
  renderServices();
  const results = await Promise.allSettled(targets.map(s => {
    const profile = document.querySelector(`[data-profile-for="${CSS.escape(serviceKey(s))}"]`)?.value || undefined;
    return postServiceAction(action, s.projectRoot, s.name, action === "stop" ? undefined : profile);
  }));
  let completed = 0, reused = 0;
  const failures = [];
  results.forEach((result, i) => {
    const svc = targets[i];
    state.busyKeys.delete(serviceKey(svc));
    const value = result.status === "fulfilled" ? result.value : {};
    if (value.deduplicated && value.state !== "finished") reused++;
    else if (action === "stop" ? value.stopped : value.ready) completed++;
    else failures.push(projectLabel(svc.projectRoot) + " / " + svc.name + " " + (value.message || result.reason?.message || "未完成"));
  });
  showToast(`完成 ${completed}，复用在途 ${reused}，跳过 ${selected.length - targets.length}，失败或未就绪 ${failures.length}` +
    (failures.length ? " · " + failures[0] : ""), 5500);
  await refreshAll();
}

function findCyclePath(members) {
  const graph = {};
  members.forEach((m) => {
    graph[m.serviceName] = m.dependsOn || [];
  });
  const visiting = new Set();
  const visited = new Set();
  const stack = [];
  function visit(node) {
    if (visiting.has(node)) {
      const idx = stack.indexOf(node);
      const cycle = idx >= 0 ? stack.slice(idx) : [node];
      cycle.push(node);
      return cycle;
    }
    if (visited.has(node)) return null;
    visiting.add(node);
    stack.push(node);
    for (const dep of graph[node] || []) {
      if (!graph[dep]) continue;
      const found = visit(dep);
      if (found) return found;
    }
    stack.pop();
    visiting.delete(node);
    visited.add(node);
    return null;
  }
  for (const name of Object.keys(graph)) {
    const found = visit(name);
    if (found) return found.join(" -> ");
  }
  return null;
}

function topoOrderMembers(members) {
  const names = (members || []).map((m) => m.serviceName);
  const indegree = {};
  const dependents = {};
  for (const m of members || []) {
    indegree[m.serviceName] = indegree[m.serviceName] || 0;
    for (const dep of m.dependsOn || []) {
      if (!names.includes(dep)) continue;
      indegree[m.serviceName] = (indegree[m.serviceName] || 0) + 1;
      (dependents[dep] = dependents[dep] || []).push(m.serviceName);
    }
  }
  const queue = names.filter((n) => !indegree[n]);
  const order = [];
  while (queue.length) {
    const n = queue.shift();
    order.push(n);
    for (const d of dependents[n] || []) {
      indegree[d] -= 1;
      if (indegree[d] === 0) queue.push(d);
    }
  }
  return order.length === names.length ? order : names;
}

setInterval(() => {
  document.querySelectorAll("[data-build-start]").forEach(el => { el.textContent = String(Math.floor((Date.now() - Number(el.dataset.buildStart)) / 1000)); });
  document.querySelectorAll("[data-wait-start]").forEach(el => {
    el.textContent = String(Math.min(Number(el.dataset.waitLimit), Math.floor((Date.now() - Number(el.dataset.waitStart)) / 1000)));
  });
}, 1000);

function renderLaunchGroupMain() {
  if (state.editingLaunchGroup) {
    const group =
      state.launchGroups.find((g) => g.id === state.selectedLaunchGroupId) || {
        id: state.editingLaunchGroup.id || "",
        name: state.editingLaunchGroup.name || "",
        projectRoot: state.editingLaunchGroup.projectRoot || "",
        members: state.editingLaunchGroup.members || [],
        source: "ui",
      };
    return renderLaunchGroupEditor(group);
  }
  const group = state.launchGroups.find((g) => g.id === state.selectedLaunchGroupId);
  if (!group) return '<div class="empty-state"><h3>启动组不存在</h3></div>';
  const members = group.members || [];
  const order = topoOrderMembers(members);
  const rows = order
    .map((serviceName, i) => {
      const m = members.find((x) => x.serviceName === serviceName) || { serviceName, dependsOn: [] };
      const svc = state.services.find((s) => s.projectRoot === group.projectRoot && s.name === m.serviceName);
      const deps = (m.dependsOn || []).map((d) => `<span class="lg-dep-chip">依赖: ${escapeHtml(d)}</span>`).join(" ");
      const card = svc ? renderServiceCard(svc) : `<div class="service-card service-row"><span class="service-name">${escapeHtml(m.serviceName)}</span></div>`;
      return `<div class="lg-order">#${i + 1}</div>${deps ? `<div>${deps}</div>` : ""}${card}`;
    })
    .join("");
  const editBtn = `<button class="btn btn-xs btn-ghost" data-edit-group="${escapeHtml(group.id)}">${group.source === "yaml" ? "另存为可编辑组" : "编辑"}</button>`;
  const delBtn =
    group.source === "ui"
      ? `<button class="btn btn-xs btn-ghost danger-text" data-delete-group="${escapeHtml(group.id)}">删除</button>`
      : "";
  return `<div class="lg-editor">
    <div style="display:flex;gap:8px;align-items:center">${editBtn}${delBtn}
      <span class="lg-item-meta">${group.source === "yaml" ? "来自 .app-services-mcp.yaml（只读）" : "保存在本地 groups.json"}</span>
    </div>
    ${rows || '<div class="group-empty">组内暂无服务</div>'}
  </div>`;
}

function renderLaunchGroupEditor(group) {
  const draft = state.editingLaunchGroup;
  const projectServices = state.services.filter((s) => s.projectRoot === (draft.projectRoot || group.projectRoot));
  const selected = new Set((draft.members || []).map((m) => m.serviceName));
  const cycle = findCyclePath(draft.members || []);
  const projectOpts = state.projects
    .map(
      (p) =>
        `<option value="${escapeHtml(p.path)}" ${p.path === draft.projectRoot ? "selected" : ""}>${escapeHtml(p.projectName || p.name)}</option>`
    )
    .join("");
  const rows = projectServices
    .map((s) => {
      const member = (draft.members || []).find((m) => m.serviceName === s.name) || { serviceName: s.name, dependsOn: [] };
      const checked = selected.has(s.name) ? "checked" : "";
      const depOpts = projectServices
        .filter((x) => x.name !== s.name)
        .map((x) => {
          const on = (member.dependsOn || []).includes(x.name);
          return `<label style="margin-right:8px"><input type="checkbox" data-lg-dep="${escapeHtml(s.name)}" value="${escapeHtml(x.name)}" ${on ? "checked" : ""}/> ${escapeHtml(x.name)}</label>`;
        })
        .join("");
      const chips = (member.dependsOn || []).map((d) => `<span class="lg-dep-chip">依赖: ${escapeHtml(d)}</span>`).join(" ");
      const rowCycle = cycle && cycle.includes(s.name) ? " has-cycle" : "";
      return `<div class="lg-member-row${rowCycle}">
        <label><input type="checkbox" data-lg-member="${escapeHtml(s.name)}" ${checked}/> ${escapeHtml(s.name)}</label>
        ${checked ? `<div>${chips || ""}<div style="font-size:11px;color:var(--text-dim);margin-top:4px">dependsOn ${depOpts || "（无可选）"}</div></div>` : ""}
      </div>`;
    })
    .join("");
  return `<div class="lg-editor">
    <label>就绪等待 (秒) <input id="readyTimeoutSec" type="number" min="0" step="1" value="${draft.readyTimeoutSec ?? 0}"></label>
    <div class="ov-field"><label>名称</label><input class="input" id="lgNameInput" value="${escapeHtml(draft.name || "")}" /></div>
    <div class="ov-field"><label>项目</label><select class="select" id="lgProjectInput">${projectOpts}</select></div>
    ${cycle ? `<div class="lg-cycle-msg">循环依赖: ${escapeHtml(cycle)}</div>` : ""}
    ${rows}
    <div class="ov-actions">
      <button class="btn btn-primary" id="btnSaveLaunchGroup" ${cycle ? "disabled" : ""}>保存</button>
      <button class="btn btn-ghost" id="btnCancelLaunchGroup">取消</button>
    </div>
  </div>`;
}

async function handleProjectBatchAction(action, projectRoot, opts) {
  const svcs = projectRoot
    ? state.services.filter((s) => s.projectRoot === projectRoot)
    : state.services;
  if (action === "start-all") {
    const targets = svcs.filter((s) => !state.busyKeys.has(serviceKey(s)) && (s.status === "stopped" || s.status === "failed"));
    if (targets.length === 0) {
      showToast("没有可启动的已停止服务");
      return;
    }
    for (const s of targets) state.busyKeys.add(s.projectRoot + "::" + s.name);
    renderServices();
    const conc = state.queue && state.queue.config ? state.queue.config.concurrency : 2;
    showToast(`已将 ${targets.length} 个服务提交到任务队列（并发 ${conc}）`);
    const results = await Promise.allSettled(
      targets.map((s) => {
        const key = s.projectRoot + "::" + s.name;
        const profEl = document.querySelector(`[data-profile-for="${CSS.escape(key)}"]`);
        const profile = profEl && profEl.value ? profEl.value : undefined;
        return api("/services/start", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ projectRoot: s.projectRoot, serviceName: s.name, profile }),
        });
      })
    );
    for (const s of targets) state.busyKeys.delete(s.projectRoot + "::" + s.name);
    const failed = results.filter((r) => r.status === "rejected").length;
    const unready = results.filter(
      (r) => r.status === "fulfilled" && r.value && r.value.ready === false
    ).length;
    const mwWarn = [];
    for (const r of results) {
      if (r.status === "fulfilled" && r.value && Array.isArray(r.value.middlewareWarnings)) {
        mwWarn.push(...r.value.middlewareWarnings);
      }
    }
    if (failed) {
      let msg = `队列提交完成：${failed} 个被拒绝或失败`;
      if (unready) msg += `，${unready} 个未就绪`;
      if (mwWarn.length) {
        const names = mwWarn.map((w) => mwLabel(w) + " :" + w.port).join("、");
        msg += "；本地 " + names + " 未启动";
      }
      showToast(msg, 5000);
    } else if (mwWarn.length) {
      showMiddlewareWarningToast("服务", mwWarn, projectRoot);
    } else if (unready) showToast(`启动完成：${unready} 个未就绪，请查看日志`, 4500);
    else showToast(`已完成 ${targets.length} 个启动任务`, 3500);
    await refreshAll();
    return;
  }
  if (action === "stop-all") {
    const targets = svcs.filter(s => !state.busyKeys.has("stop:" + serviceKey(s)) && (s.status === "running" || s.status === "starting"));
    if (targets.length === 0) {
      showToast("没有可停止的受管服务");
      return;
    }
    if (!opts?.skipConfirm && !await confirmBeside(document.activeElement, "停止 " + (projectRoot || "所有项目") + " 的 " + targets.length + " 个服务？")) return;
    for (const s of targets) state.busyKeys.add("stop:" + serviceKey(s));
    renderServices();
    renderDetailDrawer();
    const results = await Promise.allSettled(
      targets.map((s) =>
        api("/services/stop", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ projectRoot: s.projectRoot, serviceName: s.name }),
        })
      )
    );
    const failed = results.filter((r) => r.status === "rejected").length;
    for (const s of targets) state.busyKeys.delete("stop:" + serviceKey(s));
    showToast(failed ? `已停止部分服务（${failed} 个失败）` : `已停止 ${targets.length} 个服务`);
    await refreshAll();
  }
}

async function handleServiceAction(action, projectRoot, serviceName) {
  if (action === "start-all" || action === "stop-all") {
    await handleProjectBatchAction(action, projectRoot);
    return;
  }
  const key = projectRoot + "::" + serviceName;
  const selectionAtStart = state.selectedServiceKey;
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

  const busyKey = action === "stop" ? "stop:" + key : key;
  if (state.busyKeys.has(busyKey)) return showToast("相同操作正在处理中");
  state.busyKeys.add(busyKey);
  renderServices();
  renderDetailDrawer();
  try {
    if (action === "start" || action === "debug") {
      showToast(`正在启动 ${serviceName}...`);
      const res = await postServiceAction("start", projectRoot, serviceName, profile, action === "debug");
      if (res.middlewareWarnings && res.middlewareWarnings.length) {
        showMiddlewareWarningToast(serviceName, res.middlewareWarnings, projectRoot);
      } else {
        showToast(res.message || (res.ready ? "启动成功" : "启动未就绪"), 4000);
      }
      if (res.portConflict) {
        if (state.selectedServiceKey === selectionAtStart) {
          state.selectedServiceKey = key;
          state.detailTab = "overview";
        }

        renderDetailDrawer();
      } else if (!res.ready) openLogDrawer(projectRoot, serviceName);
    } else if (action === "restart") {
      showToast(`正在重启 ${serviceName}...`);
      const res = await postServiceAction("restart", projectRoot, serviceName, profile);
      if (res.middlewareWarnings && res.middlewareWarnings.length) {
        showMiddlewareWarningToast(serviceName, res.middlewareWarnings, projectRoot);
      } else {
        showToast(res.message || "重启完成", 3500);
      }
    } else if (action === "compile") {
      showToast(`正在增量编译 ${serviceName}...`);
      const res = await api("/api/services/" + encodeURIComponent(serviceName) + "/compile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectRoot, serviceName, mode: "auto" }),
      });
      if (res.ok) {
        showToast(`编译成功 [${res.strategy}] · ${(res.compiledClasses || []).length} 个类 · ${res.durationMs}ms`, 4200);
      } else {
        const firstErr = res.errors && res.errors[0] ? ` (${res.errors[0].file}:${res.errors[0].line} ${res.errors[0].message})` : "";
        showToast(`编译失败 [${res.strategy}]: ${res.message}${firstErr}`, 5500);
      }
    } else if (action === "hot-reload") {
      showToast(`正在编译并热发布 ${serviceName}...`);
      const res = await api("/api/services/" + encodeURIComponent(serviceName) + "/hot-reload", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectRoot, serviceName, compile: true }),
      });
      if (res.ok) {
        showToast(`热发布成功 [${res.method}] · ${(res.reloadedClasses || []).length} 个类 · ${res.durationMs}ms`, 4200);
      } else if (res.requiresRestart) {
        showToast(`结构性变更无法热替换（${res.reasonName || "STRUCTURAL"}），请点击「重启」生效`, 5500);
      } else {
        showToast(`热发布失败: ${res.message}`, 5500);
      }
    } else if (action === "debug-detach") {
      const res = await api("/api/services/" + encodeURIComponent(serviceName) + "/debug/detach", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectRoot, serviceName }),
      });
      showToast(res.message || "已断开 Arthas Debug", 3000);
    } else if (action === "stop") {
      const res = await postServiceAction("stop", projectRoot, serviceName);
      showToast(res.message || "已停止");
    }
  } catch (e) {
    showToast("操作失败: " + e.message, 4000);
  } finally {
    state.busyKeys.delete(busyKey);
    await refreshAll();
  }
}

// Log Troubleshooting Drawer
function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(2) + " MB";
}

const MAX_LOG_SERVICE_TABS = 5;

function makeLogServiceKey(projectRoot, serviceName) {
  return projectRoot + "::" + serviceName;
}

function defaultLogServiceTab(projectRoot, serviceName, now) {
  return {
    key: makeLogServiceKey(projectRoot, serviceName),
    projectRoot,
    serviceName,
    lastActiveAt: now,
    view: "live",
    level: "",
    keyword: "",
    startupOnly: false,
    autoScroll: true,
  };
}

function openLogServiceTabState(tabs, projectRoot, serviceName, now) {
  const key = makeLogServiceKey(projectRoot, serviceName);
  const existing = tabs.find((t) => t.key === key);
  if (existing) {
    return {
      tabs: tabs.map((t) => (t.key === key ? { ...t, lastActiveAt: now } : t)),
      activeKey: key,
      evicted: null,
    };
  }
  const next = tabs.slice();
  let evicted = null;
  if (next.length >= MAX_LOG_SERVICE_TABS) {
    let lruIndex = 0;
    for (let i = 1; i < next.length; i++) {
      if (next[i].lastActiveAt < next[lruIndex].lastActiveAt) lruIndex = i;
    }
    evicted = next[lruIndex];
    next.splice(lruIndex, 1);
  }
  next.push(defaultLogServiceTab(projectRoot, serviceName, now));
  return { tabs: next, activeKey: key, evicted };
}

function closeLogServiceTabState(tabs, key, activeKey) {
  const index = tabs.findIndex((t) => t.key === key);
  if (index < 0) return { tabs, activeKey };
  const next = tabs.filter((t) => t.key !== key);
  if (next.length === 0) return { tabs: next, activeKey: null };
  if (activeKey !== key) return { tabs: next, activeKey };
  const neighbor = next[Math.min(index, next.length - 1)];
  return { tabs: next, activeKey: neighbor.key };
}

function activateLogServiceTabState(tabs, key, now) {
  if (!tabs.some((t) => t.key === key)) return null;
  return {
    tabs: tabs.map((t) => (t.key === key ? { ...t, lastActiveAt: now } : t)),
    activeKey: key,
  };
}

function persistActiveLogFilters() {
  const key = state.activeLogServiceKey;
  if (!key) return;
  const view =
    state.activeLogTab === "errors" ? "errors" : state.activeLogTab === "live" ? "live" : null;
  const levelEl = document.getElementById("logLevelFilter");
  const keywordEl = document.getElementById("logKeywordFilter");
  const startupEl = document.getElementById("logStartupOnly");
  state.logServiceTabs = state.logServiceTabs.map((t) => {
    if (t.key !== key) return t;
    return {
      ...t,
      ...(view ? { view } : {}),
      level: levelEl ? levelEl.value : t.level,
      keyword: keywordEl ? keywordEl.value : t.keyword,
      startupOnly: startupEl ? startupEl.checked : t.startupOnly,
      autoScroll: state.logAutoScroll,
    };
  });
}

function logTabStatusDot(tab) {
  const svc = findServiceByKey(tab.key);
  if (svc) tab.status = svc.status;
  const st = tab.status;
  if (st === "starting") return "dot-unready";
  if (st === "running" || st === "external_running") return "dot-online";
  if (st === "failed") return "dot-offline";
  return "dot-idle";
}

function renderLogServiceTabs() {
  const el = document.getElementById("logServiceTabs");
  if (!el) return;
  if (!state.logServiceTabs.length) {
    el.innerHTML = "";
    return;
  }
  const activeTab = state.logServiceTabs.find(tab => tab.key === state.activeLogServiceKey);
  const dot = document.getElementById("logStreamDot");
  if (dot) dot.className = "dot " + (activeTab ? logTabStatusDot(activeTab) : "dot-idle");
  el.innerHTML = state.logServiceTabs
    .map((tab) => {
      const active = tab.key === state.activeLogServiceKey ? " active" : "";
      return (
        '<button type="button" class="log-svc-tab' +
        active +
        '" data-log-svc-key="' +
        escapeHtml(tab.key) +
        '" title="' +
        escapeHtml(tab.projectRoot + " / " + tab.serviceName) +
        '">' +
        '<span class="dot ' +
        logTabStatusDot(tab) +
        '"></span>' +
        '<span class="log-svc-tab-name">' +
        escapeHtml((tab.buildLabel || "") + tab.serviceName) +
        "</span>" +
        '<span class="log-svc-tab-close" data-log-svc-close="' +
        escapeHtml(tab.key) +
        '" title="关闭" role="button">×</span>' +
        "</button>"
      );
    })
    .join("");
}

function ensureLogPoller() {
  clearInterval(state.logTimer);
  state.logTimer = setInterval(() => {
    if (operationView?.follow && !operationView.hasMore) void loadOperation(operationView.id,true);
    else if (state.activeLogTab === "live" && !operationView) void fetchLogs();
    else if (state.activeLogTab === "errors") void fetchLogErrors();
  }, 4000);
}

function applyActiveLogService(key) {
  resetOperationView();
  const tab = state.logServiceTabs.find((t) => t.key === key);
  if (!tab) {
    closeLogDrawer();
    return;
  }
  document.getElementById("logErrorCountBadge").classList.add("hidden");
  for (const id of ["logBody","errorGroupsBody","logMeta","logDiskSize"]) document.getElementById(id).textContent = "";
  state.activeLogServiceKey = key;
  state.activeLogService = { projectRoot: tab.projectRoot, serviceName: tab.serviceName };
  state.logAutoScroll = tab.autoScroll;
  const scrollBtn = document.getElementById("btnToggleScroll");
  if (scrollBtn) scrollBtn.textContent = state.logAutoScroll ? "暂停滚动" : "继续滚动";
  const levelEl = document.getElementById("logLevelFilter");
  const keywordEl = document.getElementById("logKeywordFilter");
  const startupEl = document.getElementById("logStartupOnly");
  if (levelEl) levelEl.value = tab.level;
  if (keywordEl) keywordEl.value = tab.keyword;
  if (startupEl) startupEl.checked = tab.startupOnly;
  const nameEl = document.getElementById("logServiceName");
  if (nameEl) {
    nameEl.textContent = projectLabel(tab.projectRoot) + " / " + tab.serviceName;
    nameEl.title = tab.projectRoot;
  }
  document.getElementById("logDrawer").classList.remove("hidden");
  setLogTab(tab.view);
  if (tab.view !== "errors") void fetchLogErrors();
  connectLogStream(tab.projectRoot, tab.serviceName);
  ensureLogPoller();
  renderLogServiceTabs();
}

function switchLogServiceTab(key) {
  persistActiveLogFilters();
  const activated = activateLogServiceTabState(state.logServiceTabs, key, Date.now());
  if (!activated) return;
  state.logServiceTabs = activated.tabs;
  applyActiveLogService(activated.activeKey);
}

function closeOneLogServiceTab(key) {
  persistActiveLogFilters();
  const closed = closeLogServiceTabState(state.logServiceTabs, key, state.activeLogServiceKey);
  state.logServiceTabs = closed.tabs;
  if (!closed.activeKey) {
    closeLogDrawer();
    return;
  }
  applyActiveLogService(closed.activeKey);
}

function setLogTab(tab) {
  if (tab !== "live" && operationView) resetOperationView();
  state.activeLogTab = tab;
  if (tab === "live" || tab === "errors") persistActiveLogFilters();
  const live = tab === "live";
  const errors = tab === "errors";
  const system = tab === "system";
  const agent = tab === "agent";
  document.getElementById("tabLogsLive").classList.toggle("active", live);
  document.getElementById("tabLogsErrors").classList.toggle("active", errors);
  const tabSys = document.getElementById("tabLogsSystem");
  const tabAgent = document.getElementById("tabLogsAgent");
  if (tabSys) tabSys.classList.toggle("active", system);
  if (tabAgent) tabAgent.classList.toggle("active", agent);
  document.getElementById("logBody").classList.toggle("hidden", !live);
  document.getElementById("errorGroupsBody").classList.toggle("hidden", !errors);

  const controls = document.getElementById("logControlsLive");
  if (controls) controls.classList.toggle("hidden", system || agent);
  if (system || agent) {
    if (typeof setSysTab === "function") setSysTab(agent ? "agent" : "system");
    else {
      if (typeof fetchSystemLogs === "function") void fetchSystemLogs();
      if (typeof fetchAgentCalls === "function") void fetchAgentCalls();
    }
  } else if (errors) void fetchLogErrors();
  else void fetchLogs();
}

function closeLogStream() {
  clearTimeout(state.logRefreshTimer);
  state.logRefreshTimer = null;
  if (state.logEventSource) {
    state.logEventSource.close();
    state.logEventSource = null;
  }
}

function connectLogStream(projectRoot, serviceName) {
  closeLogStream();
  if (new URLSearchParams(location.search).has("nosse")) return;
  const qs = new URLSearchParams({ projectRoot, serviceName });
  const es = new EventSource("/api/logs/stream?" + qs.toString());
  es.addEventListener("log_line", () => {
    if (state.logRefreshTimer || state.logEventSource !== es) return;
    state.logRefreshTimer = setTimeout(() => {
      state.logRefreshTimer = null;
      if (state.activeLogTab === "live" && !operationView) void fetchLogs();
      void fetchLogErrors();
    }, 150);
  });
  state.logEventSource = es;
}

function openLogDrawer(projectRoot, serviceName, initialTab = "live") {
  persistActiveLogFilters();
  const opened = openLogServiceTabState(state.logServiceTabs, projectRoot, serviceName, Date.now());
  state.logServiceTabs = opened.tabs;
  const tab = state.logServiceTabs.find((t) => t.key === opened.activeKey);
  if (tab && (initialTab === "live" || initialTab === "errors")) {
    tab.view = initialTab === "errors" ? "errors" : "live";
  }
  applyActiveLogService(opened.activeKey);
}

function closeLogDrawer() {
  if (state.activityView === "logs") setActivityView("services");
  closeSysLogsModal();
  clearTimeout(sysState.refreshTimer);
  resetOperationView();
  state.activeLogService = null;
  state.activeLogServiceKey = null;
  state.logServiceTabs = [];
  document.getElementById("logServiceName").textContent = "日志排查";
  document.getElementById("logStreamDot").className = "dot dot-idle";
  document.getElementById("logErrorCountBadge").classList.add("hidden");
  clearInterval(state.logTimer);
  closeLogStream();
  renderLogServiceTabs();
  document.getElementById("logDrawer").classList.add("hidden");
}

async function fetchLogs() {
  if (!state.activeLogService) return;
  const target = state.activeLogService;
  const { projectRoot, serviceName } = target;
  const level = document.getElementById("logLevelFilter").value;
  const keyword = document.getElementById("logKeywordFilter").value.trim();
  const startupOnly = document.getElementById("logStartupOnly").checked;

  const qs = new URLSearchParams({ projectRoot, serviceName, lines: "250" });
  if (level) qs.set("level", level);
  if (keyword) qs.set("keyword", keyword);
  if (startupOnly) qs.set("startupOnly", "true");

  try {
    const res = await api("/services/logs?" + qs.toString());
    if (state.activeLogService !== target) return;
    document.getElementById("logMeta").textContent =
      `共缓冲 ${res.totalBuffered} 行 · 匹配 ${res.matchedCount} 行`;
    const diskBadge = document.getElementById("logDiskSize");
    if (res.fileStats && res.fileStats.exists) {
      diskBadge.textContent = "磁盘 " + formatBytes(res.fileStats.sizeBytes);
      diskBadge.title = res.fileStats.filePath;
      diskBadge.classList.remove("hidden");
    } else {
      diskBadge.classList.add("hidden");
    }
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
    if (state.restoreLog?.projectRoot === target.projectRoot && state.restoreLog.serviceName === target.serviceName) {
      state.logAutoScroll = state.restoreLog.autoScroll;
      body.scrollTop = state.logAutoScroll ? body.scrollHeight : state.restoreLog.scroll;
      state.restoreLog = null;
    } else if (state.logAutoScroll) {
      body.scrollTop = body.scrollHeight;
    }
  } catch (e) {
    if (state.activeLogService !== target) return;
    document.getElementById("logBody").textContent = "日志加载失败: " + e.message;
  }
}

let logErrorsSequence = 0;
async function fetchLogErrors() {
  if (!state.activeLogService) return;
  const target = state.activeLogService;
  const request = ++logErrorsSequence;
  const { projectRoot, serviceName } = target;
  const qs = new URLSearchParams({ projectRoot, serviceName });
  try {
    const res = await api("/api/logs/errors?" + qs.toString());
    if (state.activeLogService !== target || request !== logErrorsSequence) return;
    const badge = document.getElementById("logErrorCountBadge");
    if (res.totalErrors > 0) {
      badge.textContent = String(res.totalErrors);
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
    const container = document.getElementById("errorGroupsBody");
    if (!res.groups || res.groups.length === 0) {
      container.innerHTML = '<div class="empty-state" style="padding:28px;">当前未检测到异常堆栈（运行正常）</div>';
      return;
    }
    container.innerHTML = res.groups
      .map(
        (g) => `
          <div class="error-group-card">
            <div class="error-group-head">
              <div class="error-group-title">
                <span class="err-count-badge">×${g.count}</span>
                <span class="error-type mono">${escapeHtml(g.exceptionType)}</span>
                <span class="error-msg">${escapeHtml(g.message)}</span>
              </div>
              <span class="log-meta mono">${escapeHtml(g.lastSeen.slice(11, 19))}</span>
            </div>
            ${g.rootCause ? `<div class="root-cause-bar mono">Root Cause: ${escapeHtml(g.rootCause)}</div>` : ""}
            <pre class="error-stack mono">${escapeHtml(g.lines.join("\n"))}</pre>
          </div>
        `
      )
      .join("");
  } catch (e) {
    if (state.activeLogService !== target || request !== logErrorsSequence) return;
    document.getElementById("errorGroupsBody").textContent = "异常分析加载失败: " + e.message;
  }
}

// Version & Update Management
function renderVersionInfo(info) {
  if (!info) return;
  state.versionInfo = info;
  document.getElementById("versionPillText").textContent = "v" + info.currentVersion;
  document.getElementById("verCurrent").textContent = "v" + info.currentVersion;
  const platName =
    info.platform === "darwin" ? "macOS" : info.platform === "win32" ? "Windows" : info.platform;
  document.getElementById("verPlatform").textContent = platName + " · " + info.arch;
  document.getElementById("verNode").textContent = [info.nodeVersion, info.nodePath].filter(Boolean).join(" · ") || "未知";
  document.getElementById("verLatest").textContent = info.latestVersion
    ? "v" + info.latestVersion
    : info.checkStatus === "unconfigured"
      ? "未配置仓库"
      : info.checkStatus === "ok"
        ? "暂无 Release"
        : "检查失败";
  const badge = document.getElementById("updateBadge");
  const box = document.getElementById("verStatusBox");
  const btnDl = document.getElementById("btnOpenRelease");
  const notesEl = document.getElementById("verReleaseNotes");

  badge.classList.toggle("hidden", !info.updateAvailable);
  box.classList.toggle("has-update", Boolean(info.updateAvailable));
  if (info.releaseUrl && btnDl) btnDl.href = info.releaseUrl;

  if (info.updateAvailable) {
    box.textContent = `发现新版本 v${info.latestVersion}（当前 v${info.currentVersion}），建议下载最新 macOS / Windows 安装包。`;
  } else if (info.checkStatus === "ok") {
    if (!info.latestVersion) {
      box.textContent = info.errorMessage || `仓库暂未发布 Release 版本（当前 v${info.currentVersion}）。`;
    } else {
      box.textContent = `当前已是最新版本 v${info.currentVersion}（最新 Release：v${info.latestVersion}）。`;
    }
  } else if (info.checkStatus === "unconfigured") {
    box.textContent = "尚未配置 GitHub 仓库。可直接打开 Releases 页面查看。";
  } else {
    box.textContent = info.errorMessage || "检查更新受限或网络异常，请稍后重试或直接打开 Releases 页面查看";
  }

  if (info.releaseNotes) {
    notesEl.textContent = info.releaseNotes;
    notesEl.classList.remove("hidden");
  } else {
    notesEl.classList.add("hidden");
  }
}

async function loadVersionInfo(forceCheck = false) {
  try {
    const info = await api("/api/version" + (forceCheck ? "?check=1" : ""));
    renderVersionInfo(info);
    return info;
  } catch (e) {
    const box = document.getElementById("verStatusBox");
    if (box) box.textContent = "检查失败：" + e.message;
    if (forceCheck) showToast("检查更新失败: " + e.message, 4000);
    return null;
  }
}

// Import Modal & Directory Browser
async function openImportModal(targetPath) {
  document.getElementById("importModal").classList.remove("hidden");
  document.getElementById("importFeedback").classList.add("hidden");
  await browseDir(typeof targetPath === "string" ? targetPath : undefined);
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
    showToast(`已导入项目${pname}，识别到 ${res.services.length} 个应用服务`, 3500);
    await refreshAll();
  } catch (e) {
    showImportFeedback("导入失败: " + e.message);
  }
}

const agentActivityState = {
  recent: [],
  latest: null,
  dismissed: false,
  popoverOpen: false,
  pollTimer: null,
};

function agentActivityVisible() {
  if (agentActivityState.dismissed) return false;
  const latest = agentActivityState.latest;
  if (!latest) return false;
  if (latest.status === "running") return true;
  return true;
}

function formatAgentActivityLine(ev) {
  if (!ev) return "Agent 空闲";
  const tool = ev.tool || "工具";
  const client = ev.client && ev.client !== "mcp-client" ? ev.client + " " : "";
  const dur = typeof ev.durationMs === "number" ? " · " + ev.durationMs + "ms" : "";
  if (ev.status === "running") return client + "正在调用 " + tool;
  if (ev.status === "error") {
    const extra = ev.error || ev.resultSummary || "";
    return client + tool + " 失败" + dur + (extra ? " · " + extra : "");
  }
  return client + tool + " 已完成" + dur + (ev.resultSummary ? " · " + ev.resultSummary : "");
}

function activityArgsOf(ev) {
  return ev && ev.args && typeof ev.args === "object" ? ev.args : {};
}

function findServiceForActivity(ev) {
  const args = activityArgsOf(ev);
  const serviceName = args.serviceName;
  if (!serviceName) return null;
  const project = args.project || args.projectRoot;
  const list = state.services || [];
  const named = list.filter((s) => s.name === serviceName);
  const byId = list.find(
    (s) => s.serviceId === serviceName || (project && s.serviceId === project + "/" + serviceName)
  );
  if (project) {
    const hit = named.find(
      (s) =>
        s.projectRoot === project ||
        s.projectName === project ||
        s.serviceId === project + "/" + serviceName ||
        (typeof s.projectRoot === "string" &&
          (s.projectRoot.endsWith("/" + project) || s.projectRoot.endsWith("\\" + project)))
    );
    if (hit) return hit;
  }
  return byId || (!project && named.length === 1 ? named[0] : null);
}

function openLogsForActivity(tab) {
  const svc = findServiceForActivity(agentActivityState.latest);
  if (svc) {
    openLogDrawer(svc.projectRoot, svc.name, tab);
    return;
  }
  if (tab === "errors") {
    const drawer = document.getElementById("logDrawer");
    if (drawer) drawer.classList.remove("hidden");
    setLogTab("errors");
    return;
  }
  openSysLogsModal("system");
}

function renderAgentActivityBar() {
  const bar = document.getElementById("agentActivityBar");
  if (!bar) return;
  const show = agentActivityVisible();
  bar.hidden = !show;
  bar.classList.toggle("is-idle", !show);
  const latest = agentActivityState.latest;
  bar.classList.toggle("status-running", latest && latest.status === "running");
  bar.classList.toggle("status-ok", latest && latest.status === "ok");
  bar.classList.toggle("status-error", latest && latest.status === "error");
  const summary = document.getElementById("agentActivitySummary");
  const summaryText = document.getElementById("agentActivitySummaryText") || summary;
  if (summaryText) {
    const text = formatAgentActivityLine(latest);
    const id = latest?.opId || latest?.resultSummary?.match(/opId=(op_[\w-]+)/)?.[1];
    const targetId = latest?.targetId || latest?.resultSummary?.match(/targetId=([^\s·,]+)/)?.[1];
    const svc = state.services.find(s => targetId && s.targetId === targetId) || (latest && findServiceForActivity(latest));
    if (svc) summaryText.innerHTML = escapeHtml(latest.tool) + " " + breadcrumb(svc) + " " + opPill(id);
    else if (id) summaryText.innerHTML = escapeHtml(latest.tool) + " " + opPill(id);
    else summaryText.textContent = text;
    if (id) summaryText.dataset.operation = id;
    else delete summaryText.dataset.operation;
    if (summary) summary.title = text;
  }
  const btnDismiss = document.getElementById("btnAgentDismiss");
  if (btnDismiss) {
    const running = Boolean(latest && latest.status === "running");
    btnDismiss.hidden = running;
    btnDismiss.disabled = running;
  }
  const pop = document.getElementById("agentActivityPopover");
  if (pop) pop.classList.toggle("hidden", !agentActivityState.popoverOpen);
  const list = document.getElementById("agentActivityRecent");
  if (list) {
    const rows = (agentActivityState.recent || []).slice(-10).reverse();
    list.innerHTML = rows
      .map((ev) => {
        const st = ev.status === "running" ? "进行中" : ev.status === "error" ? "失败" : "成功";
        return (
          '<div class="agent-activity-recent-row">' +
          '<span class="mono">' +
          escapeHtml(fmtTime(ev.timestamp)) +
          "</span><span>" +
          escapeHtml(ev.tool || "") +
          "</span><span>" +
          escapeHtml(st) +
          "</span></div>"
        );
      })
      .join("");
  }
}

function applyAgentActivityPayload(data) {
  if (!data) return;
  const prevId = agentActivityState.latest && agentActivityState.latest.id;
  const prevStatus = agentActivityState.latest && agentActivityState.latest.status;
  if (Array.isArray(data.recent)) agentActivityState.recent = data.recent;
  else if (Array.isArray(data.activities)) agentActivityState.recent = data.activities;
  if (data.activity) agentActivityState.latest = data.activity;
  else if (data.latest) agentActivityState.latest = data.latest;
  else if (agentActivityState.recent.length) {
    agentActivityState.latest = agentActivityState.recent[agentActivityState.recent.length - 1];
  }
  const next = agentActivityState.latest;
  if (
    next &&
    (next.id !== prevId || (next.status === "running" && prevStatus !== "running"))
  ) {
    agentActivityState.dismissed = false;
  }
  renderAgentActivityBar();
}

async function fetchAgentActivity() {
  try {
    const res = await api("/api/agent-activity?limit=50");
    applyAgentActivityPayload(res);
  } catch {
    // ignore
  }
}

function initAgentActivityBar() {
  const btnLogs = document.getElementById("btnAgentViewLogs");
  const btnErr = document.getElementById("btnAgentViewErrors");
  const btnRecent = document.getElementById("btnAgentRecent");
  const btnDismiss = document.getElementById("btnAgentDismiss");
  const btnAudit = document.getElementById("btnAgentFullAudit");
  if (btnLogs) {
    btnLogs.addEventListener("click", (e) => {
      e.stopPropagation();
      openLogsForActivity("live");
    });
  }
  if (btnErr) {
    btnErr.addEventListener("click", (e) => {
      e.stopPropagation();
      openLogsForActivity("errors");
    });
  }
  if (btnRecent) {
    btnRecent.addEventListener("click", (e) => {
      e.stopPropagation();
      agentActivityState.popoverOpen = !agentActivityState.popoverOpen;
      renderAgentActivityBar();
    });
  }
  if (btnDismiss) {
    btnDismiss.addEventListener("click", (e) => {
      e.stopPropagation();
      agentActivityState.dismissed = true;
      agentActivityState.popoverOpen = false;
      renderAgentActivityBar();
    });
  }
  if (btnAudit) {
    btnAudit.addEventListener("click", (e) => {
      e.stopPropagation();
      agentActivityState.popoverOpen = false;
      renderAgentActivityBar();
      openSysLogsModal("agent");
    });
  }
  document.addEventListener("click", () => {
    if (!agentActivityState.popoverOpen) return;
    agentActivityState.popoverOpen = false;
    renderAgentActivityBar();
  });
  void fetchAgentActivity();
  clearInterval(agentActivityState.pollTimer);
  agentActivityState.pollTimer = setInterval(() => void fetchAgentActivity(), 2500);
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
  es.addEventListener("queue_update", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (data.queue) {
        if (data.queue.recent?.[0]?.opId && data.queue.recent[0].opId !== state.queue?.recent?.[0]?.opId)
          void refreshAll().catch(e => console.warn(e.message));
        state.queue = data.queue;
        renderQueueChrome();
        if (typeof window.__renderQueueModal === "function") window.__renderQueueModal();
        renderServices();
        if (state.detailTab === "overview") renderDetailDrawer();
      }
    } catch {}
  });
  es.addEventListener("env_install_job", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (data.job && envState.inventory) {
        const list = (envState.inventory.installJobs || []).filter((j) => j.id !== data.job.id);
        envState.inventory.installJobs = [data.job, ...list];
        if (data.job.status === "done") void loadEnvInventory(true);
        else renderEnvModal();
      }
    } catch {}
  });
  es.addEventListener("daemon_stats", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (data.stats) {
        state.stats = data.stats;
        renderStats();
      }
    } catch {}
  });
  es.addEventListener("service_status", ev => {
    const event = JSON.parse(ev.data);
    const tab = state.logServiceTabs.find(t => t.projectRoot === event.projectRoot && t.serviceName === event.serviceName);
    if (tab) tab.status = event.status;
    const service = findServiceByKey(makeLogServiceKey(event.projectRoot, event.serviceName));
    if (service) {
      const previous = service.progress;
      if (service.status !== event.status) {
        service.portOccupant = undefined;
        service.listenerPid = undefined;
        service.externalProcess = undefined;
        if (state.selectedServiceKey === serviceKey(service)) state.portKillArmed = null;
      }
      service.status = event.status;
      if (state.selectedServiceKey === serviceKey(service)) renderPortConflictBanner(service);
      service.progress = event.progress;
      if (event.progress?.phase === "compiling" && previous?.phase === "compiling") {
        renderServices();
        if (state.detailTab === "overview") renderDetailDrawer();
        return;
      }
    }
    renderLogServiceTabs();
    void refreshAll();
  });
  es.addEventListener("projects_changed", () => {
    void refreshAll();
  });
  es.addEventListener("agent_activity", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      applyAgentActivityPayload(data);
    } catch {}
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
        "app-services-manager": {
          command: "node",
          args: ["<path-to-app-services-manager-mcp>/dist/cli.js", "serve"],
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
  if (e.target.closest("[data-check-service]")) return;
  const rescanBtn = e.target.closest("[data-rescan]");
  if (rescanBtn) {
    e.stopPropagation();
    const p = rescanBtn.getAttribute("data-rescan");
    await changeProject("rescan", p);
    return;
  }

  const removeBtn = e.target.closest("[data-remove]");
  if (removeBtn) {
    e.stopPropagation();
    const p = removeBtn.getAttribute("data-remove");
    if (!await confirmBeside(removeBtn, "从列表移除项目 " + p + "？")) return;
    try {
      await changeProject("remove", p);
    } catch (err) {
      showToast(err.message, 4000);
    }
    return;
  }

  const item = e.target.closest("[data-select-project]");
  if (item) {
    const val = item.getAttribute("data-select-project");
    setActivityView("services");
    state.selectedProject = val ? val : null;
    state.selectedLaunchGroupId = null;
    state.editingLaunchGroup = null;
    await refreshAll();
  }
});

document.getElementById("launchGroupNav").addEventListener("click", async (e) => {
  const item = e.target.closest("[data-select-group]");
  if (!item) return;
  setActivityView("groups");
  state.selectedLaunchGroupId = item.getAttribute("data-select-group");
  state.selectedProject = null;
  state.editingLaunchGroup = null;
  await refreshAll();
});

document.getElementById("btnNewLaunchGroup").addEventListener("click", (e) => {
  e.stopPropagation();
  const first = state.projects[0];
  state.editingLaunchGroup = {
    id: "",
    name: "new-group",
    projectRoot: first ? first.path : "",
    members: [],
  };
  state.selectedLaunchGroupId = "__new__";
  state.launchGroupsCollapsed = false;
  renderSidebar();
  renderServices();
});

const btnToggleLaunchGroups = document.getElementById("btnToggleLaunchGroups");
if (btnToggleLaunchGroups) {
  btnToggleLaunchGroups.addEventListener("click", (e) => {
    e.stopPropagation();
    state.launchGroupsCollapsed = !state.launchGroupsCollapsed;
    renderLaunchGroupNav();
  });
}

document.getElementById("servicesContainer").addEventListener("click", async (e) => {
  if (e.target.closest("[data-check-service]")) return;
  const rescanBtn = e.target.closest("[data-rescan]");
  if (rescanBtn) {
    e.stopPropagation();
    await changeProject("rescan", rescanBtn.getAttribute("data-rescan"));
    return;
  }
  const removeBtn = e.target.closest("[data-remove]");
  if (removeBtn) {
    e.stopPropagation();
    const p = removeBtn.getAttribute("data-remove");
    if (!await confirmBeside(removeBtn, "从列表移除项目 " + p + "？")) return;
    try {
      await changeProject("remove", p);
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
  if (btn) {
    handleServiceAction(
      btn.getAttribute("data-action"),
      btn.getAttribute("data-root"),
      btn.getAttribute("data-name")
    );
    return;
  }
  const editGroup = e.target.closest("[data-edit-group]");
  if (editGroup) {
    const g = state.launchGroups.find((x) => x.id === editGroup.getAttribute("data-edit-group"));
    if (g) {
      state.editingLaunchGroup = {
        id: g.source === "yaml" ? "" : g.id,
        name: g.name,
        readyTimeoutSec: g.readyTimeoutSec,
        projectRoot: g.projectRoot,
        members: (g.members || []).map((m) => ({ serviceName: m.serviceName, dependsOn: [...(m.dependsOn || [])] })),
      };
      renderServices();
    }
    return;
  }
  const delGroup = e.target.closest("[data-delete-group]");
  if (delGroup) {
    if (!await confirmBeside(delGroup, "删除启动组 " + delGroup.dataset.deleteGroup + "？")) return;
    try {
      await api("/api/launch-groups/" + encodeURIComponent(delGroup.getAttribute("data-delete-group")), {
        method: "DELETE",
      });
      state.selectedLaunchGroupId = null;
      showToast("已删除启动组");
      await refreshAll();
    } catch (err) {
      showToast(err.message, 4000);
    }
    return;
  }
  if (e.target.id === "btnCancelLaunchGroup") {
    state.editingLaunchGroup = null;
    if (state.selectedLaunchGroupId === "__new__") state.selectedLaunchGroupId = null;
    renderServices();
    return;
  }
  if (e.target.id === "btnSaveLaunchGroup") {
    await saveLaunchGroupFromEditor();
    return;
  }
  const lgMember = e.target.closest("[data-lg-member]");
  if (lgMember && state.editingLaunchGroup) {
    const name = lgMember.getAttribute("data-lg-member");
    const on = lgMember.checked;
    const members = state.editingLaunchGroup.members || [];
    if (on && !members.some((m) => m.serviceName === name)) members.push({ serviceName: name, dependsOn: [] });
    if (!on) state.editingLaunchGroup.members = members.filter((m) => m.serviceName !== name);
    const nameEl = document.getElementById("lgNameInput");
    const projEl = document.getElementById("lgProjectInput");
    if (nameEl) state.editingLaunchGroup.name = nameEl.value;
    if (projEl) state.editingLaunchGroup.projectRoot = projEl.value;
    renderServices();
    return;
  }
  const lgDep = e.target.closest("[data-lg-dep]");
  if (lgDep && state.editingLaunchGroup) {
    const svcName = lgDep.getAttribute("data-lg-dep");
    const dep = lgDep.value;
    let member = state.editingLaunchGroup.members.find((m) => m.serviceName === svcName);
    if (!member) {
      member = { serviceName: svcName, dependsOn: [] };
      state.editingLaunchGroup.members.push(member);
    }
    const set = new Set(member.dependsOn || []);
    if (lgDep.checked) set.add(dep);
    else set.delete(dep);
    member.dependsOn = [...set];
    renderServices();
    return;
  }
  const conflictBadge = e.target.closest("[data-open-conflict]");
  if (conflictBadge) {
    const row = e.target.closest("[data-select-service]");
    if (row) {
      state.selectedServiceKey = row.getAttribute("data-select-service");
      state.detailTab = "overview";
      renderServices();
      renderDetailDrawer();
    }
    return;
  }
  const row = e.target.closest("[data-select-service]");
  if (row) {
    const newKey = row.getAttribute("data-select-service");
    const sameService = state.selectedServiceKey === newKey;
    state.selectedServiceKey = newKey;
    if (!sameService) {
      state.overrideDraft = null;
      state.overrideLoadingKey = null;
      state.overrideResetArmed = null;
      state.portKillArmed = null;
    }
    renderServices();
    renderDetailDrawer();
  }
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
document.getElementById("logLevelFilter").addEventListener("change", () => {
  persistActiveLogFilters();
  void fetchLogs();
});
document.getElementById("logKeywordFilter").addEventListener("input", () => {
  persistActiveLogFilters();
  void fetchLogs();
});
document.getElementById("logStartupOnly").addEventListener("change", () => {
  persistActiveLogFilters();
  void fetchLogs();
});
const logServiceTabsEl = document.getElementById("logServiceTabs");
if (logServiceTabsEl) {
  logServiceTabsEl.addEventListener("click", (e) => {
    const closeBtn = e.target.closest("[data-log-svc-close]");
    if (closeBtn) {
      e.preventDefault();
      e.stopPropagation();
      closeOneLogServiceTab(closeBtn.getAttribute("data-log-svc-close"));
      return;
    }
    const tabBtn = e.target.closest("[data-log-svc-key]");
    if (tabBtn) switchLogServiceTab(tabBtn.getAttribute("data-log-svc-key"));
  });
}
document.getElementById("tabLogsLive").addEventListener("click", () => setLogTab("live"));
document.getElementById("tabLogsErrors").addEventListener("click", () => setLogTab("errors"));
const tabLogsSystem = document.getElementById("tabLogsSystem");
const tabLogsAgent = document.getElementById("tabLogsAgent");
if (tabLogsSystem) tabLogsSystem.addEventListener("click", () => openSysLogsModal("system"));
if (tabLogsAgent) tabLogsAgent.addEventListener("click", () => openSysLogsModal("agent"));
document.getElementById("btnToggleScroll").addEventListener("click", () => {
  state.logAutoScroll = !state.logAutoScroll;
  document.getElementById("btnToggleScroll").textContent = state.logAutoScroll ? "暂停滚动" : "继续滚动";
  persistActiveLogFilters();
});
document.getElementById("btnDownloadLogs").addEventListener("click", () => {
  if (!state.activeLogService) return;
  const qs = new URLSearchParams(state.activeLogService);
  window.open("/api/logs/download?" + qs.toString(), "_blank");
});
document.getElementById("btnClearLogs").addEventListener("click", async () => {
  if (!state.activeLogService) return;
  if (!await confirmBeside(document.getElementById("btnClearLogs"), "清空 " + state.activeLogService.serviceName + " 的日志？")) return;
  await api("/api/logs/clear", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(state.activeLogService),
  });
  showToast("已清空内存与磁盘日志");
  void fetchLogs();
  void fetchLogErrors();
});
document.getElementById("btnCopyLogs").addEventListener("click", async () => {
  try {
    const el = state.activeLogTab === "errors" ? document.getElementById("errorGroupsBody") : document.getElementById("logBody");
    await navigator.clipboard.writeText(el.innerText);
    showToast("已复制日志内容");
  } catch {
    showToast("复制失败");
  }
});

// Version modal listeners
document.getElementById("btnOpenVersion").addEventListener("click", () => {
  openSettings("version");
  void loadVersionInfo(false);
});
document.getElementById("btnCloseVersion").addEventListener("click", () => {
  closeSettings();
});
document.getElementById("btnCheckUpdate").addEventListener("click", async () => {
  const btn = document.getElementById("btnCheckUpdate");
  const origText = btn.textContent;
  btn.disabled = true;
  btn.textContent = "检查中...";
  try {
    const info = await loadVersionInfo(true);
    if (info) {
      if (info.updateAvailable) {
        showToast(`发现新版本 v${info.latestVersion}`, 4000);
      } else if (info.checkStatus === "ok" && !info.latestVersion) {
        showToast(info.errorMessage || "仓库暂未发布 Release 版本", 3500);
      } else if (info.checkStatus === "ok") {
        showToast(`当前已是最新版本 v${info.currentVersion}`, 3000);
      } else if (info.checkStatus === "unconfigured") {
        showToast("尚未配置 GitHub 更新仓库", 3000);
      } else {
        showToast("检查失败：" + (info.errorMessage || info.checkStatus), 4000);
      }
    }
  } finally {
    btn.disabled = false;
    btn.textContent = origText;
  }
});
const kpiQueueWrap = document.getElementById("kpiQueueWrap");
if (kpiQueueWrap) {
  kpiQueueWrap.addEventListener("click", () => {
    const btn = document.getElementById("btnOpenQueue");
    if (btn) btn.click();
  });
}
const btnMw = document.getElementById("btnMiddlewareStatus");
const mwPopover = document.getElementById("mwPopover");
if (btnMw && mwPopover) {
  btnMw.addEventListener("click", (e) => {
    e.stopPropagation();
    mwPopover.classList.toggle("hidden");
  });
  document.addEventListener("click", (e) => {
    if (!mwPopover.classList.contains("hidden") && !document.getElementById("kpiMiddlewareWrap").contains(e.target)) {
      mwPopover.classList.add("hidden");
    }
  });
}
const btnMwRefresh = document.getElementById("btnMwRefresh");
if (btnMwRefresh) {
  btnMwRefresh.addEventListener("click", (e) => {
    e.stopPropagation();
    void refreshMiddleware(true);
  });
}
const toastEl = document.getElementById("toast");
if (toastEl) {
  toastEl.addEventListener("click", (e) => {
    const link = e.target.closest("[data-toast-deps]");
    if (!link) return;
    const deps = toastEl._deps;
    if (deps) openOverviewDeps(deps.projectRoot, deps.serviceName);
  });
}
document.addEventListener("click", (e) => {
  if (e.target && e.target.id === "btnDetailMwRefresh") {
    e.preventDefault();
    void refreshMiddleware(true);
  }
});


// ===== Software System Logs & Agent Call Audit Panel =====
const sysState = {
  tab: "system",
  entries: [],
  calls: [],
  es: null,
  refreshTimer: null,
};

function sysNoSse() {
  return new URLSearchParams(location.search).has("nosse");
}

function fmtTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (isNaN(d.getTime())) return String(ts);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds()) + "." + p(d.getMilliseconds(), 3);
}

let badgeDaemon = 0;
let lastKnownSysErrorCount = 0;
function getAckedSysErrorCount() {
  try {
    const v = Number.parseInt(localStorage.getItem("asm_acked_sys_errors_" + badgeDaemon) || "0", 10);
    return Number.isFinite(v) && v >= 0 ? v : 0;
  } catch {
    return 0;
  }
}
function setAckedSysErrorCount(n) {
  try {
    localStorage.setItem("asm_acked_sys_errors_" + badgeDaemon, String(Math.max(0, n || 0)));
  } catch {
    // ignore
  }
}
function updateSysErrBadge(count) {
  const total = Math.max(0, Number(count) || 0);
  lastKnownSysErrorCount = total;
  let acked = getAckedSysErrorCount();
  if (total < acked) {
    acked = 0;
    setAckedSysErrorCount(0);
  }
  const unread = Math.max(0, total - acked);
  const badge = document.getElementById("sysLogsErrBadge");
  if (!badge) return;
  badge.textContent = String(unread);
  badge.classList.toggle("hidden", unread <= 0);
}

function applySysErrorCount(res) {
  if (!res.daemonStartedAt || res.daemonStartedAt < badgeDaemon) return;
  if (badgeDaemon !== res.daemonStartedAt) lastKnownSysErrorCount = 0;
  badgeDaemon = res.daemonStartedAt;
  updateSysErrBadge(Math.max(lastKnownSysErrorCount, res.sessionErrors));
}
async function refreshSysErrBadge() {
  try {
    const res = await api("/api/system-logs?level=ERROR&limit=1");
    applySysErrorCount(res);
  } catch {
    // ignore
  }
}

function detailBlock(label, value, cls) {
  if (value == null || value === "") return "";
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return '<div class="detail-label">' + escapeHtml(label) + '</div><pre class="' + (cls || "") + '">' + escapeHtml(text) + "</pre>";
}

function renderSystemLogs() {
  const body = document.getElementById("sysLogsBody");
  const list = sysState.entries;
  if (!list.length) {
    body.innerHTML = '<div class="syslogs-empty">暂无匹配的软件运行日志</div>';
    return;
  }
  body.innerHTML = list
    .slice()
    .reverse()
    .map((e) => {
      const target = state.services.find(s => s.targetId === (e.targetId || e.meta?.targetId));
      const hasDetail = e.stack || (e.meta && Object.keys(e.meta).length);
      return (
        '<div class="syslog-row lvl-' + escapeHtml(e.level) + (e.level === "ERROR" && e.stack ? " open" : "") + '">' +
        '<div class="syslog-head" data-toggle-detail="1">' +
        '<span class="syslog-time mono">' + escapeHtml(fmtTime(e.timestamp)) + "</span>" +
        '<span class="syslog-tag tag-' + escapeHtml(e.level) + '">' + escapeHtml(e.level) + "</span>" +
        '<span class="syslog-tag src-tag">' + escapeHtml(e.source) + "</span>" +
        (target ? breadcrumb(target) : "") + opPill(e.opId || e.meta?.opId) +
        '<span class="syslog-event">' + escapeHtml(e.event) + "</span>" +
        '<span class="syslog-msg">' + escapeHtml(e.message) + "</span>" +
        (hasDetail ? '<span class="syslog-time">详情 ▾</span>' : "") +
        "</div>" +
        (hasDetail ? '<div class="syslog-detail">' + detailBlock("Stack", e.stack, "syslog-error-text") + detailBlock("Meta", e.meta) + "</div>" : "") +
        "</div>"
      );
    })
    .join("");
}

function renderAgentCalls() {
  const body = document.getElementById("agentCallsBody");
  const list = sysState.calls;
  if (!list.length) {
    body.innerHTML = '<div class="syslogs-empty">暂无匹配的 Agent 调用记录</div>';
    return;
  }
  body.innerHTML = list
    .slice()
    .reverse()
    .map((c) => {
      const target = state.services.find(s => s.targetId === c.targetId);
      const argsText = JSON.stringify(c.args ?? {});
      return (
        '<div class="syslog-row ' + (c.ok ? "" : "call-error") + (!c.ok ? " open" : "") + '">' +
        '<div class="syslog-head" data-toggle-detail="1">' +
        '<span class="syslog-time mono">' + escapeHtml(fmtTime(c.timestamp)) + "</span>" +
        '<span class="syslog-tag ' + (c.ok ? "tag-ok" : "tag-ERROR") + '">' + (c.ok ? "成功" : "失败") + "</span>" +
        '<span class="syslog-tag tool-tag">' + escapeHtml(c.tool) + "</span>" +
        '<span class="syslog-tag src-tag">' + escapeHtml(c.client) + "</span>" +
        (target ? breadcrumb(target) : "") + opPill(c.opId) +
        '<span class="syslog-msg mono">' + escapeHtml(argsText) + " → " + escapeHtml(c.ok ? c.resultSummary : c.error || c.resultSummary) + "</span>" +
        '<span class="syslog-tag dur-badge">' + escapeHtml(String(c.durationMs)) + " ms</span>" +
        "</div>" +
        '<div class="syslog-detail">' +
        detailBlock("入参 Args", c.args) +
        detailBlock("返回摘要", c.resultSummary) +
        detailBlock("错误", c.error, "syslog-error-text") +
        detailBlock("Stack", c.stack, "syslog-error-text") +
        "</div></div>"
      );
    })
    .join("");
}

async function fetchSystemLogs() {
  const qs = new URLSearchParams({ limit: "500" });
  const source = document.getElementById("sysSourceFilter").value;
  const level = document.getElementById("sysLevelFilter").value;
  const keyword = document.getElementById("sysKeywordFilter").value.trim();
  if (source) qs.set("source", source);
  if (level) qs.set("level", level);
  if (keyword) qs.set("keyword", keyword);
  try {
    const res = await api("/api/system-logs?" + qs.toString());
    sysState.entries = res.entries || [];
    applySysErrorCount(res);
    renderSystemLogs();
    if (sysState.tab === "system") {
      document.getElementById("sysLogsMeta").textContent = "匹配 " + res.total + " 条 · ERROR " + (res.errorCount || 0);
      document.getElementById("sysLogsDiskInfo").textContent =
        "磁盘: " + (res.disk?.currentFile || "") + " · " + formatBytes(res.disk?.bytes || 0) + " · " + (res.disk?.files || 0) + " 个文件";
    }
  } catch (e) {
    document.getElementById("sysLogsBody").innerHTML = '<div class="syslogs-empty">加载失败: ' + escapeHtml(e.message) + "</div>";
  }
}

async function fetchAgentCalls() {
  const qs = new URLSearchParams({ limit: "500" });
  const tool = document.getElementById("agentToolFilter").value;
  const status = document.getElementById("agentStatusFilter").value;
  const keyword = document.getElementById("agentKeywordFilter").value.trim();
  if (tool) qs.set("tool", tool);
  if (status) qs.set("status", status);
  if (keyword) qs.set("keyword", keyword);
  try {
    const res = await api("/api/system-logs/agent-calls?" + qs.toString());
    sysState.calls = res.entries || [];
    document.getElementById("agentCallsCountBadge").textContent = String(res.stats?.total ?? sysState.calls.length);
    const st = res.stats || {};
    document.getElementById("agentCallsStats").textContent =
      "总计 " + (st.total || 0) + " · 失败 " + (st.errors || 0) + " · 平均耗时 " + (st.avgDurationMs || 0) + " ms";
    renderAgentCalls();
    if (sysState.tab === "agent") {
      document.getElementById("sysLogsMeta").textContent = "";
      document.getElementById("sysLogsDiskInfo").textContent =
        "磁盘: " + (res.disk?.currentFile || "") + " · " + formatBytes(res.disk?.bytes || 0) + " · " + (res.disk?.files || 0) + " 个文件";
    }
  } catch (e) {
    document.getElementById("agentCallsBody").innerHTML = '<div class="syslogs-empty">加载失败: ' + escapeHtml(e.message) + "</div>";
  }
}

function refreshSysLogsPanel() {
  if (sysState.tab === "agent") void fetchAgentCalls();
  else void fetchSystemLogs();
}

function setSysTab(tab) {
  sysState.tab = tab;
  document.getElementById("tabSysLogs").classList.toggle("active", tab === "system");
  document.getElementById("tabAgentCalls").classList.toggle("active", tab === "agent");
  document.getElementById("sysLogsToolbarSystem").classList.toggle("hidden", tab !== "system");
  document.getElementById("sysLogsToolbarAgent").classList.toggle("hidden", tab !== "agent");
  document.getElementById("sysLogsBody").classList.toggle("hidden", tab !== "system");
  document.getElementById("agentCallsBody").classList.toggle("hidden", tab !== "agent");
  refreshSysLogsPanel();
}

function scheduleSysRefresh() {
  if (document.getElementById("sysLogsModal").classList.contains("hidden") || !document.getElementById("sysLogsLive").checked) return;
  clearTimeout(sysState.refreshTimer);
  sysState.refreshTimer = setTimeout(refreshSysLogsPanel, 250);
}

function connectSysLogStream() {
  if (sysNoSse() || sysState.es || typeof EventSource === "undefined") return;
  try {
    const es = new EventSource("/api/system-logs/stream");
    es.onopen = refreshSysErrBadge;
    es.addEventListener("system_log", (ev) => {
      try {
        const e = JSON.parse(ev.data);
        if (e.level === "ERROR") refreshSysErrBadge();
      } catch {}
      scheduleSysRefresh();
    });
    es.addEventListener("agent_call", () => scheduleSysRefresh());
    sysState.es = es;
  } catch {
    // ignore
  }
}

function openSysLogsModal(tab) {
  document.getElementById("sysLogsModal").classList.remove("hidden");
  document.getElementById("auditTitle").textContent = tab === "agent" ? "Agent 请求记录" : "系统日志";
  setSysTab(tab === "agent" ? "agent" : "system");
  connectSysLogStream();
}

function closeSysLogsModal() {
  document.getElementById("sysLogsModal").classList.add("hidden");

}

document.getElementById("btnOpenAgentLogs").onclick = () => openSysLogsModal("agent");
document.getElementById("btnOpenSysLogs").addEventListener("click", () => openSysLogsModal("system"));
document.getElementById("btnCloseSysLogs").addEventListener("click", closeSysLogsModal);
document.getElementById("tabSysLogs").addEventListener("click", () => setSysTab("system"));
document.getElementById("tabAgentCalls").addEventListener("click", () => setSysTab("agent"));
["sysSourceFilter", "sysLevelFilter", "agentToolFilter", "agentStatusFilter"].forEach((id) =>
  document.getElementById(id).addEventListener("change", refreshSysLogsPanel)
);
["sysKeywordFilter", "agentKeywordFilter"].forEach((id) =>
  document.getElementById(id).addEventListener("input", refreshSysLogsPanel)
);
document.getElementById("btnRefreshSysLogs").addEventListener("click", () => {
  void fetchSystemLogs();
  void fetchAgentCalls();
});
document.getElementById("btnExportSysLogs").addEventListener("click", () => {
  window.open("/api/system-logs/download?kind=" + sysState.tab, "_blank");
});
document.getElementById("btnMarkSysLogsRead").addEventListener("click", () => {
  setAckedSysErrorCount(lastKnownSysErrorCount);
  updateSysErrBadge(lastKnownSysErrorCount);
  showToast("已清除系统日志红点提示");
});

document.getElementById("btnClearSysLogs").addEventListener("click", async () => {
  const btn = document.getElementById("btnClearSysLogs");
  const label = sysState.tab === "agent" ? "Agent 调用记录" : "软件运行日志";
  if (!await confirmBeside(btn, "清空全部" + label + "？")) return;
  await api("/api/system-logs/clear", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: sysState.tab }),
  });
  if (sysState.tab === "system") {
    setAckedSysErrorCount(lastKnownSysErrorCount);
    updateSysErrBadge(lastKnownSysErrorCount);
  }
  showToast("已清空" + label);
  void fetchSystemLogs();
  void fetchAgentCalls();
});
document.getElementById("btnCopySysLogs").addEventListener("click", async () => {
  try {
    const [sys, calls] = await Promise.all([
      api("/api/system-logs?limit=200"),
      api("/api/system-logs/agent-calls?limit=100"),
    ]);
    const lines = [];
    lines.push("# App Services Manager MCP 排查信息 (" + new Date().toISOString() + ")");
    lines.push("Daemon: " + (state.stats ? "v" + state.stats.version + " PID " + state.stats.pid : location.host));
    lines.push("UA: " + navigator.userAgent);
    lines.push("", "## 软件运行日志 ERROR/WARN (最近)");
    for (const e of (sys.entries || []).filter((x) => x.level === "ERROR" || x.level === "WARN").slice(-50)) {
      lines.push("[" + e.timestamp + "] [" + e.level + "] [" + e.source + "] " + e.event + " - " + e.message);
      if (e.stack) lines.push(e.stack);
    }
    lines.push("", "## 软件运行日志 (最近 50 条)");
    for (const e of (sys.entries || []).slice(-50)) {
      lines.push("[" + e.timestamp + "] [" + e.level + "] [" + e.source + "] " + e.event + " - " + e.message);
    }
    lines.push("", "## Agent 调用记录 (最近 50 条)");
    for (const c of (calls.entries || []).slice(-50)) {
      lines.push("[" + c.timestamp + "] " + c.tool + " " + (c.ok ? "OK" : "FAIL") + " " + c.durationMs + "ms args=" + JSON.stringify(c.args) + " => " + (c.ok ? c.resultSummary : c.error));
    }
    await navigator.clipboard.writeText(lines.join("\n"));
    showToast("已复制排查信息到剪贴板");
  } catch {
    showToast("复制失败");
  }
});
["sysLogsBody", "agentCallsBody"].forEach((id) =>
  document.getElementById(id).addEventListener("click", (ev) => {
    const head = ev.target.closest("[data-toggle-detail]");
    if (head) head.parentElement.classList.toggle("open");
  })
);
document.getElementById("sysLogsModal").addEventListener("click", (ev) => {
  if (ev.target.id === "sysLogsModal") closeSysLogsModal();
});

// ===== UI error reporting (with recursion guard) =====
let uiReporting = false;
const uiReportRecent = new Map();
function reportUiError(payload) {
  if (uiReporting) return;
  const key = (payload.event || "") + "|" + (payload.message || "");
  const now = Date.now();
  if ((uiReportRecent.get(key) || 0) > now - 5000) return;
  uiReportRecent.set(key, now);
  if (uiReportRecent.size > 200) uiReportRecent.clear();
  uiReporting = true;
  try {
    fetch("/api/system-logs/report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(Object.assign({ source: "ui", level: "ERROR" }, payload)),
      keepalive: true,
    })
      .catch(() => undefined)
      .finally(() => {
        uiReporting = false;
      });
  } catch {
    uiReporting = false;
  }
}

window.addEventListener("error", (ev) => {
  reportUiError({
    event: "ui.window_error",
    message: ev.message || "Script error",
    stack: ev.error && ev.error.stack ? ev.error.stack : undefined,
    meta: { filename: ev.filename, lineno: ev.lineno, colno: ev.colno, url: location.href },
  });
});
window.addEventListener("unhandledrejection", (ev) => {
  const r = ev.reason;
  reportUiError({
    event: "ui.unhandled_rejection",
    message: r && r.message ? r.message : String(r),
    stack: r && r.stack ? r.stack : undefined,
    meta: { url: location.href },
  });
});

(function installFetchReporting() {
  if (typeof window.fetch !== "function") return;
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const url = typeof input === "string" ? input : input && input.url ? input.url : String(input);
    const isReport = url.indexOf("/api/system-logs/report") !== -1;
    const method = ((init && init.method) || (input && input.method) || "GET").toUpperCase();
    try {
      const res = await nativeFetch(input, init);
      if (!isReport && !res.ok && url.indexOf("/api/") !== -1) {
        reportUiError({
          event: "ui.api_error",
          level: res.status >= 500 ? "ERROR" : "WARN",
          message: method + " " + url + " -> HTTP " + res.status,
          meta: { status: res.status, method, url },
        });
      }
      return res;
    } catch (err) {
      if (!isReport) {
        reportUiError({
          event: "ui.api_network_error",
          message: method + " " + url + " failed: " + (err && err.message ? err.message : String(err)),
          meta: { method, url },
        });
      }
      throw err;
    }
  };
})();

connectSysLogStream();
setTimeout(() => void refreshSysErrBadge(), 300);


// ===== Runtime Environment Dependency Management Modal =====
const envState = {
  inventory: null,
  loading: false,
};

function updateEnvWarnBadge(inv) {
  const badge = document.getElementById("envWarnBadge");
  if (!badge || !inv) return;
  const projects = inv.projects || [];
  const missing = projects.filter((p) => p.status === "missing").length;
  const warning = projects.filter((p) => p.status === "warning").length;
  badge.classList.remove("hidden", "env-dot-warn", "env-dot-err");
  if (missing > 0) {
    badge.textContent = String(missing);
    badge.classList.add("env-dot-err");
  } else if (warning > 0) {
    badge.textContent = String(warning);
    badge.classList.add("env-dot-warn");
  } else {
    badge.classList.add("hidden");
  }
}

function renderEnvModal() {
  const inv = envState.inventory;
  if (!inv) return;
  updateEnvWarnBadge(inv);

  const metaEl = document.getElementById("envMetaText");
  if (metaEl) {
    metaEl.textContent = inv.platform + " / " + inv.arch + " · 检测于 " + fmtTime(inv.detectedAt);
  }

  // Mirrors
  const presetEl = document.getElementById("envMirrorPreset");
  if (presetEl && inv.config && inv.config.mirrors) {
    presetEl.value = inv.config.mirrors.preset || "official";
  }

  // Runtime Overview Cards
  const rtGrid = document.getElementById("envRuntimesGrid");
  const jdksHtml = (inv.jdks || []).length
    ? inv.jdks
        .map(
          (j) =>
            '<div class="env-rt-item"><span class="badge badge-maven">JDK ' +
            escapeHtml(j.major) +
            '</span> <span class="mono">' +
            escapeHtml(j.version) +
            '</span> <span class="env-src-tag">' +
            escapeHtml(j.source) +
            '</span><div class="env-rt-path mono">' +
            escapeHtml(j.javaHome) +
            "</div></div>"
        )
        .join("")
    : '<div class="env-rt-empty">未检测到本地 JDK</div>';

  const buildItems = [
    ...(inv.mavens || []).map(
      (m) =>
        '<div class="env-rt-item"><span class="badge badge-maven">Maven</span> <span class="mono">' +
        escapeHtml(m.version) +
        '</span> <span class="env-src-tag">' +
        escapeHtml(m.source) +
        "</span></div>"
    ),
    ...(inv.gradles || []).map(
      (g) =>
        '<div class="env-rt-item"><span class="badge badge-gradle">Gradle</span> <span class="mono">' +
        escapeHtml(g.version) +
        '</span> <span class="env-src-tag">' +
        escapeHtml(g.source) +
        "</span></div>"
    ),
  ].join("");

  const nodesHtml = (inv.nodes || []).length
    ? inv.nodes
        .map(
          (n) =>
            '<div class="env-rt-item"><span class="badge badge-fe">Node ' +
            escapeHtml(n.major) +
            '</span> <span class="mono">v' +
            escapeHtml(n.version) +
            '</span> <span class="env-src-tag">' +
            escapeHtml(n.source) +
            '</span><div class="env-rt-path mono">' +
            escapeHtml(n.nodeHome) +
            "</div></div>"
        )
        .join("")
    : '<div class="env-rt-empty">未检测到本地 Node.js</div>';

  const pmHtml = (inv.packageManagers || [])
    .map(
      (p) =>
        '<span class="badge ' +
        (p.available ? "badge-pm" : "badge-dim") +
        '">' +
        escapeHtml(p.name) +
        (p.available && p.version ? " " + escapeHtml(p.version) : " 未安装") +
        "</span>"
    )
    .join(" ");

  const pythonsHtml = (inv.pythons || []).length
    ? inv.pythons
        .map(
          (p) =>
            '<div class="env-rt-item"><span class="badge badge-python">' +
            escapeHtml((p.kind || "python").toUpperCase()) +
            '</span> <span class="mono">' +
            escapeHtml(p.version || "") +
            '</span> <span class="env-src-tag">' +
            escapeHtml(p.source || "") +
            '</span><div class="env-rt-path mono">' +
            escapeHtml(p.bin || "") +
            "</div></div>"
        )
        .join("")
    : '<div class="env-rt-empty">未检测到 Python / uv / poetry</div>';
  const gosHtml = (inv.gos || []).length
    ? inv.gos
        .map(
          (g) =>
            '<div class="env-rt-item"><span class="badge badge-go">Go</span> <span class="mono">' +
            escapeHtml(g.version || "") +
            '</span> <span class="env-src-tag">' +
            escapeHtml(g.source || "") +
            '</span><div class="env-rt-path mono">' +
            escapeHtml(g.bin || "") +
            "</div></div>"
        )
        .join("")
    : '<div class="env-rt-empty">未检测到 Go 工具链</div>';

  rtGrid.innerHTML =
    '<div class="env-card"><div class="env-card-title">Java JDK (' +
    (inv.jdks || []).length +
    ")</div>" +
    jdksHtml +
    "</div>" +
    '<div class="env-card"><div class="env-card-title">构建工具 (Maven / Gradle)</div>' +
    (buildItems || '<div class="env-rt-empty">未检测到全局 Maven/Gradle（项目可使用 mvnw / gradlew）</div>') +
    "</div>" +
    '<div class="env-card"><div class="env-card-title">Node.js (' +
    (inv.nodes || []).length +
    ")</div>" +
    nodesHtml +
    "</div>" +
    '<div class="env-card"><div class="env-card-title">前端包管理器</div><div class="env-pm-wrap">' +
    pmHtml +
    "</div></div>" +
    '<div class="env-card"><div class="env-card-title">Python (uv / venv / poetry) (' +
    (inv.pythons || []).length +
    ")</div>" +
    pythonsHtml +
    "</div>" +
    '<div class="env-card"><div class="env-card-title">Go (' +
    (inv.gos || []).length +
    ")</div>" +
    gosHtml +
    "</div>";

  // Per-project diagnostics, build tool version overrides & custom dependency config files
  const projEl = document.getElementById("envProjectsList");
  const projects = inv.projects || [];
  if (!projects.length) {
    projEl.innerHTML = '<div class="syslogs-empty">尚未导入项目，导入后可在此检测依赖、按项目切换脚手架版本及指定 settings.xml / init.gradle / .npmrc。</div>';
  } else {
    const jdkOpts = (selected) =>
      '<option value="">JDK: 自动匹配</option>' +
      (inv.jdks || [])
        .map(
          (j) =>
            '<option value="' +
            escapeHtml(j.javaHome) +
            '" ' +
            (selected === j.javaHome ? "selected" : "") +
            ">JDK " +
            escapeHtml(j.major) +
            " (" +
            escapeHtml(j.version) +
            ", " +
            escapeHtml(j.source) +
            ")</option>"
        )
        .join("");

    const mavenOpts = (selected) =>
      '<option value="">Maven: 自动/Wrapper</option>' +
      (inv.mavens || [])
        .map(
          (m) =>
            '<option value="' +
            escapeHtml(m.bin) +
            '" ' +
            (selected === m.bin ? "selected" : "") +
            ">Maven " +
            escapeHtml(m.version) +
            " (" +
            escapeHtml(m.source) +
            ")</option>"
        )
        .join("");

    const gradleOpts = (selected) =>
      '<option value="">Gradle: 自动/Wrapper</option>' +
      (inv.gradles || [])
        .map(
          (g) =>
            '<option value="' +
            escapeHtml(g.bin) +
            '" ' +
            (selected === g.bin ? "selected" : "") +
            ">Gradle " +
            escapeHtml(g.version) +
            " (" +
            escapeHtml(g.source) +
            ")</option>"
        )
        .join("");

    const nodeOpts = (selected) =>
      '<option value="">Node: 自动匹配</option>' +
      (inv.nodes || [])
        .map(
          (n) =>
            '<option value="' +
            escapeHtml(n.nodeHome) +
            '" ' +
            (selected === n.nodeHome ? "selected" : "") +
            ">Node v" +
            escapeHtml(n.version) +
            " (" +
            escapeHtml(n.source) +
            ")</option>"
        )
        .join("");

    const pmOpts = (selected) =>
      '<option value="">包管理器: 自动</option>' +
      ["npm", "pnpm", "yarn", "bun"]
        .map(
          (pm) =>
            '<option value="' +
            pm +
            '" ' +
            (selected === pm ? "selected" : "") +
            ">" +
            pm +
            "</option>"
        )
        .join("");

    const existsBadge = (val, exists, isDirWarn) => {
      if (!val) return "";
      if (exists === true) return '<span class="env-exists-badge ok">✓ 存在</span>';
      if (exists === false) {
        return isDirWarn
          ? '<span class="env-exists-badge warn">待创建</span>'
          : '<span class="env-exists-badge missing">✗ 不存在</span>';
      }
      return "";
    };

    const cfgRow = (label, field, value, placeholder, mode, ext, exists, isDirWarn) =>
      '<div class="env-cfg-row">' +
      '<span class="env-cfg-label">' +
      escapeHtml(label) +
      "</span>" +
      '<div class="env-cfg-input-wrap">' +
      '<input class="input input-sm flex-1 mono" data-proj-field="' +
      escapeHtml(field) +
      '" value="' +
      escapeHtml(value || "") +
      '" placeholder="' +
      escapeHtml(placeholder) +
      '" />' +
      existsBadge(value, exists, isDirWarn) +
      '<button class="btn btn-xs btn-ghost" type="button" data-browse-field="' +
      escapeHtml(field) +
      '" data-browse-mode="' +
      escapeHtml(mode) +
      '" data-browse-ext="' +
      escapeHtml(ext || "") +
      '">' +
      (mode === "dir" ? "选择目录" : "选择文件") +
      "</button>" +
      "</div></div>";

    projEl.innerHTML = projects
      .map((p) => {
        const ov = p.override || {};
        const eff = p.effectiveConfig || {};
        const statusText = p.status === "ok" ? "环境正常" : p.status === "warning" ? "存在警告" : "缺少依赖";
        const statusCls = p.status === "ok" ? "tag-ok" : p.status === "warning" ? "tag-WARN" : "tag-ERROR";
        const reqChips = [];
        if (p.hasJavaServices) reqChips.push("Java " + (p.requiredJavaVersion || "auto"));
        if (p.requiredBuildTool) reqChips.push(p.requiredBuildTool + (p.hasWrapper ? " (wrapper)" : ""));
        if (p.hasFrontendServices) reqChips.push("Node " + (p.requiredNodeVersion || "auto"));
        if (p.requiredPackageManager) reqChips.push(p.requiredPackageManager);

        const issuesHtml = (p.issues || [])
          .map(
            (iss) =>
              '<div class="env-issue env-issue-' +
              escapeHtml(iss.severity) +
              '"><div><strong>' +
              escapeHtml(iss.message) +
              '</strong><div class="env-issue-hint">' +
              escapeHtml(iss.hint) +
              "</div></div>" +
              (iss.installable
                ? '<button class="btn btn-xs btn-primary" data-env-install-kind="' +
                  escapeHtml(iss.installable.kind) +
                  '" data-env-install-ver="' +
                  escapeHtml(iss.installable.version) +
                  '">一键安装</button>'
                : "") +
              "</div>"
          )
          .join("");

        const cfgRows = [];
        if (p.hasJavaServices) {
          if (!p.requiredBuildTool || p.requiredBuildTool === "maven") {
            cfgRows.push(
              cfgRow(
                "Maven settings.xml",
                "mavenSettingsPath",
                ov.mavenSettingsPath || "",
                "如 ~/.m2/settings-corp.xml 或相对路径",
                "file",
                ".xml",
                eff.mavenSettingsExists,
                false
              )
            );
            cfgRows.push(
              cfgRow(
                "Maven 本地仓库",
                "mavenLocalRepo",
                ov.mavenLocalRepo || "",
                "自定义 -Dmaven.repo.local 目录",
                "dir",
                "",
                eff.mavenLocalRepoExists,
                true
              )
            );
          }
          if (p.requiredBuildTool === "gradle") {
            cfgRows.push(
              cfgRow(
                "Gradle init.gradle",
                "gradleInitScript",
                ov.gradleInitScript || "",
                "如 ~/.gradle/init-corp.gradle",
                "file",
                ".gradle,.kts",
                eff.gradleInitScriptExists,
                false
              )
            );
            cfgRows.push(
              cfgRow(
                "GRADLE_USER_HOME",
                "gradleUserHome",
                ov.gradleUserHome || "",
                "自定义 GRADLE_USER_HOME 目录",
                "dir",
                "",
                eff.gradleUserHomeExists,
                true
              )
            );
          }
        }
        if (p.hasFrontendServices) {
          cfgRows.push(
            cfgRow(
              "前端 .npmrc",
              "npmrcPath",
              ov.npmrcPath || "",
              "如 ./.npmrc 或 ~/.npmrc-corp",
              "file",
              ".npmrc",
              eff.npmrcExists,
              false
            )
          );
        }

        return (
          '<div class="env-proj-card" data-env-proj="' +
          escapeHtml(p.projectRoot) +
          '">' +
          '<div class="env-proj-head">' +
          '<div><strong>' +
          escapeHtml(p.projectName) +
          '</strong> <span class="syslog-tag ' +
          statusCls +
          '">' +
          statusText +
          '</span> <span class="env-req-chips mono">' +
          escapeHtml(reqChips.join(" · ")) +
          "</span></div>" +
          '<div class="env-proj-controls">' +
          (p.hasJavaServices
            ? '<select class="select select-sm" data-proj-jdk="' +
              escapeHtml(p.projectRoot) +
              '">' +
              jdkOpts(ov.javaHome || "") +
              "</select>" +
              (!p.requiredBuildTool || p.requiredBuildTool === "maven"
                ? '<select class="select select-sm" data-proj-maven="' +
                  escapeHtml(p.projectRoot) +
                  '">' +
                  mavenOpts(ov.mavenBin || "") +
                  "</select>"
                : "") +
              (p.requiredBuildTool === "gradle"
                ? '<select class="select select-sm" data-proj-gradle="' +
                  escapeHtml(p.projectRoot) +
                  '">' +
                  gradleOpts(ov.gradleBin || "") +
                  "</select>"
                : "")
            : "") +
          (p.hasFrontendServices
            ? '<select class="select select-sm" data-proj-node="' +
              escapeHtml(p.projectRoot) +
              '">' +
              nodeOpts(ov.nodeHome || "") +
              "</select>" +
              '<select class="select select-sm" data-proj-pm="' +
              escapeHtml(p.projectRoot) +
              '">' +
              pmOpts(ov.packageManager || "") +
              "</select>"
            : "") +
          '<button class="btn btn-xs btn-primary" data-save-proj-env="' +
          escapeHtml(p.projectRoot) +
          '">保存</button>' +
          (p.override
            ? '<button class="btn btn-xs btn-ghost" data-reset-proj-env="' +
              escapeHtml(p.projectRoot) +
              '">重置</button>'
            : "") +
          "</div></div>" +
          (cfgRows.length ? '<div class="env-cfg-grid">' + cfgRows.join("") + "</div>" : "") +
          (issuesHtml ? '<div class="env-issues">' + issuesHtml + "</div>" : "") +
          "</div>"
        );
      })
      .join("");
  }

  // Install Jobs
  const jobsEl = document.getElementById("envInstallJobs");
  const jobs = inv.installJobs || [];
  if (!jobs.length) {
    jobsEl.innerHTML = "";
    jobsEl.classList.add("hidden");
  } else {
    jobsEl.classList.remove("hidden");
    jobsEl.innerHTML =
      '<div class="env-section-label">安装任务进度</div>' +
      jobs
        .slice(0, 6)
        .map(
          (j) =>
            '<div class="env-job-row"><span class="badge">' +
            escapeHtml(j.kind.toUpperCase() + " " + j.version) +
            '</span> <span class="syslog-tag ' +
            (j.status === "done" ? "tag-ok" : j.status === "failed" ? "tag-ERROR" : "tag-INFO") +
            '">' +
            escapeHtml(j.status) +
            '</span> <span class="flex-1">' +
            escapeHtml(j.message) +
            '</span> <span class="mono">' +
            escapeHtml(j.progress) +
            "%</span></div>"
        )
        .join("");
  }
}

async function loadEnvInventory(refresh = false) {
  try {
    envState.loading = true;
    const inv = await api("/api/env" + (refresh ? "?refresh=1" : ""));
    envState.inventory = inv;
    renderEnvModal();
  } catch (e) {
    showToast("加载运行环境失败: " + e.message, 4000);
  } finally {
    envState.loading = false;
  }
}

function openEnvModal() {
  openSettings("env");
  void loadEnvInventory(false);
}

function closeEnvModal() {
  closeSettings();
}

async function triggerEnvInstall(kind, version) {
  try {
    const res = await api("/api/env/install", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind, version }),
    });
    showToast("已开始下载并安装 " + kind.toUpperCase() + " " + version);
    if (envState.inventory && res.job) {
      envState.inventory.installJobs = [res.job, ...(envState.inventory.installJobs || [])];
      renderEnvModal();
    }
  } catch (e) {
    showToast("触发安装失败: " + e.message, 4000);
  }
}

document.getElementById("btnOpenEnv").addEventListener("click", openEnvModal);
document.getElementById("btnCloseEnv").addEventListener("click", closeEnvModal);
document.getElementById("envModal").addEventListener("click", (ev) => {
  if (ev.target.id === "envModal") closeEnvModal();
});
document.getElementById("btnRefreshEnv").addEventListener("click", () => {
  showToast("正在重新扫描本机 JDK / Maven / Node / Python / Go...");
  void loadEnvInventory(true);
});
document.getElementById("btnSaveMirror").addEventListener("click", async () => {
  const preset = document.getElementById("envMirrorPreset").value;
  try {
    await api("/api/env/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mirrors: { preset } }),
    });
    showToast("已切换镜像源为：" + (preset === "china" ? "国内镜像源" : "官方源"));
    void loadEnvInventory(false);
  } catch (e) {
    showToast("保存镜像源失败: " + e.message, 4000);
  }
});
// Reusable local file/directory picker modal backed by GET /api/fs/browse
const fsPickerState = { mode: "file", ext: "", currentPath: "", parentPath: null, onSelect: null };

async function loadFsPickerDir(targetPath) {
  const listEl = document.getElementById("fsPickerList");
  listEl.innerHTML = '<div class="syslogs-empty">正在读取目录...</div>';
  try {
    const qs = new URLSearchParams();
    if (targetPath) qs.set("path", targetPath);
    qs.set("mode", fsPickerState.mode);
    if (fsPickerState.ext) qs.set("ext", fsPickerState.ext);
    const res = await api("/api/fs/browse?" + qs.toString());
    fsPickerState.currentPath = res.currentPath;
    fsPickerState.parentPath = res.parentPath;
    document.getElementById("fsPickerCurrentPath").textContent = res.currentPath;
    document.getElementById("fsPickerPathInput").value = res.currentPath;
    document.getElementById("btnFsPickerUp").disabled = !res.parentPath;

    const entries = res.entries || [];
    if (!entries.length) {
      listEl.innerHTML = '<div class="syslogs-empty">当前目录无匹配项</div>';
      return;
    }
    listEl.innerHTML = entries
      .map(
        (e) =>
          '<div class="fs-picker-item" data-fp-path="' +
          escapeHtml(e.path) +
          '" data-fp-dir="' +
          (e.isDirectory ? "1" : "0") +
          '"><span>' +
          (e.isDirectory ? "📁 " : "📄 ") +
          escapeHtml(e.name) +
          "</span></div>"
      )
      .join("");
  } catch (e) {
    listEl.innerHTML = '<div class="syslogs-empty">读取失败: ' + escapeHtml(e.message) + "</div>";
  }
}

function openFsPicker({ mode, ext, initialPath, title, onSelect }) {
  fsPickerState.mode = mode === "dir" ? "dir" : "file";
  fsPickerState.ext = ext || "";
  fsPickerState.onSelect = onSelect;
  document.getElementById("fsPickerTitle").textContent = title || (mode === "dir" ? "选择目录" : "选择配置文件");
  document.getElementById("btnFsPickerSelectDir").classList.toggle("hidden", fsPickerState.mode !== "dir");
  document.getElementById("fsPickerModal").classList.remove("hidden");
  void loadFsPickerDir(initialPath || "");
}

function closeFsPicker() {
  document.getElementById("fsPickerModal").classList.add("hidden");
  fsPickerState.onSelect = null;
}

document.getElementById("btnCloseFsPicker").addEventListener("click", closeFsPicker);
document.getElementById("fsPickerModal").addEventListener("click", (ev) => {
  if (ev.target.id === "fsPickerModal") closeFsPicker();
});
document.getElementById("btnFsPickerUp").addEventListener("click", () => {
  if (fsPickerState.parentPath) void loadFsPickerDir(fsPickerState.parentPath);
});
document.getElementById("btnFsPickerGo").addEventListener("click", () => {
  const p = document.getElementById("fsPickerPathInput").value.trim();
  if (p) void loadFsPickerDir(p);
});
document.getElementById("fsPickerPathInput").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") {
    const p = ev.target.value.trim();
    if (p) void loadFsPickerDir(p);
  }
});
document.getElementById("btnFsPickerSelectDir").addEventListener("click", () => {
  if (fsPickerState.onSelect && fsPickerState.currentPath) {
    fsPickerState.onSelect(fsPickerState.currentPath);
  }
  closeFsPicker();
});
document.getElementById("fsPickerList").addEventListener("click", (ev) => {
  const row = ev.target.closest("[data-fp-path]");
  if (!row) return;
  const fp = row.getAttribute("data-fp-path");
  const isDir = row.getAttribute("data-fp-dir") === "1";
  if (isDir) {
    void loadFsPickerDir(fp);
  } else {
    if (fsPickerState.onSelect) fsPickerState.onSelect(fp);
    closeFsPicker();
  }
});

document.getElementById("envModal").addEventListener("click", async (ev) => {
  const installBtn = ev.target.closest("[data-env-install-kind]");
  if (installBtn) {
    await triggerEnvInstall(
      installBtn.getAttribute("data-env-install-kind"),
      installBtn.getAttribute("data-env-install-ver")
    );
    return;
  }

  const browseBtn = ev.target.closest("[data-browse-field]");
  if (browseBtn) {
    const field = browseBtn.getAttribute("data-browse-field");
    const mode = browseBtn.getAttribute("data-browse-mode") || "file";
    const ext = browseBtn.getAttribute("data-browse-ext") || "";
    const card = browseBtn.closest(".env-proj-card");
    const projectRoot = card ? card.getAttribute("data-env-proj") : "";
    const input = card ? card.querySelector('[data-proj-field="' + field + '"]') : null;
    openFsPicker({
      mode,
      ext,
      initialPath: (input && input.value.trim()) || projectRoot || "",
      title: mode === "dir" ? "选择目录" : "选择配置文件 (" + (ext || "所有文件") + ")",
      onSelect: (chosen) => {
        if (input) input.value = chosen;
      },
    });
    return;
  }

  const resetBtn = ev.target.closest("[data-reset-proj-env]");
  if (resetBtn) {
    const projectRoot = resetBtn.getAttribute("data-reset-proj-env");
    await api("/api/env/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project: { projectRoot, override: null } }),
    });
    showToast("已重置该项目运行环境与依赖配置");
    void loadEnvInventory(false);
    return;
  }

  const saveProjBtn = ev.target.closest("[data-save-proj-env]");
  if (saveProjBtn) {
    const projectRoot = saveProjBtn.getAttribute("data-save-proj-env");
    const card = saveProjBtn.closest(".env-proj-card");
    const jdkSel = card ? card.querySelector("[data-proj-jdk]") : null;
    const mvnSel = card ? card.querySelector("[data-proj-maven]") : null;
    const gradleSel = card ? card.querySelector("[data-proj-gradle]") : null;
    const nodeSel = card ? card.querySelector("[data-proj-node]") : null;
    const pmSel = card ? card.querySelector("[data-proj-pm]") : null;
    const override = {};
    if (jdkSel && jdkSel.value) override.javaHome = jdkSel.value;
    if (mvnSel && mvnSel.value) override.mavenBin = mvnSel.value;
    if (gradleSel && gradleSel.value) override.gradleBin = gradleSel.value;
    if (nodeSel && nodeSel.value) override.nodeHome = nodeSel.value;
    if (pmSel && pmSel.value) override.packageManager = pmSel.value;
    if (card) {
      for (const inp of card.querySelectorAll("[data-proj-field]")) {
        const k = inp.getAttribute("data-proj-field");
        const v = inp.value.trim();
        if (k && v) override[k] = v;
      }
    }
    await api("/api/env/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        project: {
          projectRoot,
          override: Object.keys(override).length ? override : null,
        },
      }),
    });
    showToast("已保存项目脚手架版本与依赖配置文件");
    void loadEnvInventory(false);
  }
});

setTimeout(() => void loadEnvInventory(false), 500);

window.openImportModal = openImportModal;
if (window.__INITIAL_STATE__) {
  state.projects = window.__INITIAL_STATE__.projects || [];
  state.services = window.__INITIAL_STATE__.services || [];
  state.stats = window.__INITIAL_STATE__.stats || null;
  if (window.__INITIAL_STATE__.version) {
    document.getElementById("versionPillText").textContent =
      "v" + window.__INITIAL_STATE__.version.currentVersion;
  }
  renderSidebar();
  renderStats();
  renderServices();
  renderDetailDrawer();
} else {
  refreshAll();
}
const qsInit = new URLSearchParams(location.search);
if (qsInit.has("openEnv")) {
  openEnvModal();
}
if (qsInit.has("openSysLogs")) {
  openSysLogsModal(qsInit.get("sysTab") === "agent" ? "agent" : "system");
}
const openLogsParam = qsInit.get("openLogs");
if (openLogsParam && state.services.length > 0) {
  const target = state.services.find(
    (s) => s.serviceId === openLogsParam || s.name === openLogsParam
  );
  if (target) {
    openLogDrawer(target.projectRoot, target.name, qsInit.get("tab") === "errors" ? "errors" : "live");
  }
}
if (!qsInit.has("nosse")) {
  setTimeout(() => void loadVersionInfo(false), 600);
}
if (!new URLSearchParams(location.search).has("nosse")) {
  window.addEventListener("load", () => setTimeout(connectSse, 80));
}
window.addEventListener("load", () => setTimeout(initAgentActivityBar, 90));

function switchSettingsTab(tab) {
  state.settingsTab = tab || "general";
  document.querySelectorAll("[data-settings-tab]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-settings-tab") === state.settingsTab);
  });
  document.querySelectorAll("[data-settings-panel]").forEach((panel) => {
    panel.classList.toggle("hidden", panel.getAttribute("data-settings-panel") !== state.settingsTab);
  });
  if (state.settingsTab === "env") void loadEnvInventory(false);
  if (state.settingsTab === "version") void loadVersionInfo(false);
  if (state.settingsTab === "plugins" && typeof window.__loadPlugins === "function") {
    void window.__loadPlugins();
  }
}

function setActivityView(view) {
  closeMcpModal();
  state.activityView = view || "services";
  const shell = document.querySelector(".app-shell");
  if (shell) {
    shell.classList.toggle("is-settings", state.activityView === "settings");
    shell.classList.toggle("is-logs", state.activityView === "logs");
    shell.classList.toggle("is-groups", state.activityView === "groups");
  }
  const settings = document.getElementById("settingsModal");
  if (settings) settings.classList.toggle("hidden", state.activityView !== "settings");
  if (state.activityView === "settings") switchSettingsTab(state.settingsTab || "theme");
  if (state.activityView === "logs") {
    const drawer = document.getElementById("logDrawer");
    if (drawer) drawer.classList.remove("hidden");
  }
  if (state.activityView === "groups" && !state.selectedLaunchGroupId && state.launchGroups[0]) {
    state.selectedLaunchGroupId = state.launchGroups[0].id;
    renderServices();
  }
  const title = document.getElementById("viewTitle");
  if (title && !state.selectedProject && !state.selectedLaunchGroupId) {
    const labels = { services: "全部项目", groups: "启动组", logs: "活动与日志", settings: "设置" };
    if (labels[state.activityView]) title.textContent = labels[state.activityView];
  }
}

function openSettings(tab) {
  switchSettingsTab(tab || "theme");
  setActivityView("settings");
}

function openMcpModal() {
  const modal = document.getElementById("mcpModal");
  if (!modal) return;
  setActivityView("services");
  modal.classList.remove("hidden");
  void loadMcpClients();
}
window.openMcpModal = openMcpModal;

function closeMcpModal() {
  const modal = document.getElementById("mcpModal");
  if (modal) modal.classList.add("hidden");
}

function closeSettings() {
  setActivityView("services");
}

window.openSettings = openSettings;
window.openImportModal = openImportModal;

async function loadMcpClients() {
  const box = document.getElementById("mcpClientsBox");
  if (!box) return;
  try {
    const data = await api("/api/mcp/clients");
    state.mcpClients = data;
    const clients = data.clients || [];
    const cmd = data.serveCommand || {};
    renderMcpFields();
    box.innerHTML =
      clients
        .map((c) => {
          const status = c.alreadyConfigured
            ? '<span class="badge badge-fe">已接入</span>'
            : c.stale
              ? '<span class="badge badge-warn">路径失效</span>'
              : '<span class="badge">未接入</span>';
          const others = (c.otherServers || []).length
            ? "其他服务: " + c.otherServers.map(escapeHtml).join(", ")
            : "尚无其他 MCP 服务";
          const action = c.alreadyConfigured ? "更新配置" : "一键写入";
          const installDisabled = c.jsonInvalid ? " disabled" : "";
          return (
            '<div class="mcp-client-card">' +
            '<div class="mcp-client-head"><strong>' +
            escapeHtml(c.name) +
            "</strong>" +
            '<small class="badge">' + (c.id === "codex" ? "TOML" : c.id === "claude-code" ? "JSON / CLI" : "JSON") + "</small>" + status +
            "</div>" +
            '<div class="mcp-client-path mono" title="' + escapeHtml(c.configPath) + '">' +
            escapeHtml(c.configPath) +
            "</div>" +
            '<div class="mcp-client-hint">' +
            escapeHtml(c.detectedHint) +
            " · " +
            others +
            "</div>" +
            '<div class="mcp-client-actions">' +
            '<button class="btn btn-sm btn-secondary" data-mcp-install="' +
            escapeHtml(c.id) +
            '"' +
            installDisabled +
            ">" +
            action +
            "</button>" +
            '<button class="btn btn-sm btn-secondary" data-mcp-test="' +
            escapeHtml(c.id) +
            '">检查配置</button>' +
            '<button class="btn btn-sm btn-ghost" data-mcp-copy="' +
            escapeHtml(c.id) +
            '">复制配置</button>' +
            (c.id === "vscode" && state.selectedProject ? '<button class="btn btn-sm" data-workspace-mcp>写入工作区</button>' : "") +
            (c.id === "claude-code" ? '<button class="btn btn-sm" data-claude-cli>复制 CLI</button>' : "") +
            "</div></div>"
          );
        })
        .join("") + '<div class="mcp-client-card"><strong>Pi / 通用客户端</strong><div id="genericFields"></div></div>';
    showCopyFields("genericFields", runtimeFields(cmd));
  } catch (e) {
    box.textContent = "探测失败: " + (e && e.message ? e.message : e);
  }
}

function runtimeFields(cmd) {
  return [["Command",cmd.command],["Args",JSON.stringify(cmd.args)],["Env",JSON.stringify(cmd.env || {})]];
}
function mcpFields(format) {
  const cmd = state.mcpClients.serveCommand;
  const key = "app-services-manager";
  if (format === "绝对路径") return [["Node",cmd.command],["入口",cmd.args[0]]];
  if (format === "TOML") return [["TOML","[mcp_servers."+key+"]\ncommand = "+JSON.stringify(cmd.command)+"\nargs = "+JSON.stringify(cmd.args)]];
  if (format === "CLI 命令") {
    const quote = value => "'" + value.replaceAll("'", navigator.platform.includes("Win") ? "''" : "'\\''") + "'";
    return ["claude","codex"].map(cli => [cli,cli+" mcp add "+key+" -- "+[cmd.command,...cmd.args].map(quote).join(" ")]);
  }
  return [[format,JSON.stringify({[format === "VS Code JSON" ? "servers":"mcpServers"]:{[key]:cmd}},null,2)]];
}
async function copyText(value) {
  try { await navigator.clipboard.writeText(value); showToast("已复制",1800); } catch { showToast("复制失败，请手动选择文本"); }
}
function showCopyFields(id, fields) {
  const box = document.getElementById(id);
  box.replaceChildren();
  for (const [label,value] of fields) {
    const row = document.createElement("div"), code = document.createElement("pre"), button = document.createElement("button");
    code.textContent = value;
    button.className = "btn btn-xs"; button.textContent = "复制 "+label; button.onclick = async () => {
      try {
        await navigator.clipboard.writeText(value);
        button.textContent = "已复制";
        setTimeout(()=>button.textContent = "复制 "+label,1800);
      } catch {showToast("复制失败，请手动选择文本");}
    };
    row.append(button,code); box.append(row);
  }
}
function renderMcpFields() {
  const cmd = state.mcpClients.serveCommand;
  showCopyFields("runtimeFields",[["Node",cmd.command],["入口",cmd.args[0]]]);
  showCopyFields("snippetFields",mcpFields(document.getElementById("snippetFormat").value));
}
document.getElementById("snippetFormat").onchange = renderMcpFields;
document.getElementById("selfTest").onclick = async event => {
  const btn = event.currentTarget, output = document.getElementById("selfResult");
  btn.disabled = true; output.textContent = "握手中…";
  try {
    const result = await api("/api/mcp/selftest",{method:"POST"});
    output.textContent = result.ok ? "握手通过 · "+result.toolCount+" 个工具 · "+result.latencyMs+" ms" : "握手失败 · "+result.error+" "+(result.stderr || "");
    output.dataset.status = result.ok ? "ok" : "error";
    if (!result.ok && result.stderr) { const copy = document.createElement("button"); copy.textContent = "复制错误输出"; copy.onclick = ()=>copyText(result.stderr); output.append(copy); }
    if (result.ok) { const details = document.createElement("details"), summary = document.createElement("summary"); summary.textContent = "工具清单"; details.append(summary,result.tools.join("、")); output.append(details); }
  } catch (e) { output.textContent = e.message; } finally { btn.disabled = false; }
};
document.getElementById("customBrowse").onclick = () => openFsPicker({mode:"file",ext:".json,.toml",onSelect:path => document.getElementById("customPath").value = path});
document.getElementById("customWrite").onclick = async () => {
  const output = document.getElementById("customResult");
  try {
    const {result} = await api("/api/mcp/clients/custom",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({configPath:document.getElementById("customPath").value,serverName:document.getElementById("customName").value,format:document.getElementById("customFormat").value})});
    output.textContent = result.backupPath ? "已写入，备份位于 "+result.backupPath : "配置已就绪";
  } catch(e) {output.textContent = e.message;}
};
async function testMcpClientFromUi(client) {
  try {
    const data = await api("/api/mcp/clients/test?client=" + encodeURIComponent(client));
    const failed = (data.checks || []).filter((c) => !c.ok);
    if (data.ok) showToast("连通性正常：" + client, 3500);
    else showToast("连通性失败：" + failed.map((c) => c.name + " " + c.detail).join("；"), 5000);
  } catch (e) {
    showToast("连通性测试失败: " + e.message, 4000);
  }
}

async function installMcpClientFromUi(client) {
  try {
    const res = await api("/api/mcp/clients/install", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client }),
    });
    const r = res.result || {};
    const actionLabel = r.action === "created" ? "已创建配置" : r.action === "merged" ? "已增量合并" : "已是最新，无需改写";
    await loadMcpClients();
    const card = document.querySelector('[data-mcp-install="'+client+'"]').closest(".mcp-client-card");
    card.querySelector(".mcp-client-hint").textContent = actionLabel+" · 保留其余 "+r.otherServers.length+" 项"+(r.backupPath ? " · 已备份至 "+r.backupPath : "");
  } catch(e) {
    document.querySelector('[data-mcp-install="'+client+'"]').closest(".mcp-client-card").querySelector(".mcp-client-hint").textContent = "接入失败："+e.message;
  }
}

(function initSettingsShell() {
  const modal = document.getElementById("settingsModal");
  const btnOpen = document.getElementById("btnOpenSettings");
  const btnClose = document.getElementById("btnCloseSettings");
  if (btnOpen) btnOpen.addEventListener("click", () => openSettings("theme"));
  if (btnClose) btnClose.addEventListener("click", closeSettings);
  if (modal) {
    modal.addEventListener("click", (e) => {
      if (e.target === modal) closeSettings();
    });
  }
  document.querySelectorAll("[data-settings-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchSettingsTab(btn.getAttribute("data-settings-tab")));
  });
  const mcpBox = document.getElementById("mcpClientsBox");
  if (mcpBox) {
    mcpBox.addEventListener("click", (e) => {
      if (e.target.closest("[data-claude-cli]")) void copyText(mcpFields("CLI 命令")[0][1]);
      if (e.target.closest("[data-workspace-mcp]")) {
        document.getElementById("customPath").value = state.selectedProject + "/.vscode/mcp.json";
        document.getElementById("customFormat").value = "auto";
        document.getElementById("customWrite").click();
      }
      const installBtn = e.target.closest("[data-mcp-install]");
      if (installBtn) void installMcpClientFromUi(installBtn.getAttribute("data-mcp-install"));
      const testBtn = e.target.closest("[data-mcp-test]");
      if (testBtn) void testMcpClientFromUi(testBtn.getAttribute("data-mcp-test"));
      const copyBtn = e.target.closest("[data-mcp-copy]");
      if (copyBtn) { const id = copyBtn.dataset.mcpCopy; void copyText(mcpFields(id === "codex" ? "TOML" : id === "vscode" ? "VS Code JSON" : "JSON")[0][1]); }
    });
  }
  const btnMcp = document.getElementById("btnOpenMcp");
  const btnCloseMcp = document.getElementById("btnCloseMcp");
  const mcpModal = document.getElementById("mcpModal");
  if (btnMcp) btnMcp.addEventListener("click", () => openMcpModal());
  if (btnCloseMcp) btnCloseMcp.addEventListener("click", closeMcpModal);
  if (mcpModal) {
    mcpModal.addEventListener("click", (e) => {
      if (e.target === mcpModal) closeMcpModal();
    });
  }
  const startAll = document.getElementById("btnStartAll");
  const stopAll = document.getElementById("btnStopAll");
  if (startAll) {
    startAll.addEventListener("click", () => {
      const root = startAll.getAttribute("data-root");
      if (root) void handleProjectBatchAction("start-all", root);
    });
  }
  if (stopAll) {
    stopAll.addEventListener("click", () => {
      const root = stopAll.getAttribute("data-root");
      if (root) void handleProjectBatchAction("stop-all", root);
    });
  }
  const svcContainerForLg = document.getElementById("servicesContainer");
  if (svcContainerForLg) {
    svcContainerForLg.addEventListener("change", (e) => {
      if (e.target && e.target.id === "lgProjectInput" && state.editingLaunchGroup) {
        state.editingLaunchGroup.projectRoot = e.target.value;
        const nameEl = document.getElementById("lgNameInput");
        if (nameEl) state.editingLaunchGroup.name = nameEl.value;
        renderServices();
      }
    });
  }
  const startGroup = document.getElementById("btnStartGroup");
  const stopGroup = document.getElementById("btnStopGroup");
  if (startGroup) {
    startGroup.addEventListener("click", async () => {
      if (!state.selectedLaunchGroupId) return;
      try {
        showToast("正在按序启动组…");
        const res = await api("/api/launch-groups/" + encodeURIComponent(state.selectedLaunchGroupId) + "/start", {
          method: "POST",
        });
        if (res.middlewareWarnings && res.middlewareWarnings.length) {
          showMiddlewareWarningToast(res.groupName || "启动组", res.middlewareWarnings, res.projectRoot);
        } else {
          showToast(res.message || "启动组完成", 5000);
        }
        await refreshAll();
      } catch (err) {
        showToast(err.message, 4000);
      }
    });
  }
  if (stopGroup) {
    stopGroup.addEventListener("click", async () => {
      const group = state.launchGroups.find(g => g.id === state.selectedLaunchGroupId);
      if (!group || !await confirmBeside(stopGroup, "停止启动组 " + group.name + " 中的 " + group.members.length + " 个服务？")) return;
      if (state.selectedLaunchGroupId !== group.id) return;
      try {
        const res = await api("/api/launch-groups/" + encodeURIComponent(state.selectedLaunchGroupId) + "/stop", {
          method: "POST",
        });
        showToast(res.message || "已停止", 4000);
        await refreshAll();
      } catch (err) {
        showToast(err.message, 4000);
      }
    });
  }
  const failedWrap = document.getElementById("kpiFailedWrap");
  if (failedWrap) {
    failedWrap.addEventListener("click", () => {
      state.listFilter = "failed";
      document.querySelectorAll("[data-list-filter]").forEach((el) => {
        el.classList.toggle("active", el.getAttribute("data-list-filter") === "failed");
      });
      renderServices();
    });
  }
})();

(function initFilterCapsules() {
  const bar = document.getElementById("filterCapsules");
  if (!bar) return;
  bar.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-list-filter]");
    if (!btn) return;
    state.listFilter = btn.getAttribute("data-list-filter") || "all";
    if (state.listFilter === "compare" && state.selectedProject) {
      state.selectedProject = null;
      void refreshAll();
    }
    state.statusFilter = "";
    bar.querySelectorAll(".filter-capsule").forEach((el) => {
      el.classList.toggle("active", el === btn);
    });
    renderServices();
  });
})();

(function initDetailDrawer() {
  const btn = document.getElementById("btnCloseDetail");
  if (btn) {
    btn.addEventListener("click", () => {
      state.selectedServiceKey = null;
      state.overrideDraft = null;
      renderServices();
      renderDetailDrawer();
    });
  }
  const tabs = document.getElementById("detailTabs");
  if (tabs) {
    tabs.addEventListener("click", async (e) => {
      const tab = e.target.closest("[data-detail-tab]");
      if (!tab) return;
      state.detailTab = tab.getAttribute("data-detail-tab") || "overview";
      renderDetailDrawer();
    });
  }
  const conflict = document.getElementById("detailConflict");
  if (conflict) {
    conflict.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-port-action]");
      if (!btn) return;
      const svc = findServiceByKey(state.selectedServiceKey);
      if (!svc) return;
      void handlePortRelease(svc, btn.getAttribute("data-port-action"));
    });
  }
  const body = document.getElementById("detailBody");
  if (body) {
    body.addEventListener("click", (e) => {
      const actionBtn = e.target.closest("[data-action]");
      if (actionBtn) {
        handleServiceAction(
          actionBtn.getAttribute("data-action"),
          actionBtn.getAttribute("data-root"),
          actionBtn.getAttribute("data-name")
        );
        return;
      }
      if (e.target.id === "ovEnvAdd") {
        if (!state.overrideDraft) return;
        state.overrideDraft.envRows.push({ key: "", value: "" });
        renderDetailDrawer();
        return;
      }
      const del = e.target.closest("[data-env-del]");
      if (del && state.overrideDraft) {
        const i = Number(del.getAttribute("data-env-del"));
        state.overrideDraft.envRows.splice(i, 1);
        if (!state.overrideDraft.envRows.length) state.overrideDraft.envRows.push({ key: "", value: "" });
        renderDetailDrawer();
        return;
      }
      if (e.target.id === "ovSave") {
        void saveOverrideFromForm();
        return;
      }
      if (e.target.id === "ovReset") {
        void resetOverrideFromForm();
      }
    });
    body.addEventListener("input", (e) => {
      if (!state.overrideDraft) return;
      if (e.target.id === "ovPort") state.overrideDraft.port = e.target.value;
      if (e.target.id === "ovProfile") state.overrideDraft.profile = e.target.value;
      if (e.target.id === "ovProgramArgs") state.overrideDraft.programArgs = e.target.value;
      if (e.target.id === "ovJvmArgs") state.overrideDraft.jvmArgs = e.target.value;
      const ki = e.target.getAttribute && e.target.getAttribute("data-env-key");
      const vi = e.target.getAttribute && e.target.getAttribute("data-env-val");
      if (ki != null) state.overrideDraft.envRows[Number(ki)].key = e.target.value;
      if (vi != null) state.overrideDraft.envRows[Number(vi)].value = e.target.value;
    });
  }
})();

async function saveOverrideFromForm() {
  const svc = findServiceByKey(state.selectedServiceKey);
  if (!svc || !state.overrideDraft) return;
  if (!state.overrideDraft.plaintext) {
    showToast("参数覆盖尚未加载完成，请稍后重试");
    return;
  }
  const env = {};
  for (const row of state.overrideDraft.envRows || []) {
    if (row.value === "***") {
      showToast("环境变量仍为脱敏值，已取消保存，请重新打开参数覆盖");
      return;
    }
    if (row.key && row.key.trim()) env[row.key.trim()] = row.value == null ? "" : String(row.value);
  }
  const isFrontend = svc.kind === "frontend";
  const portRaw = String(state.overrideDraft.port == null ? "" : state.overrideDraft.port).trim();
  const port = portRaw === "" ? NaN : Number(portRaw);
  const override = {
    port: Number.isFinite(port) && port > 0 ? port : undefined,
    profile: isFrontend ? undefined : state.overrideDraft.profile || undefined,
    script: isFrontend ? state.overrideDraft.profile || undefined : undefined,
    programArgs: String(state.overrideDraft.programArgs || "")
      .split(/\s+/)
      .filter(Boolean),
    jvmArgs: parseJvmArgsText(String(state.overrideDraft.jvmArgs || "")),
    env,
  };
  try {
    const res = await api("/api/overrides", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectRoot: svc.projectRoot, serviceName: svc.name, override }),
    });
    showToast(res.message || "已保存覆盖");
    await refreshAll();
  } catch (err) {
    showToast(err.message, 4000);
  }
}

async function resetOverrideFromForm() {
  const svc = findServiceByKey(state.selectedServiceKey);
  if (!svc) return;
  const key = serviceKey(svc);
  if (state.overrideResetArmed !== key) {
    state.overrideResetArmed = key;
    renderDetailDrawer();
    return;
  }
  state.overrideResetArmed = null;
  try {
    const res = await api("/api/overrides", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectRoot: svc.projectRoot, serviceName: svc.name }),
    });
    state.overrideDraft = null;
    showToast(res.message || "已恢复默认");
    await refreshAll();
  } catch (err) {
    showToast(err.message, 4000);
  }
}

async function handlePortRelease(svc, action) {
  const view = state.portOccupantCache;
  if (!isCurrentPortView(view) || view.svc !== svc || !view.occupant?.canKill) return;
  const occ = view.occupant;
  const currentPid = occ && occ.pid;
  const key = serviceKey(svc);
  if (!state.portKillArmed || state.portKillArmed.key !== key || state.portKillArmed.action !== action) {
    if (!currentPid) {
      showToast("无法确定占用 PID");
      return;
    }
    state.portKillArmed = { key, pid: currentPid, action };
    renderPortConflictBanner(svc);
    return;
  }
  const armedPid = state.portKillArmed.pid;
  if (!currentPid || currentPid !== armedPid) {
    state.portKillArmed = null;
    showToast("占用进程已变化，已取消终止。请重新确认。", 4000);
    renderPortConflictBanner(svc);
    return;
  }
  state.portKillArmed = null;
  try {
    const { occupant } = await diagnoseServicePort(svc);
    if (!isCurrentPortView(view)) return;
    if (!occupant?.canKill || occupant.port !== view.port || occupant.pid !== armedPid) {
      state.portOccupantCache = null;
      renderPortConflictBanner(svc);
      await refreshAll();
      return;
    }
    const res = await api("/api/ports/release", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projectRoot: svc.projectRoot,
        serviceName: svc.name,
        pid: armedPid,
        confirm: true,
        startAfter: action === "release-start",
      }),
    });
    showToast(res.message || (res.ok ? "端口已释放" : "释放失败"), 4000);
    await refreshAll();
  } catch (err) {
    showToast(err.message, 4000);
  }
}

async function saveLaunchGroupFromEditor() {
  const draft = state.editingLaunchGroup;
  if (!draft) return;
  const nameEl = document.getElementById("lgNameInput");
  const projEl = document.getElementById("lgProjectInput");
  if (nameEl) draft.name = nameEl.value.trim();
  if (projEl) draft.projectRoot = projEl.value;
  const cycle = findCyclePath(draft.members || []);
  if (cycle) {
    showToast("存在循环依赖: " + cycle, 4000);
    return;
  }
  try {
    const res = await api(draft.id ? "/api/launch-groups/" + encodeURIComponent(draft.id) : "/api/launch-groups", {
      method: draft.id ? "PUT" : "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: draft.name,
        projectRoot: draft.projectRoot,
        readyTimeoutSec: draft.readyTimeoutSec ?? 0,
        members: draft.members || [],
      }),
    });
    state.editingLaunchGroup = null;
    state.selectedLaunchGroupId = res.group && res.group.id;
    showToast("启动组已保存");
    await refreshAll();
  } catch (err) {
    showToast(err.message, 4000);
  }
}

(function initLogResize() {
  const handle = document.getElementById("logResizeHandle");
  const drawer = document.getElementById("logDrawer");
  if (!handle || !drawer) return;
  const clampH = (h) => Math.max(160, Math.min(window.innerHeight * 0.65, h));
  const stored = Number(localStorage.getItem("asm_log_drawer_h") || 0);
  if (stored >= 160) drawer.style.height = clampH(stored) + "px";
  const persist = (h) => {
    try {
      localStorage.setItem("asm_log_drawer_h", String(Math.round(h)));
    } catch {}
  };
  const minBtn = document.getElementById("btnLogMin");
  const restoreBtn = document.getElementById("btnLogRestore");
  const maxBtn = document.getElementById("btnLogMax");
  if (minBtn) minBtn.addEventListener("click", () => {
    drawer.style.height = "36px";
    persist(36);
  });
  if (restoreBtn) restoreBtn.addEventListener("click", () => {
    drawer.style.height = "220px";
    persist(220);
  });
  if (maxBtn) maxBtn.addEventListener("click", () => {
    const h = window.innerHeight * 0.65;
    drawer.style.height = h + "px";
    persist(h);
  });
  let dragging = false;
  let startY = 0;
  let startH = 0;
  handle.addEventListener("mousedown", (e) => {
    dragging = true;
    startY = e.clientY;
    startH = drawer.getBoundingClientRect().height;
    e.preventDefault();
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    drawer.style.height = clampH(startH + (startY - e.clientY)) + "px";
  });
  window.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    persist(drawer.getBoundingClientRect().height);
  });
})();

// ---------------------------------------------------------------------------
// Setting: stop the MCP / Daemon service when the desktop UI is closed
// ---------------------------------------------------------------------------
window.asmRequestClose = async () => {
  const active = (state.queue?.counts?.running || 0) + (state.queue?.counts?.queued || 0);
  if (active && !sessionStorage.getItem("asm.closeExplained")) {
    await loadAppSettings();
    const effect = uiCloseSetting.stopDaemonOnUiClose ? "退出后将停止后台和受管服务" : "关窗后任务将在后台继续";
    if (!window.confirm("当前有 " + active + " 项任务。" + effect + "。确认关闭？")) return;
    sessionStorage.setItem("asm.closeExplained","1");
  }
  await window.__TAURI__.core.invoke("quit_app");
};
const uiCloseSetting = { stopDaemonOnUiClose: false, loaded: false };

function isTauriShell() {
  try {
    if (new URLSearchParams(location.search).get("shell") === "tauri") {
      sessionStorage.setItem("asm_shell", "tauri");
    }
  } catch {
    // ignore
  }
  try {
    if (sessionStorage.getItem("asm_shell") === "tauri") return true;
  } catch {
    // ignore
  }
  return Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
}
isTauriShell();

function renderStopDaemonToggle() {
  const input = document.getElementById("toggleStopDaemonOnUiClose");
  const hint = document.getElementById("stopDaemonToggleHint");
  if (!input) return;
  input.checked = uiCloseSetting.stopDaemonOnUiClose;
  if (hint) {
    hint.textContent = uiCloseSetting.stopDaemonOnUiClose
      ? "开启：关闭界面时同步停止 MCP 后台服务与受管进程"
      : "关闭：退出界面后 MCP 后台服务继续常驻";
  }
}

async function loadAppSettings() {
  try {
    const res = await fetch("/api/settings", { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    uiCloseSetting.stopDaemonOnUiClose = data.stopDaemonOnUiClose === true;
    uiCloseSetting.loaded = true;
  } catch (e) {
    console.warn("[settings] failed to load settings", e);
  }
  renderStopDaemonToggle();
}

async function saveStopDaemonOnUiClose(checked) {
  const input = document.getElementById("toggleStopDaemonOnUiClose");
  if (input) input.disabled = true;
  try {
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stopDaemonOnUiClose: checked }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
    uiCloseSetting.stopDaemonOnUiClose = data.stopDaemonOnUiClose === true;
    showToast(
      uiCloseSetting.stopDaemonOnUiClose
        ? "已开启：关闭界面时将同步停止 MCP 后台服务"
        : "已关闭：关闭界面后 MCP 后台服务继续常驻"
    );
  } catch (e) {
    showToast("保存设置失败: " + (e && e.message ? e.message : e));
  } finally {
    if (input) input.disabled = false;
    renderStopDaemonToggle();
  }
}

(function initStopDaemonToggle() {
  const input = document.getElementById("toggleStopDaemonOnUiClose");
  if (input) {
    input.addEventListener("change", () => void saveStopDaemonOnUiClose(input.checked));
  }
  void loadAppSettings();
  void loadQueueSnapshot();

  // Only the native desktop shell (Tauri / ?shell=tauri) may stop the Daemon on
  // window close via handle_ui_close. Regular browser refresh or closing a tab
  // must never send /api/shutdown — pagehide fires for both and would false-stop.
})();

async function loadQueueSnapshot() {
  try {
    state.queue = await api("/api/queue");
    renderQueueChrome();
    if (typeof window.__renderQueueModal === "function") window.__renderQueueModal();
  } catch (e) {
    console.warn("[queue] failed to load", e);
  }
}

// ===== Task Queue / Load Control Modal =====
(function initQueueModal() {
  const modal = document.getElementById("queueModal");
  const btnOpen = document.getElementById("btnOpenQueue");
  const btnOpenSidebar = document.getElementById("btnOpenQueueSidebar");
  const btnClose = document.getElementById("btnCloseQueue");
  const btnSave = document.getElementById("btnSaveQueueConfig");
  const btnRecommend = document.getElementById("btnApplyRecommendedQueue");
  const btnPause = document.getElementById("btnToggleQueuePause");
  const btnCancelAll = document.getElementById("btnCancelAllQueued");
  const btnClearRecent = document.getElementById("btnClearQueueRecent");
  const concRange = document.getElementById("queueConcurrencyRange");
  const sizeRange = document.getElementById("queueMaxSizeRange");
  const concVal = document.getElementById("queueConcurrencyVal");
  const sizeVal = document.getElementById("queueMaxSizeVal");
  const cpuHint = document.getElementById("queueCpuHint");
  const metaHint = document.getElementById("queueMetaHint");
  const activeList = document.getElementById("queueActiveList");
  const recentList = document.getElementById("queueRecentList");
  if (!modal || !btnOpen) return;

  const KIND = QUEUE_KIND_LABELS;
  const STATUS = {
    queued: "排队中",
    running: "执行中",
    completed: "已完成",
    succeeded: "成功",
    failed: "失败",
    cancelled: "已取消",
    rejected: "已拒绝",
  };
  const SOURCE = { ui: "桌面端", mcp: "MCP / Agent", api: "API" };

  function syncSlidersFromQueue() {
    const q = state.queue;
    if (!q) return;
    if (concRange) concRange.value = String(q.config.concurrency);
    if (sizeRange) sizeRange.value = String(q.config.queueMaxSize);
    if (concVal) concVal.textContent = String(q.config.concurrency);
    if (sizeVal) sizeVal.textContent = String(q.config.queueMaxSize);
    if (cpuHint) {
      cpuHint.textContent =
        "本机 CPU " +
        q.cpuCount +
        " 核，建议并发 " +
        q.recommendedConcurrency +
        "。Maven / Gradle 自身已多核并行，并发过大容易把本机或构建服务器打满。";
    }
    if (metaHint) {
      metaHint.textContent = q.config.paused
        ? "已暂停调度 · 等待中的任务不会开始执行"
        : "并发限制编译 / 启动 / 重启 / 热发布";
    }
    if (btnPause) btnPause.textContent = q.config.paused ? "恢复调度" : "暂停调度";
  }

  function renderTask(task) {
    const kind = KIND[task.kind] || task.kind;
    const pos = task.position ? " · 第 " + task.position + " 位" : "";
    const dur = task.durationMs != null ? " · " + task.durationMs + "ms" : "";
    const msg = task.error || task.message || "";
    return (
      '<div class="queue-item status-' +
      escapeHtml(task.state) + " outcome-" + escapeHtml(task.outcome || "") + '" data-queue-op="' + escapeHtml(task.opId) +
      '">' +
      '<div class="queue-item-main">' +
      '<div class="queue-item-title">' +
      escapeHtml(task.progress ? progressLabel(task.progress) : kind) +
      " · " +
      breadcrumb(task) + " " + opPill(task.opId) + (task.deduplicated === true || reusedOperations.has(task.opId) ? ' <span class="badge">复用已有操作</span>' : "") +
      "</div>" +
      '<div class="queue-item-meta mono">' +
      escapeHtml(SOURCE[task.source] || task.source) +
      pos + escapeHtml(task.waitingReason || "") + (task.retryOf ? " · 重试自 " + opPill(task.retryOf) : "") +
      dur +
      "</div>" +
      buildDetails(task.progress) +
      (msg ? '<div class="queue-item-msg">' + escapeHtml(msg) + "</div>" : "") +
      "</div>" +
      '<div style="display:flex;gap:6px;align-items:center;flex-shrink:0;">' +
      '<span class="queue-status-pill">' +
      escapeHtml(({queued:"等待中",running:"运行中",cancelling:"正在取消",finished:"已结束"})[task.state] || task.status) + (task.outcome ? " · " + escapeHtml(STATUS[task.outcome] || task.outcome) : "") +
      "</span>" +
      (task.cancellable === true
        ? '<button class="btn btn-xs btn-ghost danger-text" data-cancel-task="' +
          escapeHtml(task.id) +
          '">取消</button>'
        : task.state === "finished" ? opPill(task.opId,"看日志") : `<button class="btn btn-xs btn-ghost" disabled title="为避免误杀外部进程，当前任务不支持中途取消">${task.state === "cancelling" ? "清理中…" : "不可取消"}</button>`) +
      "</div></div>"
    );
  }

  function renderModal() {
    const q = state.queue;
    renderQueueChrome();
    syncSlidersFromQueue();
    if (!q) {
      if (activeList) activeList.innerHTML = '<div class="queue-empty">正在加载队列…</div>';
      return;
    }
    const active = [...(q.running || []), ...(q.queued || [])];
    if (activeList) {
      activeList.innerHTML = active.length
        ? active.map(renderTask).join("")
        : '<div class="queue-empty">当前没有运行或排队中的任务</div>';
    }
    if (recentList) {
      const recent = q.recent || [];
      recentList.innerHTML = recent.length
        ? recent.map(renderTask).join("")
        : '<div class="queue-empty">暂无最近完成记录</div>';
    }
  }

  window.__renderQueueModal = renderModal;

  function openModal() {
    modal.classList.remove("hidden");
    void loadQueueSnapshot();
  }
  function closeModal() {
    modal.classList.add("hidden");
  }

  btnOpen.addEventListener("click", openModal);
  if (btnOpenSidebar) btnOpenSidebar.addEventListener("click", openModal);
  if (btnClose) btnClose.addEventListener("click", closeModal);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeModal();
  });

  if (concRange) {
    concRange.addEventListener("input", () => {
      if (concVal) concVal.textContent = concRange.value;
    });
  }
  if (sizeRange) {
    sizeRange.addEventListener("input", () => {
      if (sizeVal) sizeVal.textContent = sizeRange.value;
    });
  }

  if (btnRecommend) {
    btnRecommend.addEventListener("click", () => {
      const rec = state.queue ? state.queue.recommendedConcurrency : 2;
      if (concRange) concRange.value = String(rec);
      if (concVal) concVal.textContent = String(rec);
    });
  }

  if (btnSave) {
    btnSave.addEventListener("click", async () => {
      try {
        const data = await api("/api/settings", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            queueConcurrency: Number(concRange && concRange.value),
            queueMaxSize: Number(sizeRange && sizeRange.value),
          }),
        });
        showToast(
          "已保存：同时执行 " + data.queueConcurrency + " · 队列容量 " + data.queueMaxSize
        );
        await loadQueueSnapshot();
      } catch (e) {
        showToast("保存队列配置失败: " + e.message);
      }
    });
  }

  if (btnPause) {
    btnPause.addEventListener("click", async () => {
      const paused = !(state.queue && state.queue.config && state.queue.config.paused);
      try {
        state.queue = await api("/api/queue/pause", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ paused }),
        });
        renderModal();
        showToast(paused ? "已暂停队列调度" : "已恢复队列调度");
      } catch (e) {
        showToast("切换暂停失败: " + e.message);
      }
    });
  }

  if (btnCancelAll) {
    btnCancelAll.addEventListener("click", async () => {
      try {
        const res = await api("/api/queue/cancel-all", { method: "POST" });
        showToast("已取消 " + (res.cancelled || 0) + " 个排队任务");
        if (res.queue) state.queue = res.queue;
        renderModal();
      } catch (e) {
        showToast("取消失败: " + e.message);
      }
    });
  }

  const retryFailed = document.getElementById("btnRetryFailed");
  retryFailed.onclick = async () => {
    const seen = new Set();
    const eligible = (state.queue?.recent || []).filter(task => {
      const key = task.targetId + ":" + task.kind;
      if (seen.has(key)) return false;
      seen.add(key);
      return task.outcome === "failed" && ["install","full_build","incremental_build"].includes(task.kind) && state.projects.some(p => p.path === task.projectRoot);
    });
    if (!eligible.length) return showToast("没有适用的失败构建");
    retryFailed.disabled = true;
    try {
      const results = await Promise.allSettled(eligible.map(task => api("/api/operations/" + encodeURIComponent(task.opId) + "/retry", {method:"POST"})));
      showToast("重试 " + eligible.length + " 项，失败 " + results.filter(r => r.status === "rejected").length + " 项");
    } finally { retryFailed.disabled = false; }
  };
  if (btnClearRecent) {
    btnClearRecent.addEventListener("click", async () => {
      try {
        state.queue = await api("/api/queue/clear", { method: "POST" });
        renderModal();
      } catch (e) {
        showToast("清空失败: " + e.message);
      }
    });
  }

  if (activeList) {
    activeList.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-cancel-task]");
      if (!btn) return;
      const id = btn.getAttribute("data-cancel-task");
      try {
        const res = await api("/api/queue/" + encodeURIComponent(id) + "/cancel", { method: "POST" });
        if (res.queue) state.queue = res.queue;
        renderModal();
        showToast("已请求取消任务");
      } catch (err) {
        showToast("取消失败: " + err.message);
      }
    });
  }
})();

// ===== Plugin Manager Modal =====
(function initPluginsModal() {
  const modal = document.getElementById("pluginsModal");
  const btnOpen = document.getElementById("btnOpenPlugins");
  const btnClose = document.getElementById("btnClosePlugins");
  const btnReload = document.getElementById("btnReloadPlugins");
  const dirHint = document.getElementById("pluginsDirHint");
  const summaryBar = document.getElementById("pluginsSummaryBar");
  const listEl = document.getElementById("pluginsList");
  if (!modal || !btnOpen) return;

  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const categoryLabels = {
    language: "语言适配",
    devtools: "开发调试",
    logs: "日志解析",
    env: "环境管理",
    mcp: "MCP 工具",
    custom: "自定义",
  };

  function renderPlugins(data) {
    const plugins = Array.isArray(data?.plugins) ? data.plugins : [];
    if (dirHint && data?.pluginsDir) {
      dirHint.textContent = "外部插件目录: " + data.pluginsDir;
    }
    const enabledCount = plugins.filter((p) => p.status === "enabled").length;
    const errorCount = plugins.filter((p) => p.status === "error").length;
    if (summaryBar) {
      summaryBar.innerHTML =
        "<span>共 <b>" +
        plugins.length +
        "</b> 个插件 · 已启用 <b>" +
        enabledCount +
        "</b>" +
        (errorCount > 0 ? " · <span style=\"color:var(--red)\">加载失败 " + errorCount + "</span>" : "") +
        "</span><span class=\"mono\" style=\"font-size:11px\">放入 .mjs/.js 即可热扫描</span>";
    }
    if (!listEl) return;
    if (plugins.length === 0) {
      listEl.innerHTML = '<div class="plugin-desc" style="padding:16px;text-align:center;">暂无已注册插件</div>';
      return;
    }

    listEl.innerHTML = plugins
      .map((pl) => {
        const statusText =
          pl.status === "enabled" ? "已启用" : pl.status === "error" ? "加载失败" : "已禁用";
        const statusClass = "status-" + pl.status;
        const catLabel = categoryLabels[pl.category] || pl.category;
        const c = pl.counts || {};
        const caps = [];
        if (c.languageAdapters) caps.push("语言适配器: " + c.languageAdapters);
        if (c.mcpTools) caps.push("MCP 工具: " + c.mcpTools);
        if (c.hooks) caps.push("钩子: " + c.hooks);
        if (c.debugProviders) caps.push("调试能力: " + c.debugProviders);
        if (c.logParsers) caps.push("日志解析: " + c.logParsers);
        if (c.envInstallers) caps.push("环境安装器: " + c.envInstallers);

        const schema = Array.isArray(pl.configSchema) ? pl.configSchema : [];
        const cfg = pl.config || {};
        const configHtml =
          schema.length > 0
            ? '<div class="plugin-config-form" data-plugin-config-form="' +
              esc(pl.id) +
              '">' +
              schema
                .map((f) => {
                  const val = cfg[f.key] !== undefined ? cfg[f.key] : f.defaultValue ?? "";
                  const inputHtml =
                    f.type === "boolean"
                      ? '<input type="checkbox" data-cfg-key="' +
                        esc(f.key) +
                        '" data-cfg-type="boolean"' +
                        (val ? " checked" : "") +
                        " />"
                      : '<input class="input input-sm mono" type="' +
                        (f.type === "number" ? "number" : "text") +
                        '" data-cfg-key="' +
                        esc(f.key) +
                        '" data-cfg-type="' +
                        esc(f.type) +
                        '" value="' +
                        esc(val) +
                        '" />';
                  return (
                    '<div class="plugin-config-row"><div><div class="plugin-config-label">' +
                    esc(f.label) +
                    "</div>" +
                    (f.description ? '<div class="plugin-config-desc">' + esc(f.description) + "</div>" : "") +
                    "</div><div>" +
                    inputHtml +
                    "</div></div>"
                  );
                })
                .join("") +
              '<div class="plugin-config-row plugin-config-save"><div></div><div><button class="btn btn-xs btn-secondary" data-save-plugin-cfg="' +
              esc(pl.id) +
              '">保存配置</button></div></div></div>'
            : "";

        return (
          '<div class="plugin-card' +
          (pl.status === "error" ? " plugin-error" : "") +
          '">' +
          '<div class="plugin-card-head">' +
          '<div><div class="plugin-title-row">' +
          '<span class="plugin-name">' +
          esc(pl.name) +
          "</span>" +
          '<span class="plugin-badge mono">v' +
          esc(pl.version) +
          "</span>" +
          '<span class="plugin-badge">' +
          (pl.builtin ? "内置" : "外部") +
          "</span>" +
          '<span class="plugin-badge cat">' +
          esc(catLabel) +
          "</span>" +
          '<span class="plugin-badge ' +
          statusClass +
          '">' +
          statusText +
          "</span>" +
          "</div>" +
          '<div class="plugin-desc" style="margin-top:4px;">' +
          esc(pl.description || pl.id) +
          "</div></div>" +
          '<label class="plugin-switch"><input type="checkbox" data-toggle-plugin="' +
          esc(pl.id) +
          '"' +
          (pl.enabled ? " checked" : "") +
          (pl.status === "error" && !pl.builtin && pl.id.startsWith("external:") ? " disabled" : "") +
          " /><span>" +
          (pl.enabled ? "启用" : "禁用") +
          "</span></label>" +
          "</div>" +
          (caps.length > 0
            ? '<div class="plugin-caps">' +
              caps.map((x) => '<span class="plugin-cap-pill">' + esc(x) + "</span>").join("") +
              "</div>"
            : "") +
          (pl.error ? '<div class="plugin-err-box mono">错误: ' + esc(pl.error) + "</div>" : "") +
          configHtml +
          "</div>"
        );
      })
      .join("");

    listEl.querySelectorAll("[data-toggle-plugin]").forEach((el) => {
      el.addEventListener("change", async () => {
        const id = el.getAttribute("data-toggle-plugin");
        const enabled = el.checked;
        el.disabled = true;
        try {
          const res = await fetch("/api/plugins/" + encodeURIComponent(id) + "/toggle", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ enabled }),
          });
          const out = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(out.error || "HTTP " + res.status);
          showToast((enabled ? "已启用插件: " : "已禁用插件: ") + id);
          await loadPlugins();
        } catch (err) {
          showToast("切换插件状态失败: " + (err?.message || err));
          el.checked = !enabled;
          el.disabled = false;
        }
      });
    });

    listEl.querySelectorAll("[data-save-plugin-cfg]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-save-plugin-cfg");
        const form = listEl.querySelector('[data-plugin-config-form="' + CSS.escape(id) + '"]');
        if (!form) return;
        const config = {};
        form.querySelectorAll("[data-cfg-key]").forEach((inp) => {
          const key = inp.getAttribute("data-cfg-key");
          const type = inp.getAttribute("data-cfg-type");
          if (type === "boolean") config[key] = inp.checked;
          else if (type === "number") config[key] = Number(inp.value);
          else config[key] = inp.value;
        });
        btn.disabled = true;
        try {
          const res = await fetch("/api/plugins/" + encodeURIComponent(id) + "/config", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ config }),
          });
          const out = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(out.error || "HTTP " + res.status);
          showToast("已保存插件配置并重新加载: " + id);
          await loadPlugins();
        } catch (err) {
          showToast("保存插件配置失败: " + (err?.message || err));
          btn.disabled = false;
        }
      });
    });
  }

  async function loadPlugins() {
    try {
      const res = await fetch("/api/plugins");
      const data = await res.json();
      renderPlugins(data);
    } catch (err) {
      if (summaryBar) summaryBar.textContent = "加载插件列表失败: " + (err?.message || err);
    }
  }

  window.__loadPlugins = loadPlugins;
  btnOpen.addEventListener("click", () => {
    openSettings("plugins");
    void loadPlugins();
  });
  if (btnClose) btnClose.addEventListener("click", closeSettings);
  if (btnReload) {
    btnReload.addEventListener("click", async () => {
      btnReload.disabled = true;
      try {
        const res = await fetch("/api/plugins/reload", { method: "POST" });
        const data = await res.json();
        renderPlugins(data);
        showToast("已重新扫描外部插件目录");
      } catch (err) {
        showToast("重新扫描失败: " + (err?.message || err));
      } finally {
        btnReload.disabled = false;
      }
    });
  }
})();

// ===== Config-Based Theme / Skin Manager =====
(function initThemeManager() {
  const STORAGE_KEY = "asm_active_theme_v1";
  const modal = document.getElementById("themeModal");
  const btnOpen = document.getElementById("btnOpenTheme");
  const btnClose = document.getElementById("btnCloseTheme");
  const pathHint = document.getElementById("themePathHint");
  const presetsGrid = document.getElementById("themePresetsGrid");

  const inpAccent = document.getElementById("themeColorAccent");
  const inpBg = document.getElementById("themeColorBg");
  const inpPanel = document.getElementById("themeColorPanel");
  const inpText = document.getElementById("themeColorText");
  const valAccent = document.getElementById("themeColorAccentVal");
  const valBg = document.getElementById("themeColorBgVal");
  const valPanel = document.getElementById("themeColorPanelVal");
  const valText = document.getElementById("themeColorTextVal");
  const inpRadius = document.getElementById("themeRadiusRange");
  const valRadius = document.getElementById("themeRadiusVal");
  const inpFontSize = document.getElementById("themeFontSizeRange");
  const valFontSize = document.getElementById("themeFontSizeVal");
  const densityGroup = document.getElementById("themeDensityGroup");

  const btnSave = document.getElementById("btnSaveTheme");
  const btnExport = document.getElementById("btnExportTheme");
  const btnToggleImport = document.getElementById("btnToggleImportTheme");
  const btnReset = document.getElementById("btnResetTheme");
  const importBox = document.getElementById("themeImportBox");
  const importTextarea = document.getElementById("themeImportTextarea");
  const btnChooseFile = document.getElementById("btnChooseThemeFile");
  const fileInput = document.getElementById("themeFileInput");
  const btnCancelImport = document.getElementById("btnCancelImportTheme");
  const btnConfirmImport = document.getElementById("btnConfirmImportTheme");

  let presets = [];
  let activeTheme = null;
  let draftTheme = null;

  const densityMap = {
    compact: { pad: "10px", gap: "8px" },
    comfortable: { pad: "14px", gap: "12px" },
    spacious: { pad: "18px", gap: "16px" },
  };

  function toHex6(color, fallback) {
    if (typeof color !== "string") return fallback;
    const m6 = color.trim().match(/^#([0-9a-fA-F]{6})/);
    if (m6) return "#" + m6[1];
    const m3 = color.trim().match(/^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/);
    if (m3) return "#" + m3[1] + m3[1] + m3[2] + m3[2] + m3[3] + m3[3];
    return fallback;
  }

  function applyThemeToDocument(theme) {
    if (!theme || !theme.colors) return;
    const r = document.documentElement;
    const scheme = theme.colorScheme === "light" ? "light" : "dark";
    r.dataset.colorScheme = scheme;
    r.style.colorScheme = scheme;

    const c = theme.colors;
    r.style.setProperty("--bg", c.bg);
    r.style.setProperty("--bg-elevated", c.bgElevated);
    r.style.setProperty("--panel", c.panel);
    r.style.setProperty("--border", c.border);
    r.style.setProperty("--text", c.text);
    r.style.setProperty("--text-muted", c.textMuted);
    r.style.setProperty("--accent", c.accent);
    r.style.setProperty("--accent-hover", c.accentHover);
    r.style.setProperty("--success", c.success);
    r.style.setProperty("--warning", c.warning);
    r.style.setProperty("--danger", c.danger);

    if (theme.typography) {
      if (theme.typography.fontSans) r.style.setProperty("--font-sans", theme.typography.fontSans);
      if (theme.typography.fontMono) r.style.setProperty("--font-mono", theme.typography.fontMono);
      if (theme.typography.fontSizeBase) {
        r.style.setProperty("--font-size-base", theme.typography.fontSizeBase + "px");
      }
    }
    if (theme.shape) {
      r.style.setProperty("--radius-sm", (theme.shape.radiusSm ?? 6) + "px");
      r.style.setProperty("--radius-md", (theme.shape.radiusMd ?? 10) + "px");
      r.style.setProperty("--radius-lg", (theme.shape.radiusLg ?? 14) + "px");
    }
    const dm = densityMap[theme.density] || densityMap.comfortable;
    r.style.setProperty("--density-pad", dm.pad);
    r.style.setProperty("--density-gap", dm.gap);

    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(theme));
    } catch {
      // ignore quota errors
    }
  }

  function syncControlsFromDraft() {
    if (!draftTheme) return;
    const c = draftTheme.colors;
    if (inpAccent) {
      inpAccent.value = toHex6(c.accent, "#5b8cff");
      if (valAccent) valAccent.textContent = c.accent;
    }
    if (inpBg) {
      inpBg.value = toHex6(c.bg, "#0c0e14");
      if (valBg) valBg.textContent = c.bg;
    }
    if (inpPanel) {
      inpPanel.value = toHex6(c.panel, "#171b27");
      if (valPanel) valPanel.textContent = c.panel;
    }
    if (inpText) {
      inpText.value = toHex6(c.text, "#e6eaf2");
      if (valText) valText.textContent = c.text;
    }
    const rMd = draftTheme.shape?.radiusMd ?? 10;
    if (inpRadius) inpRadius.value = String(rMd);
    if (valRadius) valRadius.textContent = String(rMd);

    const fs = draftTheme.typography?.fontSizeBase ?? 13;
    if (inpFontSize) inpFontSize.value = String(fs);
    if (valFontSize) valFontSize.textContent = String(fs);

    if (densityGroup) {
      densityGroup.querySelectorAll("[data-density]").forEach((btn) => {
        btn.classList.toggle("active", btn.getAttribute("data-density") === draftTheme.density);
      });
    }
    if (presetsGrid) {
      presetsGrid.querySelectorAll("[data-preset-id]").forEach((card) => {
        card.classList.toggle("active", card.getAttribute("data-preset-id") === draftTheme.presetId);
      });
    }
  }

  function renderPresets() {
    if (!presetsGrid) return;
    const esc = (s) =>
      String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");

    presetsGrid.innerHTML = presets
      .map((p) => {
        const isActive = draftTheme && draftTheme.presetId === p.id;
        return (
          '<button type="button" class="theme-preset-card' +
          (isActive ? " active" : "") +
          '" data-preset-id="' +
          esc(p.id) +
          '">' +
          '<div class="theme-swatches">' +
          '<span class="theme-swatch-dot" style="background:' + esc(p.colors.bg) + '"></span>' +
          '<span class="theme-swatch-dot" style="background:' + esc(p.colors.panel) + '"></span>' +
          '<span class="theme-swatch-dot" style="background:' + esc(p.colors.accent) + '"></span>' +
          '<span class="theme-swatch-dot" style="background:' + esc(p.colors.text) + '"></span>' +
          "</div>" +
          '<div class="theme-preset-name">' + esc(p.name) + "</div>" +
          '<div class="theme-preset-desc">' + esc(p.description) + "</div>" +
          "</button>"
        );
      })
      .join("");

    presetsGrid.querySelectorAll("[data-preset-id]").forEach((card) => {
      card.addEventListener("click", async () => {
        const presetId = card.getAttribute("data-preset-id");
        const found = presets.find((p) => p.id === presetId);
        if (!found) return;
        draftTheme = JSON.parse(JSON.stringify(found));
        applyThemeToDocument(draftTheme);
        syncControlsFromDraft();
        try {
          const res = await fetch("/api/theme", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ presetId }),
          });
          const data = await res.json();
          if (res.ok && data.activeTheme) {
            activeTheme = data.activeTheme;
            draftTheme = JSON.parse(JSON.stringify(activeTheme));
            applyThemeToDocument(activeTheme);
            syncControlsFromDraft();
            showToast("已切换皮肤：" + activeTheme.name);
          }
        } catch (err) {
          showToast("切换皮肤失败: " + (err?.message || err));
        }
      });
    });
  }

  async function loadThemeFromDaemon() {
    try {
      const res = await fetch("/api/theme");
      if (!res.ok) return;
      const data = await res.json();
      if (data.themePath && pathHint) pathHint.textContent = data.themePath;
      if (Array.isArray(data.presets)) presets = data.presets;
      if (data.activeTheme) {
        activeTheme = data.activeTheme;
        draftTheme = JSON.parse(JSON.stringify(activeTheme));
        applyThemeToDocument(activeTheme);
        renderPresets();
        syncControlsFromDraft();
      }
    } catch {
      // ignore if daemon unavailable during startup
    }
  }

  function bindColorInput(el, valEl, key) {
    if (!el) return;
    el.addEventListener("input", () => {
      if (!draftTheme) return;
      draftTheme.colors[key] = el.value;
      if (key === "accent") draftTheme.colors.accentHover = el.value;
      if (valEl) valEl.textContent = el.value;
      applyThemeToDocument(draftTheme);
    });
  }

  bindColorInput(inpAccent, valAccent, "accent");
  bindColorInput(inpBg, valBg, "bg");
  bindColorInput(inpPanel, valPanel, "panel");
  bindColorInput(inpText, valText, "text");

  if (inpRadius) {
    inpRadius.addEventListener("input", () => {
      if (!draftTheme) return;
      const v = Number(inpRadius.value);
      draftTheme.shape = {
        radiusSm: Math.max(0, Math.round(v * 0.6)),
        radiusMd: v,
        radiusLg: Math.min(20, Math.round(v * 1.4)),
      };
      if (valRadius) valRadius.textContent = String(v);
      applyThemeToDocument(draftTheme);
    });
  }

  if (inpFontSize) {
    inpFontSize.addEventListener("input", () => {
      if (!draftTheme) return;
      const v = Number(inpFontSize.value);
      draftTheme.typography.fontSizeBase = v;
      if (valFontSize) valFontSize.textContent = String(v);
      applyThemeToDocument(draftTheme);
    });
  }

  if (densityGroup) {
    densityGroup.querySelectorAll("[data-density]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!draftTheme) return;
        draftTheme.density = btn.getAttribute("data-density");
        applyThemeToDocument(draftTheme);
        syncControlsFromDraft();
      });
    });
  }

  if (btnSave) {
    btnSave.addEventListener("click", async () => {
      if (!draftTheme) return;
      btnSave.disabled = true;
      try {
        const res = await fetch("/api/theme", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(draftTheme),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
        activeTheme = data.activeTheme;
        draftTheme = JSON.parse(JSON.stringify(activeTheme));
        applyThemeToDocument(activeTheme);
        syncControlsFromDraft();
        showToast("已保存皮肤配置至 theme.json");
      } catch (err) {
        showToast("保存皮肤失败: " + (err?.message || err));
      } finally {
        btnSave.disabled = false;
      }
    });
  }

  if (btnExport) {
    btnExport.addEventListener("click", () => {
      const themeToExport = draftTheme || activeTheme;
      if (!themeToExport) return;
      const payload = {
        schemaVersion: 1,
        exportedAt: new Date().toISOString(),
        theme: themeToExport,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2) + "\n"], {
        type: "application/json;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "app-services-theme.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("已导出皮肤配置文件 app-services-theme.json");
    });
  }

  if (btnToggleImport && importBox) {
    btnToggleImport.addEventListener("click", () => {
      importBox.classList.toggle("hidden");
    });
  }
  if (btnCancelImport && importBox) {
    btnCancelImport.addEventListener("click", () => {
      importBox.classList.add("hidden");
    });
  }
  if (btnChooseFile && fileInput) {
    btnChooseFile.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      const text = await file.text();
      if (importTextarea) importTextarea.value = text;
      fileInput.value = "";
    });
  }
  if (btnConfirmImport && importTextarea) {
    btnConfirmImport.addEventListener("click", async () => {
      const raw = importTextarea.value.trim();
      if (!raw) {
        showToast("请先粘贴皮肤 JSON 或选择文件");
        return;
      }
      btnConfirmImport.disabled = true;
      try {
        const res = await fetch("/api/theme/import", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ raw }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
        activeTheme = data.activeTheme;
        draftTheme = JSON.parse(JSON.stringify(activeTheme));
        applyThemeToDocument(activeTheme);
        renderPresets();
        syncControlsFromDraft();
        if (importBox) importBox.classList.add("hidden");
        importTextarea.value = "";
        showToast("已成功导入并应用皮肤：" + activeTheme.name);
      } catch (err) {
        showToast(err?.message || "导入皮肤失败");
      } finally {
        btnConfirmImport.disabled = false;
      }
    });
  }

  if (btnReset) {
    btnReset.addEventListener("click", async () => {
      btnReset.disabled = true;
      try {
        const res = await fetch("/api/theme/reset", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ presetId: "dark-default" }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
        activeTheme = data.activeTheme;
        draftTheme = JSON.parse(JSON.stringify(activeTheme));
        applyThemeToDocument(activeTheme);
        renderPresets();
        syncControlsFromDraft();
        showToast("已恢复默认深邃暗黑皮肤");
      } catch (err) {
        showToast("重置皮肤失败: " + (err?.message || err));
      } finally {
        btnReset.disabled = false;
      }
    });
  }

  function closeModal() {
    if (!modal) return;
    modal.classList.add("hidden");
    // Revert unsaved preview back to activeTheme
    if (activeTheme) {
      draftTheme = JSON.parse(JSON.stringify(activeTheme));
      applyThemeToDocument(activeTheme);
    }
  }

  if (btnOpen && modal) {
    btnOpen.addEventListener("click", () => {
      openSettings("theme");
      void loadThemeFromDaemon();
    });
  }
  if (btnClose) btnClose.addEventListener("click", closeSettings);

  // Initial load on page startup
  void loadThemeFromDaemon();
})();

function handleNativeMenu(action) {
  switch (String(action || "")) {
    case "sidebar": document.body.classList.toggle("sidebar-folded"); break;
    case "mcp": openMcpModal(); break;
    case "theme": openSettings("theme"); break;
    case "rescan":
      if (state.selectedProject) document.querySelector('[data-rescan="' + CSS.escape(state.selectedProject) + '"]')?.click();
      else showToast("请先选择项目");
      break;
    case "install":
    case "build":
    case "incremental": {
      const service = action === "incremental" && findServiceByKey(state.selectedServiceKey);
      if (action === "incremental" && !service) return showToast("请先选择服务");
      void queueTitleBuild(action, service?.projectRoot || state.selectedProject, service).catch(err => showToast(err.message));
      break;
    }
    case "drawer": document.getElementById("logDrawer").classList.toggle("hidden"); break;
    case "quit": if (desktopWindow) void window.asmRequestClose(); else showToast("请关闭当前浏览器标签页"); break;
    case "log-dir": if (desktopWindow) void window.__TAURI__.core.invoke("open_log_dir"); else showToast("请在桌面端打开日志目录"); break;
    case "import":
      if (typeof window.openImportModal === "function") window.openImportModal();
      break;
    case "refresh":
      void refreshAll();
      break;
    case "settings":
    case "view-settings":
      openSettings(state.settingsTab || "theme");
      break;
    case "view-services":
      setActivityView("services");
      break;
    case "view-groups":
      setActivityView("groups");
      break;
    case "view-logs":
      setActivityView("logs");
      break;
    case "start-selected":
    case "stop-selected":
    case "restart-selected": {
      const serviceAction = action.split("-")[0];
      if (state.checkedServices.size) {
        void handleCheckedServices(serviceAction);
        break;
      }
      const svc = findServiceByKey(state.selectedServiceKey);
      if (svc) void handleServiceAction(serviceAction, svc.projectRoot, svc.name);
      else showToast("请先选择一个服务");
      break;
    }
    case "start-all":
      void handleProjectBatchAction("start-all", state.selectedProject);
      break;
    case "stop-all":
      void handleProjectBatchAction("stop-all", state.selectedProject);
      break;
    case "group-start":
      document.getElementById("btnStartGroup")?.click();
      break;
    case "group-stop":
      document.getElementById("btnStopGroup")?.click();
      break;
    case "group-new":
      document.getElementById("btnNewLaunchGroup")?.click();
      break;
    case "check-update":
      openSettings("version");
      document.getElementById("btnCheckUpdate")?.click();
      break;
    case "about":
      openSettings("version");
      break;
    default:
      break;
  }
}

const titleMenus = {
  文件: [["导入项目","import"], ["重新扫描","rescan"], ["刷新","refresh"], ["设置","settings"], ["退出","quit"]],
  服务: [["启动选中","start-selected"], ["停止选中","stop-selected"], ["重启选中","restart-selected"], ["全部启动","start-all"], ["全部停止","stop-all"], ["安装项目依赖","install"], ["全量编译项目","build"], ["增量编译选中服务","incremental"]],
  启动组: [["按序启动","group-start"], ["全部停止","group-stop"], ["新建启动组","group-new"]],
  视图: [["切换侧边栏　Ctrl+B","sidebar"], ["打开/收起日志抽屉","drawer"], ["MCP 接入中心","mcp"], ["活动与系统日志","view-logs"], ["切换主题","theme"]],
  帮助: [["检查更新","check-update"], ["打开日志目录","log-dir"], ["关于","about"]]
};
async function queueTitleBuild(action, projectRoot, service) {
  if (!projectRoot) return showToast("请先选择项目或服务");
  const buildKey = JSON.stringify([action, projectRoot, service?.name]);
  if (state.busyKeys.has(buildKey)) return showToast("操作正在处理中");
  state.busyKeys.add(buildKey);
  renderServices();
  renderDetailDrawer();
  const pending = api("/api/" + (service ? "services" : "projects") + "/" + (action === "install" ? "install" : "build"), {
    method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({projectRoot, serviceName:service?.name, clean:false, mode:action === "incremental" ? "incremental" : "full"})
  });
  openLogDrawer(projectRoot, service?.name || "@project");
  const tabKey = state.activeLogServiceKey;
  const updateTab = label => {
    const current = state.logServiceTabs.find(t=>t.key === tabKey);
    if (current) current.buildLabel = label;
    renderLogServiceTabs();
  };
  const started = Date.now();
  const prefix = action === "install" ? "[安装]" : action === "incremental" ? "[增量编译]" : "[全量编译]";
  updateTab(prefix);
  try {
    const result = await pending;
    const status = result.state === "finished" ? (result.message || "完成") : result.state === "queued" ? "已排队" : "执行中";
    updateTab(prefix + status + " (" + ((Date.now()-started)/1000).toFixed(1) + "s)");
  }
  catch (error) { updateTab(prefix+"失败"); if (error.opId) await loadOperation(error.opId); throw error; }
  finally { state.busyKeys.delete(buildKey); renderServices(); renderDetailDrawer(); await refreshAll(); }
}
document.getElementById("projectBuildMenu").onchange = event => {
  const action = event.target.value;
  event.target.selectedIndex = 0;
  if (action) void queueTitleBuild(action, state.selectedProject).catch(err => showToast(err.message));
};
const desktopWindow = window.__TAURI__?.window?.getCurrentWindow();
const macTitle = desktopWindow && /Mac/.test(navigator.platform);
const menuNav = document.getElementById("titleMenus");
function closeTitleMenu() {
  menuNav.querySelector(".title-menu-panel")?.remove();
  menuNav.querySelector('[aria-expanded="true"]')?.setAttribute("aria-expanded","false");
}
function showTitleMenu(button, group) {
  closeTitleMenu();
  button.setAttribute("aria-expanded","true");
  const panel = document.createElement("div");
  panel.className = "title-menu-panel";
  panel.style.left = button.offsetLeft + "px";
  for (const name of group ? [group] : Object.keys(titleMenus)) {
    if (!group) {
      const heading = document.createElement("strong");
      heading.textContent = name;
      panel.append(heading);
    }
    for (const [label, action] of titleMenus[name]) {
      const item = document.createElement("button");
      const [caption, shortcut] = label.split("　");
      item.textContent = caption;
      if (shortcut) {
        const key = document.createElement("kbd");
        key.textContent = shortcut;
        item.append(key);
      }
      if (["install","build","rescan"].includes(action)) item.disabled = !state.selectedProject;
      if (action.endsWith("-selected")) item.disabled = !state.selectedServiceKey && !state.checkedServices.size;
      if (action === "incremental") item.disabled = !state.selectedServiceKey;
      if (["group-start","group-stop"].includes(action)) item.disabled = !state.selectedLaunchGroupId;
      if (["quit","log-dir"].includes(action)) item.disabled = !desktopWindow;
      item.onclick = () => { closeTitleMenu(); handleNativeMenu(action); };
      panel.append(item);
    }
  }
  menuNav.append(panel);
}
if (macTitle) {
  document.querySelector(".titlebar").classList.add("mac-title");
  document.getElementById("titleHome").hidden = true;
  document.querySelector(".title-drag").textContent = "App Services Manager";
} else {
  for (const group of [...Object.keys(titleMenus), ""]) {
    const button = document.createElement("button");
    button.textContent = group || "☰";
    button.setAttribute("aria-expanded","false");
    if (!group) button.className = "compact-menu";
    button.onclick = () => button.getAttribute("aria-expanded") === "true" ? closeTitleMenu() : showTitleMenu(button, group);
    button.onmouseenter = () => { if (menuNav.querySelector(".title-menu-panel")) showTitleMenu(button, group); };
    menuNav.append(button);
  }
}
document.addEventListener("pointerdown", e => { if (!menuNav.contains(e.target)) closeTitleMenu(); });
document.addEventListener("keydown", e => {
  if (e.key === "Escape") closeTitleMenu();
  if (e.ctrlKey && e.key.toLowerCase() === "b") { e.preventDefault(); handleNativeMenu("sidebar"); }
});
document.getElementById("toggleSidebar").onclick = () => handleNativeMenu("sidebar");
document.getElementById("titleHome").onclick = () => {
  closeMcpModal();
  setActivityView("services");
  document.querySelector('[data-select-project=""]')?.click();
};
if (desktopWindow && !macTitle) {
  const controls = document.getElementById("windowControls");
  controls.classList.remove("hidden");
  for (const [label, path, method] of [["最小化","M0 5h10","minimize"],["最大化","M1 1h8v8H1z","toggleMaximize"],["关闭","M1 1l8 8M9 1L1 9","close"]]) {
    const button = document.createElement("button");
    button.title = label;
    button.setAttribute("aria-label", label);
    button.innerHTML = `<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="${path}" fill="none" stroke="currentColor" stroke-width="1.15"/></svg>`;
    button.onclick = () => desktopWindow[method]();
    controls.append(button);
    if (method === "toggleMaximize") {
      const sync = async () => {
        const maximized = await desktopWindow.isMaximized();
        button.title = maximized ? "还原" : "最大化";
        button.setAttribute("aria-label",button.title);
        button.firstElementChild.firstElementChild.setAttribute("d", maximized ? "M3 1h6v6M1 3h6v6H1z" : path);
      };
      window.addEventListener("resize", sync);
      void sync();
    }
  }
}

function hideCtxMenu() {
  const el = document.getElementById("ctxMenu");
  if (!el) return;
  el.classList.add("hidden");
  el.hidden = true;
  el.innerHTML = "";
  el.onclick = null;
}

function showCtxMenu(x, y, items) {
  const el = document.getElementById("ctxMenu");
  if (!el || !items.length) return;
  el.innerHTML = items
    .map(
      (it) =>
        `<button type="button" class="ctx-item${it.danger ? " danger" : ""}" data-ctx-id="${escapeHtml(it.id)}">${escapeHtml(it.label)}</button>`
    )
    .join("");
  el.classList.remove("hidden");
  el.hidden = false;
  el.style.left = "0px";
  el.style.top = "0px";
  const rect = el.getBoundingClientRect();
  const left = Math.min(x, Math.max(8, window.innerWidth - rect.width - 8));
  const top = Math.min(y, Math.max(8, window.innerHeight - rect.height - 8));
  el.style.left = left + "px";
  el.style.top = top + "px";
  el.onclick = async (ev) => {
    ev.stopPropagation();
    const btn = ev.target.closest("[data-ctx-id]");
    if (!btn) return;
    const item = items.find((it) => it.id === btn.getAttribute("data-ctx-id"));
    if (!item) return;
    if (item.danger && !await confirmBeside(btn, item.impact || item.label + "（" + item.id.split(":").slice(1).join(":") + "）？")) return;
    hideCtxMenu();
    void Promise.resolve().then(() => item.run()).catch(err => showToast(err.message));
  };
}

async function changeProject(action, p) {
  const key = action + ":" + p;
  if (state.busyKeys.has(key)) return showToast("操作正在处理中");
  state.busyKeys.add(key);
  renderSidebar();
  renderServices();
  try {
    const remove = action === "remove";
    await api(remove ? "/api/projects" : "/api/projects/rescan", {
      method: remove ? "DELETE" : "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: p }),
    });
    if (remove) {
      lastAppliedRefresh = ++refreshSequence;
      if (state.selectedProject === p) state.selectedProject = null;
      if (state.launchGroups.find(group => group.id === state.selectedLaunchGroupId)?.projectRoot === p || state.editingLaunchGroup?.projectRoot === p) {
        state.selectedLaunchGroupId = null;
        state.editingLaunchGroup = null;
      }
      if (state.selectedServiceKey?.startsWith(p + "::")) state.selectedServiceKey = null;
      for (const tab of [...state.logServiceTabs]) if (tab.projectRoot === p) closeOneLogServiceTab(tab.key);
    }
    showToast(remove ? "已移除项目" : "重新扫描完成");
    await refreshAll();
  } catch (error) {
    showToast(error.message, 4000);
  } finally {
    state.busyKeys.delete(key);
    renderSidebar();
    renderServices();
  }
}

document.addEventListener("contextmenu", (e) => {
  const svcRow = e.target.closest(".service-row[data-key]");
  if (svcRow) {
    e.preventDefault();
    const svc = findServiceByKey(svcRow.getAttribute("data-key"));
    if (!svc) return;
    showCtxMenu(e.clientX, e.clientY, [
      { id: "svc-start:" + serviceKey(svc), label: "启动", run: () => handleServiceAction("start", svc.projectRoot, svc.name) },
      {
        id: "svc-stop:" + serviceKey(svc),
        label: "停止",
        danger: true,
        confirm: "确认停止?",
        run: () => handleServiceAction("stop", svc.projectRoot, svc.name),
      },
      { id: "svc-restart:" + serviceKey(svc), label: "重启", run: () => handleServiceAction("restart", svc.projectRoot, svc.name) },
      ...[["install","安装依赖"],...(["maven","gradle"].includes(svc.buildTool) ? [["incremental","增量编译"]] : [])].map(([action,label]) => ({id:action,label,run:()=>queueTitleBuild(action,svc.projectRoot,svc)})),
      { id: "svc-logs:" + serviceKey(svc), label: "日志", run: () => handleServiceAction("logs", svc.projectRoot, svc.name) },
    ]);
    return;
  }
  const proj = e.target.closest(".project-item[data-select-project]");
  if (proj) {
    const p = proj.getAttribute("data-select-project");
    if (!p) return;
    e.preventDefault();
    showCtxMenu(e.clientX, e.clientY, [
      {
        id: "proj-rescan:" + p,
        label: "重新扫描",
        run: async () => {
          await changeProject("rescan", p);
        },
      },
      ...[["install","安装项目依赖"],["build","全量编译项目"],["incremental","增量编译"]].map(([action,label]) => ({
        id: action + ":" + p, label, run: () => queueTitleBuild(action, p)
      })),
      { id: "proj-directory:" + p, label: "打开目录", run: () => openImportModal(p) },
      { id: "proj-start:" + p, label: "全部启动", run: () => handleProjectBatchAction("start-all", p) },
      {
        id: "proj-stop:" + p,
        impact: "停止项目 " + p + " 中 " + state.services.filter(s=>s.projectRoot === p && ["running","starting"].includes(s.status)).length + " 个受管服务？",
        label: "全部停止",
        danger: true,
        confirm: "确认全部停止?",
        run: () => handleProjectBatchAction("stop-all", p, { skipConfirm: true }),
      },
      {
        id: "proj-remove:" + p,
        label: "移除项目",
        danger: true,
        confirm: "确认移除?",
        run: () => changeProject("remove", p),
      },
    ]);
    return;
  }
  const lg = e.target.closest(".lg-item[data-select-group]");
  if (lg) {
    const gid = lg.getAttribute("data-select-group");
    if (!gid) return;
    e.preventDefault();
    showCtxMenu(e.clientX, e.clientY, [
      {
        id: "lg-start:" + gid,
        label: "按序启动",
        run: () => {
          state.selectedLaunchGroupId = gid;
          document.getElementById("btnStartGroup")?.click();
        },
      },
      {
        id: "lg-stop:" + gid,
        label: "全部停止",
        confirm: "确认全部停止?",
        run: () => {
          state.selectedLaunchGroupId = gid;
          document.getElementById("btnStopGroup")?.click();
        },
      },
      {
        id: "lg-edit:" + gid,
        label: "编辑",
        run: () => {
          setActivityView("groups");
          state.selectedLaunchGroupId = gid;
          state.selectedProject = null;
          renderServices();
          document.querySelector('[data-edit-group="' + CSS.escape(gid) + '"]')?.click();
        },
      },
      {
        id: "lg-delete:" + gid,
        label: "删除启动组",
        danger: true,
        confirm: "确认删除?",
        run: async () => {
          await api("/api/launch-groups/" + encodeURIComponent(gid), { method: "DELETE" });
          if (state.selectedLaunchGroupId === gid) state.selectedLaunchGroupId = null;
          showToast("已删除启动组");
          await refreshAll();
        },
      },
    ]);
  }
});

document.addEventListener("click", () => hideCtxMenu());
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") hideCtxMenu();
});

document.addEventListener("keydown", (e) => {
  const meta = e.ctrlKey || e.metaKey;
  if (!meta) return;
  if (e.key === "1") {
    e.preventDefault();
    setActivityView("services");
  } else if (e.key === "2") {
    e.preventDefault();
    setActivityView("groups");
  } else if (e.key === "3") {
    e.preventDefault();
    setActivityView("logs");
  } else if (e.key === ",") {
    e.preventDefault();
    openSettings(state.settingsTab || "theme");
  } else if (e.key === "o" || e.key === "O") {
    e.preventDefault();
    if (typeof window.openImportModal === "function") window.openImportModal();
  } else if (e.key === "r" || e.key === "R") {
    e.preventDefault();
    void refreshAll();
  }
});

window.handleNativeMenu = handleNativeMenu;
window.setActivityView = setActivityView;

function resetOperationView() {
  operationRequest++;
  document.querySelector("#logDrawer > .failure-card")?.remove();
  operationView = null;
  document.getElementById("logDrawer").classList.remove("operation-active");
}
async function loadOperation(id, more = false) {
  if (!more && operationView) operationView.follow = false;
  const request = more ? operationView : {id,cursor:0};
  if (!request || request.loading) return;
  const sequence = ++operationRequest;
  request.loading = true;
  try {
    const page = await api("/api/operations/" + encodeURIComponent(id) + "/logs?cursor=" + request.cursor + "&limit=80");
    if (sequence !== operationRequest) return;
    if (!more) {
      let svc = state.services.find(s => s.targetId === page.targetId);
      if (!svc) {
        state.selectedProject = null;
        await refreshAll();
        if (sequence !== operationRequest) return;
        svc = state.services.find(s => s.targetId === page.targetId);
      }
      if (!svc && page.serviceName === "@project" && page.projectId)
        svc = { projectRoot:page.projectId, name:"@project" };
      if (!svc) throw new Error("找不到操作对应的服务");
      setActivityView("services");
      state.selectedLaunchGroupId = null;
      state.selectedProject = svc.projectRoot;
      state.collapsedProjects.delete(svc.projectRoot);
      state.listFilter = "all";
      state.statusFilter = null;
      document.getElementById("serviceSearch").value = "";
      renderSidebar();
      state.selectedServiceKey = svc.name === "@project" ? null : serviceKey(svc);
      state.detailTab = "overview";
      openLogDrawer(svc.projectRoot,svc.name);
      operationView = request;
      document.getElementById("queueModal").classList.add("hidden");
      document.getElementById("logDrawer").classList.add("operation-active");
      document.getElementById("scopeChip").textContent = "仅看 #" + id.slice(0,9) + " ×";
      document.getElementById("operationLines").textContent = "";
    }
    Object.assign(request,{follow:page.state !== "finished",hasMore:page.hasMore,cursor:page.nextCursor,targetId:page.targetId,failureSummary:page.failureSummary});
    const output = document.getElementById("operationLines");
    if (!more && page.serviceName === "@project") output.insertAdjacentHTML("beforebegin", failureCard(page.failureSummary));
    for (const line of page.lines) {
      if (page.failureSummary?.firstFatalError && line.includes(page.failureSummary.firstFatalError)) {
        const mark = document.createElement("mark");
        mark.textContent = line + "\n";
        output.append(mark);
        mark.scrollIntoView({block:"nearest"});
      } else output.append(document.createTextNode(line + "\n"));
    }
    document.getElementById("operationMore").hidden = !page.hasMore;
    renderServices();
    renderDetailDrawer();
  } catch (error) { showToast(error.message); }
  finally { request.loading = false; }
}
document.addEventListener("input", e => {
  if (e.target.id === "readyTimeoutSec" && state.editingLaunchGroup)
    state.editingLaunchGroup.readyTimeoutSec = Math.max(0, Math.floor(Number(e.target.value) || 0));
});
document.addEventListener("click", e => {
  const el = e.target.closest("[data-operation],[data-queue-op],[data-copy-summary],[data-recheck],[data-failure-key],#scopeChip,#operationMore");
  if (!el || e.target.closest("[data-cancel-task],button:disabled")) return;
  e.stopPropagation();
  if (el.dataset.copySummary !== undefined) navigator.clipboard.writeText(el.dataset.copySummary).catch(err => showToast(err.message));
  else if (el.id === "scopeChip") { resetOperationView(); renderDetailDrawer(); }
  else if (el.id === "operationMore") void loadOperation(operationView.id,true);
  else if (el.hasAttribute("data-recheck")) {
    const svc = findServiceByKey(state.selectedServiceKey);
    void api("/services/health?" + new URLSearchParams({projectRoot:svc.projectRoot,serviceName:svc.name})).then(refreshAll).catch(err => showToast(err.message));
  } else if (el.dataset.failureKey) {
    resetOperationView();
    state.selectedServiceKey = el.dataset.failureKey;
    state.detailTab = "overview";
    renderDetailDrawer();
    document.querySelector(".failure-card")?.focus();
  } else void loadOperation(el.dataset.operation || el.dataset.queueOp);
}, true);
