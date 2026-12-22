import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { DiscoveredService, LocalMiddlewareRef } from "../types.js";
import { isMiddlewareConfigFile } from "./middlewareFiles.js";
import { SCAN_FINGERPRINT_MAX_FILES, SCAN_MAX_DEPTH, SCAN_SKIP_DIRS } from "./scanLimits.js";

export const PROJECT_INDEX_FILENAME = "project-index.json";
export const PROJECT_INDEX_VERSION = 1;

const MARKER_FILES = [
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "package.json",
  "pnpm-workspace.yaml",
  "go.mod",
  "main.go",
  "pyproject.toml",
  "uv.lock",
  "poetry.lock",
  "requirements.txt",
  "requirements-dev.txt",
  "manage.py",
  "Pipfile",
  ".app-services-mcp.yaml",
  ".app-services-mcp.yml",
  ".spring-mcp.yaml",
  ".spring-mcp.yml",
];

export interface ProjectFingerprint {
  files: Record<string, number>;
}

export interface ProjectIndexEntry {
  projectRoot: string;
  scannedAt: string;
  fingerprint: ProjectFingerprint;
  adapterIds?: string[];
  services: DiscoveredService[];
  /** Local middleware extracted during scan. Never includes secrets. */
  middleware?: LocalMiddlewareRef[];
}

export function adapterIdsEqual(a: string[] | undefined, b: string[] | undefined): boolean {
  const left = [...(a ?? [])].map(String).sort();
  const right = [...(b ?? [])].map(String).sort();
  if (left.length !== right.length) return false;
  return left.every((id, i) => id === right[i]);
}

interface ProjectIndexFile {
  version: number;
  projects: Record<string, ProjectIndexEntry>;
}

export function getProjectIndexPath(stateDir: string): string {
  return path.join(stateDir, PROJECT_INDEX_FILENAME);
}

function indexKey(projectRoot: string): string {
  return path.resolve(projectRoot);
}

function toPosixRel(from: string, to: string): string {
  const rel = path.relative(from, to);
  if (!rel || rel === "") return ".";
  return rel.split(path.sep).join("/");
}

async function collectDirFiles(
  dir: string,
  files: Record<string, number>,
  projectRoot: string,
  budget: { left: number },
  depthLeft: number
): Promise<void> {
  if (budget.left <= 0 || depthLeft < 0) return;
  let entries: import("node:fs").Dirent[] = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (budget.left <= 0) return;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SCAN_SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      await collectDirFiles(full, files, projectRoot, budget, depthLeft - 1);
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      const st = await fsp.stat(full);
      files[toPosixRel(projectRoot, full)] = Math.floor(st.mtimeMs);
      budget.left -= 1;
    } catch {
      // ignore
    }
  }
}

async function collectDirXml(dir: string, files: Record<string, number>, projectRoot: string, budget: { left: number }): Promise<void> {
  if (budget.left <= 0) return;
  let names: string[] = [];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (budget.left <= 0) return;
    if (!name.endsWith(".xml")) continue;
    const full = path.join(dir, name);
    try {
      const st = await fsp.stat(full);
      if (!st.isFile()) continue;
      files[toPosixRel(projectRoot, full)] = Math.floor(st.mtimeMs);
      budget.left -= 1;
    } catch {
      // ignore
    }
  }
}

/**
 * Collect mtimes of discovery-relevant files. Depth and file count are capped so
 * fingerprinting itself cannot walk a huge tree.
 */
