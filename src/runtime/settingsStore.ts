import fs from "node:fs/promises";
import path from "node:path";

/** Contents of <stateDir>/settings.json (unknown fields are preserved on write). */
export interface AppSettings {
  updateRepo?: string;
  /** When true, closing the desktop UI / window also stops the Daemon (MCP backend) and all managed services. Default false. */
  stopDaemonOnUiClose?: boolean;
  [key: string]: unknown;
}

export interface PublicSettings {
  stopDaemonOnUiClose: boolean;
  updateRepo?: string;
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
export async function updateSettingsFile(
  stateDir: string,
  patch: { stopDaemonOnUiClose?: boolean; updateRepo?: string | null }
): Promise<AppSettings> {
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
  await writeSettingsFile(stateDir, next);
  return next;
}
