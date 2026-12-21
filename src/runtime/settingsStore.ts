import fs from "node:fs/promises";
import path from "node:path";
import {
  clampQueueConcurrency,
  clampQueueMaxSize,
  DEFAULT_QUEUE_CONCURRENCY,
  DEFAULT_QUEUE_MAX_SIZE,
} from "./taskQueue.js";

/** Contents of <stateDir>/settings.json (unknown fields are preserved on write). */
export interface AppSettings {
  updateRepo?: string;
  /** GitHub personal access token for private-repo Release checks. Never returned by public APIs. */
  githubToken?: string;
  /** When true, closing the desktop UI / window also stops the Daemon (MCP backend) and all managed services. Default false. */
  stopDaemonOnUiClose?: boolean;
  /** Max concurrent heavy tasks (start / restart / compile / hot_reload). */
  queueConcurrency?: number;
  /** Max waiting tasks in the call queue. */
  queueMaxSize?: number;
  [key: string]: unknown;
}

export interface PublicSettings {
  stopDaemonOnUiClose: boolean;
  updateRepo?: string;
  queueConcurrency: number;
  queueMaxSize: number;
  hasGithubToken: boolean;
}

export interface SettingsPatch {
  stopDaemonOnUiClose?: boolean;
  updateRepo?: string | null;
  githubToken?: string | null;
  queueConcurrency?: number;
  queueMaxSize?: number;
}

export function getSettingsPath(stateDir: string): string {
  return path.join(stateDir, "settings.json");
}

export async function readSettingsFile(stateDir: string): Promise<AppSettings> {
  try {
    const raw = await fs.readFile(getSettingsPath(stateDir), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as AppSettings;
    }
  } catch {
    // missing or invalid file -> defaults
  }
  return {};
}

export function toPublicSettings(settings: AppSettings): PublicSettings {
  const out: PublicSettings = {
    stopDaemonOnUiClose: settings.stopDaemonOnUiClose === true,
    queueConcurrency:
      settings.queueConcurrency === undefined
        ? DEFAULT_QUEUE_CONCURRENCY
        : clampQueueConcurrency(settings.queueConcurrency),
    queueMaxSize:
      settings.queueMaxSize === undefined
        ? DEFAULT_QUEUE_MAX_SIZE
        : clampQueueMaxSize(settings.queueMaxSize),
    hasGithubToken: typeof settings.githubToken === "string" && settings.githubToken.trim().length > 0,
  };
  if (typeof settings.updateRepo === "string" && settings.updateRepo.trim()) {
    out.updateRepo = settings.updateRepo;
  }
  return out;
}

async function writeSettingsFile(stateDir: string, settings: AppSettings): Promise<void> {
  const file = getSettingsPath(stateDir);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(settings, null, 2) + "\n", "utf8");
  await fs.rename(tmp, file);
}

/** Merge a partial update into settings.json without clobbering unrelated fields. */
export async function updateSettingsFile(stateDir: string, patch: SettingsPatch): Promise<AppSettings> {
  const current = await readSettingsFile(stateDir);
  const next: AppSettings = { ...current };
  if (typeof patch.stopDaemonOnUiClose === "boolean") {
    next.stopDaemonOnUiClose = patch.stopDaemonOnUiClose;
  }
  if (patch.updateRepo !== undefined) {
    if (patch.updateRepo === null || patch.updateRepo.trim() === "") {
      delete next.updateRepo;
    } else {
      next.updateRepo = patch.updateRepo.trim();
    }
  }
  if (patch.githubToken !== undefined) {
    if (patch.githubToken === null || patch.githubToken.trim() === "") {
      delete next.githubToken;
    } else {
      next.githubToken = patch.githubToken.trim();
    }
  }
  if (typeof patch.queueConcurrency === "number") {
    next.queueConcurrency = clampQueueConcurrency(patch.queueConcurrency);
  }
  if (typeof patch.queueMaxSize === "number") {
    next.queueMaxSize = clampQueueMaxSize(patch.queueMaxSize);
  }
  await writeSettingsFile(stateDir, next);
  return next;
}
