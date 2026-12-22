import fs from "node:fs/promises";
import path from "node:path";
import type { LaunchGroup, LaunchGroupMember } from "../types.js";
import { loadProjectConfig } from "../discovery/projectConfig.js";

export const GROUPS_FILENAME = "groups.json";

export function getGroupsPath(stateDir: string): string {
  return path.join(stateDir, GROUPS_FILENAME);
}

export function yamlGroupId(projectRoot: string, name: string): string {
  return `yaml:${encodeURIComponent(path.resolve(projectRoot))}:${encodeURIComponent(name)}`;
}

export function newUiGroupId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `ui-${Date.now().toString(36)}-${rand}`;
}

export function formatCyclePath(cycle: string[]): string {
  return cycle.join(" -> ");
}

/**
 * DFS cycle detection. Returns a path such as ["A", "B", "A"] when a cycle exists.
 */
export function findDependencyCycle(members: LaunchGroupMember[]): string[] | null {
  const graph = new Map<string, string[]>();
  for (const m of members) {
    graph.set(m.serviceName, [...(m.dependsOn ?? [])]);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];

  const visit = (node: string): string[] | null => {
    if (visiting.has(node)) {
      const idx = stack.indexOf(node);
      const cycle = idx >= 0 ? stack.slice(idx) : [node];
      cycle.push(node);
      return cycle;
    }
    if (visited.has(node)) return null;
    visiting.add(node);
    stack.push(node);
    for (const dep of graph.get(node) ?? []) {
      if (!graph.has(dep) && !visiting.has(dep) && !visited.has(dep)) {
        // unknown dep: still walk so A -> missing doesn't look like a cycle
        continue;
      }
      const found = visit(dep);
      if (found) return found;
    }
    stack.pop();
    visiting.delete(node);
    visited.add(node);
    return null;
  };

  for (const name of graph.keys()) {
    const found = visit(name);
    if (found) return found;
  }
  return null;
}

export function topologicalSort(members: LaunchGroupMember[]): {
  order: string[];
  cycle?: string[];
} {
  const cycle = findDependencyCycle(members);
  if (cycle) return { order: [], cycle };

  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const m of members) {
    indegree.set(m.serviceName, indegree.get(m.serviceName) ?? 0);
    for (const dep of m.dependsOn ?? []) {
      if (!members.some((x) => x.serviceName === dep)) continue;
      indegree.set(m.serviceName, (indegree.get(m.serviceName) ?? 0) + 1);
      const list = dependents.get(dep) ?? [];
      list.push(m.serviceName);
      dependents.set(dep, list);
    }
  }

  const queue = [...indegree.entries()].filter(([, d]) => d === 0).map(([n]) => n);
  const order: string[] = [];
  while (queue.length > 0) {
    const n = queue.shift()!;
    order.push(n);
    for (const d of dependents.get(n) ?? []) {
      const next = (indegree.get(d) ?? 1) - 1;
      indegree.set(d, next);
      if (next === 0) queue.push(d);
    }
  }
  if (order.length !== members.length) {
    const leftover = members.map((m) => m.serviceName).filter((n) => !order.includes(n));
    leftover.push(leftover[0] ?? leftover[leftover.length - 1] ?? "");
    return { order: [], cycle: leftover };
  }
  return { order };
}

export function reverseTopologicalOrder(members: LaunchGroupMember[]): {
  order: string[];
  cycle?: string[];
} {
  const fwd = topologicalSort(members);
  if (fwd.cycle) return fwd;
  return { order: [...fwd.order].reverse() };
}

/**
 * If `serviceName` directly depends on any name in `blocked`, return that upstream name.
 * Call in topological order and add skipped services to `blocked` so transitive dependents are covered.
 */
export function blockedByFailedUpstream(
  members: LaunchGroupMember[],
  serviceName: string,
  blocked: Set<string>
): string | undefined {
  const member = members.find((m) => m.serviceName === serviceName);
  if (!member) return undefined;
  for (const dep of member.dependsOn ?? []) {
    if (blocked.has(dep)) return dep;
  }
  return undefined;
}

export function normalizeMembers(input: unknown): LaunchGroupMember[] {
  if (!Array.isArray(input)) return [];
  const out: LaunchGroupMember[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    if (typeof raw === "string" && raw.trim()) {
      const serviceName = raw.trim();
      if (seen.has(serviceName)) continue;
      seen.add(serviceName);
      out.push({ serviceName, dependsOn: [] });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as { serviceName?: unknown; dependsOn?: unknown };
    const serviceName = typeof rec.serviceName === "string" ? rec.serviceName.trim() : "";
    if (!serviceName || seen.has(serviceName)) continue;
    seen.add(serviceName);
    const dependsOn = Array.isArray(rec.dependsOn)
      ? rec.dependsOn.map((d) => String(d).trim()).filter(Boolean)
      : [];
    out.push({ serviceName, dependsOn });
  }
  return out;
}

function sanitizeUiGroup(raw: unknown, fallbackRoot?: string): LaunchGroup | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const name = typeof rec.name === "string" ? rec.name.trim() : "";
  const projectRoot =
    typeof rec.projectRoot === "string" && rec.projectRoot.trim()
      ? path.resolve(rec.projectRoot)
      : fallbackRoot
        ? path.resolve(fallbackRoot)
        : "";
  if (!name || !projectRoot) return undefined;
  const id =
    typeof rec.id === "string" && rec.id.trim() && !rec.id.startsWith("yaml:")
      ? rec.id.trim()
      : newUiGroupId();
  return {
    id,
    name,
    projectRoot,
    readyTimeoutSec: typeof rec.readyTimeoutSec === "number" && Number.isFinite(rec.readyTimeoutSec) && rec.readyTimeoutSec > 0 ? rec.readyTimeoutSec : undefined,
    members: normalizeMembers(rec.members),
    source: "ui",
    readonly: false,
  };
}

