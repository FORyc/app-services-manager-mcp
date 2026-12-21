import { getAppEnv } from "./appPaths.js";
import { APP_VERSION } from "./appVersion.js";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { VersionInfo } from "../types.js";

const CACHE_TTL_MS = 10 * 60 * 1000;
const GITHUB_TIMEOUT_MS = 3000;

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned);
  if (!m) return null;
  return {
    major: Number.parseInt(m[1], 10),
    minor: Number.parseInt(m[2], 10),
    patch: Number.parseInt(m[3], 10),
    prerelease: m[4] ? m[4].split(".") : [],
  };
}

/**
 * Compare two SemVer strings. Returns >0 if a > b, <0 if a < b, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a.localeCompare(b);

  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;

  // Release > prerelease (e.g. 0.2.0 > 0.2.0-beta.1)
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia) ? Number.parseInt(ia, 10) : null;
    const nb = /^\d+$/.test(ib) ? Number.parseInt(ib, 10) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na - nb;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (ia !== ib) {
      return ia.localeCompare(ib);
    }
  }
  return 0;
}

function readPackageMetadata(): { version: string; repo: string | null } {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "package.json"),
    path.resolve(here, "..", "..", "package.json"),
    path.resolve(process.cwd(), "package.json"),
  ];
  for (const p of candidates) {
    try {
      const raw = fs.readFileSync(p, "utf8");
      const pkg = JSON.parse(raw) as {
        version?: string;
        repository?: string | { url?: string };
      };
      let repo: string | null = null;
      const repoRaw =
        typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
      if (repoRaw) {
        const m = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(
          repoRaw.trim()
        );
        if (m) repo = m[1];
        else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoRaw.trim())) {
          repo = repoRaw.trim();
        }
      }
      if (pkg.version) return { version: pkg.version, repo: repo ?? null };
    } catch {
      // try next
    }
  }
  return { version: APP_VERSION, repo: null };
}

/** Default GitHub repository used for update checks when none is configured. */
export const DEFAULT_UPDATE_REPO = "FORyc/app-services-manager-mcp";

export function normalizeGitHubRepo(input: string | undefined | null): string | null {
  if (!input || !input.trim()) return null;
  const trimmed = input.trim();
  const urlMatch = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
    trimmed
  );
  if (urlMatch) return urlMatch[1];
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) return trimmed;
  throw new Error(`Invalid GitHub repository format: "${trimmed}". Expected "owner/repo".`);
}

interface SettingsFile {
  updateRepo?: string;
  githubToken?: string;
}

export class VersionManager {
  private readonly settingsPath: string;
  private readonly persistSettings: boolean;
  private readonly currentVersion: string;
  private readonly pkgRepo: string | null;
  private configuredRepo: string | null = null;
  private configuredToken: string | null = null;
  private settingsLoaded = false;
  private cache: { expiresAt: number; info: VersionInfo } | null = null;

  constructor(options: { stateDir: string; persistSettings?: boolean; currentVersion?: string }) {
    this.settingsPath = path.join(options.stateDir, "settings.json");
    this.persistSettings = options.persistSettings ?? true;
    const meta = readPackageMetadata();
    this.currentVersion = options.currentVersion ?? meta.version;
    this.pkgRepo = meta.repo;
  }

  public get version(): string {
    return this.currentVersion;
  }

  private async loadSettings(): Promise<void> {
    if (this.settingsLoaded) return;
    this.settingsLoaded = true;
    if (!this.persistSettings) return;
    try {
      const raw = await fsp.readFile(this.settingsPath, "utf8");
      const parsed = JSON.parse(raw) as SettingsFile;
      if (parsed?.updateRepo) {
        this.configuredRepo = normalizeGitHubRepo(parsed.updateRepo);
      }
      if (typeof parsed?.githubToken === "string" && parsed.githubToken.trim()) {
        this.configuredToken = parsed.githubToken.trim();
      }
    } catch {
      // ignore
    }
  }

