import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Fallback when package.json cannot be read. Updated by scripts/sync-version.mjs */
export const FALLBACK_APP_VERSION = "0.11.0";

export function readAppVersion(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "package.json"),
    path.resolve(here, "..", "..", "package.json"),
    path.resolve(process.cwd(), "package.json"),
  ];
  for (const p of candidates) {
    try {
      const pkg = JSON.parse(fs.readFileSync(p, "utf8")) as { version?: string };
      if (pkg.version && pkg.version.trim()) return pkg.version.trim();
    } catch {
      // try next
    }
  }
  return FALLBACK_APP_VERSION;
}

export const APP_VERSION = readAppVersion();