interface GroupsFile {
  groups?: unknown[];
}

export class LaunchGroupStore {
  private cache: LaunchGroup[] | null = null;

  constructor(private readonly stateDir: string) {}

  public async listUi(): Promise<LaunchGroup[]> {
    return this.loadUi();
  }

  public async getUi(id: string): Promise<LaunchGroup | undefined> {
    return (await this.loadUi()).find((g) => g.id === id);
  }

  public async upsert(group: {
    id?: string;
    name: string;
    projectRoot: string;
    readyTimeoutSec?: number;
    members: LaunchGroupMember[];
  }): Promise<LaunchGroup> {
    if (group.readyTimeoutSec !== undefined && (!Number.isFinite(group.readyTimeoutSec) || group.readyTimeoutSec < 0)) throw new Error("就绪等待时间无效");
    const members = normalizeMembers(group.members);
    const cycle = findDependencyCycle(members);
    if (cycle) {
      throw new LaunchGroupCycleError(formatCyclePath(cycle));
    }
    const all = await this.loadUi();
    const id = group.id && !group.id.startsWith("yaml:") ? group.id : newUiGroupId();
    const next: LaunchGroup = {
      id,
      name: group.name.trim(),
      projectRoot: path.resolve(group.projectRoot),
      readyTimeoutSec: group.readyTimeoutSec,
      members,
      source: "ui",
      readonly: false,
    };
    const idx = all.findIndex((g) => g.id === id);
    if (idx >= 0) all[idx] = next;
    else all.push(next);
    await this.persist(all);
    return next;
  }

  public async remove(id: string): Promise<boolean> {
    if (id.startsWith("yaml:")) return false;
    const all = await this.loadUi();
    const next = all.filter((g) => g.id !== id);
    if (next.length === all.length) return false;
    await this.persist(next);
    return true;
  }

  /**
   * YAML groups from `.app-services-mcp.yaml` plus UI groups from groups.json.
   * A UI group with the same projectRoot+name overlays (hides) the yaml copy.
   */
  public async listMerged(projectRoots: string[]): Promise<LaunchGroup[]> {
    const ui = await this.loadUi();
    const overlayKeys = new Set(ui.map((g) => `${path.resolve(g.projectRoot)}::${g.name}`));
    const yamlGroups: LaunchGroup[] = [];
    for (const root of projectRoots) {
      const cfg = await loadProjectConfig(root);
      for (const [name, names] of Object.entries(cfg.groups ?? {})) {
        const key = `${path.resolve(root)}::${name}`;
        if (overlayKeys.has(key)) continue;
        yamlGroups.push({
          id: yamlGroupId(root, name),
          name,
          projectRoot: path.resolve(root),
          members: names.map((serviceName) => ({ serviceName, dependsOn: [] })),
          source: "yaml",
          readonly: true,
        });
      }
    }
    const uiForProjects = ui.filter((g) =>
      projectRoots.some((r) => path.resolve(r) === path.resolve(g.projectRoot))
    );
    return [...yamlGroups, ...uiForProjects];
  }

  public async resolve(id: string, projectRoots: string[]): Promise<LaunchGroup | undefined> {
    const merged = await this.listMerged(projectRoots);
    return merged.find((g) => g.id === id);
  }

  private async loadUi(): Promise<LaunchGroup[]> {
    if (this.cache) return this.cache;
    const groups: LaunchGroup[] = [];
    try {
      const raw = await fs.readFile(getGroupsPath(this.stateDir), "utf8");
      const parsed = JSON.parse(raw) as GroupsFile;
      if (parsed && Array.isArray(parsed.groups)) {
        for (const item of parsed.groups) {
          const g = sanitizeUiGroup(item);
          if (g) groups.push(g);
        }
      }
    } catch {
      // missing
    }
    this.cache = groups;
    return groups;
  }

  private async persist(groups: LaunchGroup[]): Promise<void> {
    this.cache = groups;
    const file = getGroupsPath(this.stateDir);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = file + "." + process.pid + ".tmp";
    await fs.writeFile(tmp, JSON.stringify({ groups }, null, 2) + "\n", "utf8");
    await fs.rename(tmp, file);
  }
}

export class LaunchGroupCycleError extends Error {
  public readonly code = "LAUNCH_GROUP_CYCLE";
  constructor(public readonly cyclePath: string) {
    super(`Circular dependency: ${cyclePath}`);
    this.name = "LaunchGroupCycleError";
  }
}
