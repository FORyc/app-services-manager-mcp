import fs from "node:fs/promises";
import { statSync, realpathSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ProjectRegistryFile, RegisteredProject } from "../types.js";

export function normalizeAlias(alias: string | undefined | null): string | undefined {
  if (alias === undefined || alias === null) return undefined;
  const trimmed = String(alias).trim();
  if (!trimmed) return undefined;
  if (/[\/\\]/.test(trimmed)) {
    throw new Error(`项目别名不能包含 "/" 或 "\\"：${trimmed}`);
  }
  return trimmed;
}

export function directoryIdentity(root: string): string {
  const real = realpathSync.native(root);
  const stat = statSync(real, { bigint: true });
  if (!stat.isDirectory()) throw new Error("项目目录无效");
  const dotGit = path.join(real, ".git");
  let linked = false;
  try { linked = statSync(dotGit).isFile(); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const git = linked ? realpathSync.native(path.resolve(real, readFileSync(dotGit, "utf8").trim().replace(/^gitdir:\s*/, ""))) : "";
  return JSON.stringify([real, String(stat.dev), String(stat.ino), git]);
}

export class ProjectRegistry {
  private readonly filePath: string;
  private readonly enabled: boolean;
  private writing = Promise.resolve();
  private projects = new Map<string, RegisteredProject>();

  constructor(options: { stateDir: string; enabled?: boolean }) {
    this.filePath = path.join(options.stateDir, "projects.json");
    this.enabled = options.enabled ?? true;
  }

  public get path(): string {
    return this.filePath;
  }

  public async load(): Promise<RegisteredProject[]> {
    if (!this.enabled) return this.list();
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as ProjectRegistryFile;
      if (parsed && Array.isArray(parsed.projects)) {
        for (const item of parsed.projects) {
          if (item && typeof item.path === "string" && item.path.trim()) {
            const resolved = path.resolve(item.path.trim());
            let alias: string | undefined;
            try {
              alias = normalizeAlias(item.alias);
            } catch {
              alias = undefined;
            }
            this.projects.set(resolved, {
              identity: item.identity,
              path: resolved,
              addedAt: item.addedAt || new Date().toISOString(),
              alias,
            });
          }
        }
      }
    } catch {
      // File may not exist yet on first run
    }
    return this.list();
  }

  private async save(): Promise<void> {
    if (!this.enabled) return;
    const data = JSON.stringify({ projects: this.list() }, null, 2) + "\n";
    const write = this.writing.then(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmpPath = this.filePath + ".tmp";
      await fs.writeFile(tmpPath, data, "utf8");
      await fs.rename(tmpPath, this.filePath);
    });
    this.writing = write.catch(() => undefined);
    await write;
  }

  public list(): RegisteredProject[] {
    return Array.from(this.projects.values()).sort((a, b) =>
      a.addedAt.localeCompare(b.addedAt)
    );
  }

  public get(projectRoot: string): RegisteredProject | undefined {
    return this.projects.get(path.resolve(projectRoot));
  }

  public has(projectRoot: string): boolean {
    return this.projects.has(path.resolve(projectRoot));
  }

  public async add(projectRoot: string, alias?: string): Promise<RegisteredProject> {
    const resolved = path.resolve(projectRoot);
    const normalizedAlias = normalizeAlias(alias);
    const existing = this.projects.get(resolved);
    if (existing) {
      const identity = directoryIdentity(resolved);
      if (identity !== existing.identity || (alias !== undefined && normalizedAlias !== existing.alias)) {
        existing.identity = identity;
        if (alias !== undefined) existing.alias = normalizedAlias;
        await this.save();
      }
      return existing;
    }
    const entry: RegisteredProject = {
      identity: directoryIdentity(resolved),
      path: resolved,
      addedAt: new Date().toISOString(),
      ...(normalizedAlias ? { alias: normalizedAlias } : {}),
    };
    this.projects.set(resolved, entry);
    await this.save();
    return entry;
  }

  /** Set (or clear, when alias is empty) the alias of a registered project. */
  public async setAlias(projectRoot: string, alias: string | undefined): Promise<RegisteredProject> {
    const resolved = path.resolve(projectRoot);
    const normalizedAlias = normalizeAlias(alias);
    let entry = this.projects.get(resolved);
    if (!entry) {
      entry = { path: resolved, addedAt: new Date().toISOString() };
      this.projects.set(resolved, entry);
    }
    entry.alias = normalizedAlias;
    await this.save();
    return entry;
  }

  public async remove(projectRoot: string): Promise<boolean> {
    const resolved = path.resolve(projectRoot);
    const existed = this.projects.delete(resolved);
    if (existed) {
      await this.save();
    }
    return existed;
  }
}

export interface ProjectNameInput {
  path: string;
  alias?: string;
}

/**
 * Compute a unique projectName for every registered project.
 * - alias wins when provided; otherwise the folder basename is used.
 * - Collisions (same basename, or alias clashing with another name) are disambiguated
 *   deterministically in registration order: "demo-app", "demo-app-2", "demo-app-3", ...
 */
export function computeProjectNames(projects: ProjectNameInput[]): Map<string, string> {
  const result = new Map<string, string>();
  const used = new Set<string>();
  for (const p of projects) {
    const resolved = path.resolve(p.path);
    if (result.has(resolved)) continue;
    const base =
      (p.alias && p.alias.trim()) ||
      path.basename(resolved) ||
      path.basename(path.dirname(resolved)) ||
      "project";
    let candidate = base;
    let n = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = `${base}-${n}`;
      n++;
    }
    used.add(candidate.toLowerCase());
    result.set(resolved, candidate);
  }
  return result;
}
