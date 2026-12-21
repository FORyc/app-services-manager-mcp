export const MAX_LOG_SERVICE_TABS = 5;

export interface LogServiceTab {
  key: string;
  projectRoot: string;
  serviceName: string;
  lastActiveAt: number;
  view: "live" | "errors";
  level: string;
  keyword: string;
  startupOnly: boolean;
  autoScroll: boolean;
}

export interface LogServiceTabFilters {
  view: "live" | "errors";
  level: string;
  keyword: string;
  startupOnly: boolean;
  autoScroll: boolean;
}

const DEFAULT_FILTERS: LogServiceTabFilters = {
  view: "live",
  level: "",
  keyword: "",
  startupOnly: false,
  autoScroll: true,
};

export function makeLogServiceKey(projectRoot: string, serviceName: string): string {
  return projectRoot + "::" + serviceName;
}

function defaultTab(projectRoot: string, serviceName: string, now: number): LogServiceTab {
  return {
    key: makeLogServiceKey(projectRoot, serviceName),
    projectRoot,
    serviceName,
    lastActiveAt: now,
    ...DEFAULT_FILTERS,
  };
}

export function openLogServiceTab(
  tabs: LogServiceTab[],
  projectRoot: string,
  serviceName: string,
  now = Date.now()
): { tabs: LogServiceTab[]; activeKey: string; evicted: LogServiceTab | null } {
  const key = makeLogServiceKey(projectRoot, serviceName);
  const existing = tabs.find((t) => t.key === key);
  if (existing) {
    return {
      tabs: tabs.map((t) => (t.key === key ? { ...t, lastActiveAt: now } : t)),
      activeKey: key,
      evicted: null,
    };
  }
  let next = tabs.slice();
  let evicted: LogServiceTab | null = null;
  if (next.length >= MAX_LOG_SERVICE_TABS) {
    let lruIndex = 0;
    for (let i = 1; i < next.length; i++) {
      if (next[i].lastActiveAt < next[lruIndex].lastActiveAt) lruIndex = i;
    }
    evicted = next[lruIndex];
    next.splice(lruIndex, 1);
  }
  next.push(defaultTab(projectRoot, serviceName, now));
  return { tabs: next, activeKey: key, evicted };
}

export function closeLogServiceTab(
  tabs: LogServiceTab[],
  key: string,
  activeKey: string | null
): { tabs: LogServiceTab[]; activeKey: string | null } {
  const index = tabs.findIndex((t) => t.key === key);
  if (index < 0) return { tabs, activeKey };
  const next = tabs.filter((t) => t.key !== key);
  if (next.length === 0) return { tabs: next, activeKey: null };
  if (activeKey !== key) return { tabs: next, activeKey };
  const neighbor = next[Math.min(index, next.length - 1)];
  return { tabs: next, activeKey: neighbor.key };
}

export function activateLogServiceTab(
  tabs: LogServiceTab[],
  key: string,
  now = Date.now()
): { tabs: LogServiceTab[]; activeKey: string } | null {
  if (!tabs.some((t) => t.key === key)) return null;
  return {
    tabs: tabs.map((t) => (t.key === key ? { ...t, lastActiveAt: now } : t)),
    activeKey: key,
  };
}

export function patchLogServiceTabFilters(
  tabs: LogServiceTab[],
  key: string,
  patch: Partial<LogServiceTabFilters>
): LogServiceTab[] {
  return tabs.map((t) => (t.key === key ? { ...t, ...patch } : t));
}

export function getLogServiceTab(tabs: LogServiceTab[], key: string | null): LogServiceTab | null {
  if (!key) return null;
  return tabs.find((t) => t.key === key) ?? null;
}