export async function collectProjectFingerprint(projectRoot: string): Promise<ProjectFingerprint> {
  const root = path.resolve(projectRoot);
  const files: Record<string, number> = {};
  const budget = { left: SCAN_FINGERPRINT_MAX_FILES };
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  const seen = new Set<string>();

  while (queue.length > 0 && budget.left > 0) {
    const { dir, depth } = queue.shift()!;
    const real = path.resolve(dir);
    if (seen.has(real)) continue;
    seen.add(real);

    let entries: import("node:fs").Dirent[] = [];
    try {
      entries = await fsp.readdir(real, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (budget.left <= 0) break;
      const full = path.join(real, entry.name);
      if (entry.isDirectory()) {
        if (SCAN_SKIP_DIRS.has(entry.name) || (entry.name.startsWith(".") && entry.name !== ".run" && entry.name !== ".idea")) {
          continue;
        }
        if (entry.name === "cmd") {
          await collectDirFiles(full, files, root, budget, Math.max(0, SCAN_MAX_DEPTH - depth));
          continue;
        }
        if (entry.name === ".run") {
          await collectDirXml(full, files, root, budget);
          continue;
        }
        if (entry.name === ".idea") {
          const ws = path.join(full, "workspace.xml");
          try {
            const st = await fsp.stat(ws);
            if (st.isFile()) {
              files[toPosixRel(root, ws)] = Math.floor(st.mtimeMs);
              budget.left -= 1;
            }
          } catch {
            // ignore
          }
          await collectDirXml(path.join(full, "runConfigurations"), files, root, budget);
          continue;
        }
        if (depth < SCAN_MAX_DEPTH) queue.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      if (!MARKER_FILES.includes(entry.name) && !isMiddlewareConfigFile(entry.name)) continue;
      try {
        const st = await fsp.stat(full);
        files[toPosixRel(root, full)] = Math.floor(st.mtimeMs);
        budget.left -= 1;
      } catch {
        // ignore
      }
    }
  }

  return { files };
}

export function fingerprintsEqual(a: ProjectFingerprint | undefined, b: ProjectFingerprint | undefined): boolean {
  if (!a || !b) return false;
  const keysA = Object.keys(a.files);
  const keysB = Object.keys(b.files);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (a.files[k] !== b.files[k]) return false;
  }
  return true;
}

async function atomicWriteFile(file: string, data: string): Promise<void> {
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = file + ".tmp." + process.pid + "." + Date.now();
  await fsp.writeFile(tmp, data, "utf8");
  try {
    await fsp.rename(tmp, file);
  } catch (err) {
    if (process.platform === "win32") {
      try {
        await fsp.rm(file, { force: true });
      } catch {
        // ignore
      }
      await fsp.rename(tmp, file);
    } else {
      try {
        await fsp.rm(tmp, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }
  }
}

export class ProjectIndexStore {
  private cache: ProjectIndexFile | null = null;

  constructor(private readonly stateDir: string) {}

  public get filePath(): string {
    return getProjectIndexPath(this.stateDir);
  }

  private empty(): ProjectIndexFile {
    return { version: PROJECT_INDEX_VERSION, projects: {} };
  }

  public async load(): Promise<ProjectIndexFile> {
    if (this.cache) return this.cache;
    try {
      const raw = await fsp.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as ProjectIndexFile;
      if (!parsed || typeof parsed !== "object" || parsed.version !== PROJECT_INDEX_VERSION || !parsed.projects) {
        this.cache = this.empty();
        return this.cache;
      }
      this.cache = parsed;
      return this.cache;
    } catch {
      this.cache = this.empty();
      return this.cache;
    }
  }

  public async get(projectRoot: string): Promise<ProjectIndexEntry | undefined> {
    const all = await this.load();
    return all.projects[indexKey(projectRoot)];
  }

  public async getIfFresh(projectRoot: string, adapterIds?: string[]): Promise<DiscoveredService[] | undefined> {
    const entry = await this.getEntryIfFresh(projectRoot, adapterIds);
    return entry?.services;
  }

  public async getEntryIfFresh(projectRoot: string, adapterIds?: string[]): Promise<ProjectIndexEntry | undefined> {
    const entry = await this.get(projectRoot);
    if (!entry) return undefined;
    if (adapterIds && !adapterIdsEqual(entry.adapterIds, adapterIds)) return undefined;
    const current = await collectProjectFingerprint(projectRoot);
    if (!fingerprintsEqual(entry.fingerprint, current)) return undefined;
    return entry;
  }

  public async put(
    projectRoot: string,
    services: DiscoveredService[],
    fingerprint?: ProjectFingerprint,
    adapterIds?: string[],
    middleware?: LocalMiddlewareRef[]
  ): Promise<ProjectIndexEntry> {
    const resolved = indexKey(projectRoot);
    const all = await this.load();
    const entry: ProjectIndexEntry = {
      projectRoot: resolved,
      scannedAt: new Date().toISOString(),
      fingerprint: fingerprint ?? (await collectProjectFingerprint(resolved)),
      adapterIds: adapterIds ? [...adapterIds].sort() : undefined,
      services,
      middleware: middleware ?? [],
    };
    all.projects[resolved] = entry;
    this.cache = all;
    await atomicWriteFile(this.filePath, JSON.stringify(all));
    return entry;
  }

  public async remove(projectRoot: string): Promise<void> {
    const resolved = indexKey(projectRoot);
    const all = await this.load();
    if (!all.projects[resolved]) return;
    delete all.projects[resolved];
    this.cache = all;
    await atomicWriteFile(this.filePath, JSON.stringify(all));
  }

  public invalidateMemory(): void {
    this.cache = null;
  }
}

/** Sync existence helper for tests. */
export function projectIndexExistsSync(stateDir: string): boolean {
  try {
    return fs.existsSync(getProjectIndexPath(stateDir));
  } catch {
    return false;
  }
}
