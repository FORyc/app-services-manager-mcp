import http from "node:http";
import net from "node:net";
import type {
  LocalMiddlewareRef,
  MiddlewareStatusItem,
  MiddlewareStatusSnapshot,
  MiddlewareWarning,
} from "../types.js";

export const MIDDLEWARE_PROBE_TIMEOUT_MS = 300;
export const MIDDLEWARE_CACHE_TTL_MS = 8_000;
export const MIDDLEWARE_PROBE_CONCURRENCY = 8;

export type TcpProbeFn = (host: string, port: number, timeoutMs: number) => Promise<boolean>;
export type HttpProbeFn = (url: string, timeoutMs: number) => Promise<boolean>;

/** Native TCP connect; timeout ≤ 300ms. */
export function probeTcpPort(
  host: string,
  port: number,
  timeoutMs = MIDDLEWARE_PROBE_TIMEOUT_MS
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(ok);
    };
    let socket: net.Socket;
    try {
      socket = net.createConnection({ host, port });
    } catch {
      resolve(false);
      return;
    }
    socket.setTimeout(Math.max(1, Math.min(timeoutMs, MIDDLEWARE_PROBE_TIMEOUT_MS)));
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

export function probeHttpUrl(
  url: string,
  timeoutMs = MIDDLEWARE_PROBE_TIMEOUT_MS
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      try {
        req.destroy();
      } catch {
        // ignore
      }
      resolve(ok);
    };
    let req: http.ClientRequest;
    try {
      req = http.get(url, { timeout: timeoutMs }, (res) => {
        const code = res.statusCode ?? 0;
        res.resume();
        finish(code >= 200 && code < 500);
      });
    } catch {
      resolve(false);
      return;
    }
    req.setTimeout(timeoutMs, () => finish(false));
    req.once("error", () => finish(false));
  });
}

async function mapPool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

function emptySnapshot(projectRoot?: string, fromCache = false): MiddlewareStatusSnapshot {
  return {
    projectRoot,
    items: [],
    online: 0,
    total: 0,
    offline: 0,
    checkedAt: null,
    fromCache,
  };
}

function summarize(items: MiddlewareStatusItem[], projectRoot: string | undefined, fromCache: boolean): MiddlewareStatusSnapshot {
  const online = items.filter((i) => i.online).length;
  return {
    projectRoot,
    items,
    online,
    total: items.length,
    offline: items.length - online,
    checkedAt: new Date().toISOString(),
    fromCache,
  };
}

export function toMiddlewareWarnings(items: MiddlewareStatusItem[]): MiddlewareWarning[] {
  return items
    .filter((i) => !i.online)
    .map((i) => ({
      type: i.type,
      name: i.name,
      host: i.host,
      port: i.port,
      sourceFile: i.sourceFile,
    }));
}

export function filterRefsForService(refs: LocalMiddlewareRef[], serviceName?: string): LocalMiddlewareRef[] {
  if (!serviceName) return refs;
  return refs.filter((r) => !r.serviceName || r.serviceName === serviceName);
}

export class MiddlewareProbeCache {
  private readonly cache = new Map<string, { expiresAt: number; snapshot: MiddlewareStatusSnapshot }>();
  private readonly tcpProbe: TcpProbeFn;
  private readonly httpProbe: HttpProbeFn;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options?: {
    tcpProbe?: TcpProbeFn;
    httpProbe?: HttpProbeFn;
    ttlMs?: number;
    now?: () => number;
  }) {
    this.tcpProbe = options?.tcpProbe ?? probeTcpPort;
    this.httpProbe = options?.httpProbe ?? probeHttpUrl;
    this.ttlMs = options?.ttlMs ?? MIDDLEWARE_CACHE_TTL_MS;
    this.now = options?.now ?? Date.now;
  }

  public clear(projectRoot?: string): void {
    if (!projectRoot) {
      this.cache.clear();
      return;
    }
    this.cache.delete(projectRoot);
  }

  public peek(projectRoot: string): MiddlewareStatusSnapshot | undefined {
    const hit = this.cache.get(projectRoot);
    if (!hit) return undefined;
    if (hit.expiresAt <= this.now()) {
      this.cache.delete(projectRoot);
      return undefined;
    }
    return { ...hit.snapshot, fromCache: true };
  }

  /**
   * On-demand probe. Never schedules a background timer.
   * `refresh` bypasses the 8s TTL.
   */
  public async probe(
    refs: LocalMiddlewareRef[],
    options?: { projectRoot?: string; refresh?: boolean }
  ): Promise<MiddlewareStatusSnapshot> {
    const projectRoot = options?.projectRoot;
    if (refs.length === 0) {
      const empty = emptySnapshot(projectRoot, false);
      if (projectRoot) {
        this.cache.set(projectRoot, { expiresAt: this.now() + this.ttlMs, snapshot: empty });
      }
      return empty;
    }
    if (projectRoot && !options?.refresh) {
      const cached = this.peek(projectRoot);
      if (cached) {
        return { ...cached, items: cached.items, fromCache: true };
      }
    }

    const unique = new Map<string, { host: string; port: number; type: LocalMiddlewareRef["type"] }>();
    for (const r of refs) {
      const k = `${r.host}:${r.port}`;
      if (!unique.has(k)) unique.set(k, { host: r.host, port: r.port, type: r.type });
    }
    const endpoints = [...unique.entries()];
    const onlineByKey = new Map<string, boolean>();
    await mapPool(endpoints, MIDDLEWARE_PROBE_CONCURRENCY, async ([key, ep]) => {
      const tcp = await this.tcpProbe(ep.host, ep.port, MIDDLEWARE_PROBE_TIMEOUT_MS);
      let online = tcp;
      if (ep.type === "nacos") {
        const url = `http://${ep.host}:${ep.port}/nacos/v1/console/health/readiness`;
        const httpOk = await this.httpProbe(url, MIDDLEWARE_PROBE_TIMEOUT_MS);
        online = tcp || httpOk;
      }
      onlineByKey.set(key, online);
    });

    const items: MiddlewareStatusItem[] = refs.map((r) => ({
      ...r,
      online: onlineByKey.get(`${r.host}:${r.port}`) === true,
      ...(projectRoot ? { projectRoot } : {}),
    }));
    const snapshot = summarize(items, projectRoot, false);
    if (projectRoot) {
      this.cache.set(projectRoot, { expiresAt: this.now() + this.ttlMs, snapshot: { ...snapshot, fromCache: true } });
    }
    return snapshot;
  }
}
