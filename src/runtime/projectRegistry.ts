import fs from "node:fs/promises";
import path from "node:path";
import type { ProjectRegistryFile, RegisteredProject } from "../types.js";

export class ProjectRegistry {
  private readonly filePath: string;
  private readonly enabled: boolean;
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
            this.projects.set(resolved, {
              path: resolved,
              addedAt: item.addedAt || new Date().toISOString(),
              alias: item.alias,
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
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const payload: ProjectRegistryFile = {
      projects: this.list(),
    };
    const tmpPath = `${this.filePath}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    await fs.rename(tmpPath, this.filePath);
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
    const existing = this.projects.get(resolved);
    if (existing) {
      if (alias !== undefined && alias !== existing.alias) {
        existing.alias = alias || undefined;
        await this.save();
      }
      return existing;
    }
    const entry: RegisteredProject = {
      path: resolved,
      addedAt: new Date().toISOString(),
      ...(alias ? { alias } : {}),
    };
    this.projects.set(resolved, entry);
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