  private async persistSettingsPatch(patch: {
    updateRepo?: string | null;
    githubToken?: string | null;
  }): Promise<void> {
    if (!this.persistSettings) return;
    await fsp.mkdir(path.dirname(this.settingsPath), { recursive: true });
    let existing: Record<string, unknown> = {};
    try {
      const raw = await fsp.readFile(this.settingsPath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      // ignore
    }
    const payload: Record<string, unknown> = { ...existing };
    if (patch.updateRepo !== undefined) {
      if (patch.updateRepo) payload.updateRepo = patch.updateRepo;
      else delete payload.updateRepo;
    }
    if (patch.githubToken !== undefined) {
      if (patch.githubToken) payload.githubToken = patch.githubToken;
      else delete payload.githubToken;
    }
    await fsp.writeFile(this.settingsPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  }

  /**
   * Token priority: settings.json githubToken -> APP_SERVICES_MCP_GITHUB_TOKEN -> GITHUB_TOKEN.
   * Never log or return the raw token.
   */
  public resolveGithubToken(): string | null {
    const fromSettings = this.configuredToken?.trim();
    if (fromSettings) return fromSettings;
    const fromApp = getAppEnv("GITHUB_TOKEN")?.trim();
    if (fromApp) return fromApp;
    const fromGh = process.env.GITHUB_TOKEN?.trim();
    if (fromGh) return fromGh;
    return null;
  }

  public hasGithubToken(): boolean {
    return Boolean(this.resolveGithubToken());
  }

  public async setUpdateRepo(repoInput: string | null): Promise<string | null> {
    await this.loadSettings();
    const normalized = normalizeGitHubRepo(repoInput);
    this.configuredRepo = normalized;
    this.cache = null;
    await this.persistSettingsPatch({ updateRepo: normalized });
    return normalized;
  }

  public async setGithubToken(tokenInput: string | null): Promise<boolean> {
    await this.loadSettings();
    const token = tokenInput?.trim() ? tokenInput.trim() : null;
    this.configuredToken = token;
    this.cache = null;
    await this.persistSettingsPatch({ githubToken: token });
    return Boolean(token);
  }

  private async resolveRepo(): Promise<string | null> {
    if (this.configuredRepo) return this.configuredRepo;
    await this.loadSettings();
    if (this.configuredRepo) return this.configuredRepo;
    if (getAppEnv("UPDATE_REPO")) {
      try {
        return normalizeGitHubRepo(getAppEnv("UPDATE_REPO"));
      } catch {
        return null;
      }
    }
    return this.pkgRepo ?? DEFAULT_UPDATE_REPO;
  }

  public async getVersionInfo(options?: {
    forceCheck?: boolean;
    fetchImpl?: typeof fetch;
    skipRemote?: boolean;
  }): Promise<VersionInfo> {
    const now = Date.now();
    if (!options?.forceCheck && !options?.skipRemote && this.cache && this.cache.expiresAt > now) {
      return this.cache.info;
    }

    await this.loadSettings();
    const repo = await this.resolveRepo();
    const token = this.resolveGithubToken();
    const base: VersionInfo = {
      currentVersion: this.currentVersion,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      updateRepo: repo,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: repo ? `https://github.com/${repo}/releases` : null,
      releaseNotes: null,
      checkedAt: new Date().toISOString(),
      checkStatus: "unconfigured",
      hasToken: Boolean(token),
    };

    if (!repo) {
      this.cache = { expiresAt: now + CACHE_TTL_MS, info: base };
      return base;
    }
    if (options?.skipRemote) {
      return { ...base, checkStatus: "ok" };
    }

    const fetchFn = options?.fetchImpl ?? fetch;
    try {
      const headers: Record<string, string> = {
        accept: "application/vnd.github+json",
        "user-agent": `app-services-manager-mcp/${this.currentVersion}`,
      };
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      const res = await fetchFn(`https://api.github.com/repos/${repo}/releases/latest`, {
        headers,
        signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      });

      if (!res.ok) {
        let errorMessage = `GitHub API HTTP ${res.status}`;
        if (res.status === 404) {
          errorMessage = token
            ? "未获取到 Release：仓库可能尚未发布 Release，或 Token 无权访问该仓库"
            : "未获取到 Release：仓库可能尚未发布 Release，或该仓库为私有仓库（请配置 GitHub Token）";
        }
        const errInfo: VersionInfo = {
          ...base,
          checkStatus: res.status === 404 ? "ok" : "error",
          errorMessage,
        };
        this.cache = { expiresAt: now + CACHE_TTL_MS, info: errInfo };
        return errInfo;
      }

      const data = (await res.json()) as {
        tag_name?: string;
        html_url?: string;
        body?: string;
      };
      const latest = (data.tag_name || "").trim().replace(/^v/i, "") || null;
      const updateAvailable = latest ? compareSemver(latest, this.currentVersion) > 0 : false;

      const okInfo: VersionInfo = {
        ...base,
        latestVersion: latest,
        updateAvailable,
        releaseUrl: data.html_url || base.releaseUrl,
        releaseNotes: data.body ? data.body.slice(0, 2000) : null,
        checkStatus: "ok",
      };
      this.cache = { expiresAt: now + CACHE_TTL_MS, info: okInfo };
      return okInfo;
    } catch (err) {
      const offlineInfo: VersionInfo = {
        ...base,
        checkStatus: "offline",
        errorMessage: err instanceof Error ? err.message : String(err),
      };
      this.cache = { expiresAt: now + 60_000, info: offlineInfo };
      return offlineInfo;
    }
  }
}
