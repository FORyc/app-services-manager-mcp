import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Canonical product / package name. */
export const APP_NAME = "app-services-manager-mcp";
export const APP_DISPLAY_NAME = "App Services Manager MCP";
/** Prefix used in CLI / service log lines. */
export const LOG_PREFIX = "[asm-mcp]";

export const STATE_DIR_NAME = ".app-services-manager-mcp";
export const LEGACY_STATE_DIR_NAME = ".spring-mcp";
export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PORT = 47891;

/**
 * Read an environment variable, preferring the new APP_SERVICES_MCP_<suffix>
 * name and falling back to the legacy SPRING_MCP_<suffix> name.
 */
export function getAppEnv(suffix: string): string | undefined {
  for (const name of ["APP_SERVICES_MCP_" + suffix, "SPRING_MCP_" + suffix]) {
    const v = process.env[name];
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return undefined;
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve the state directory:
 *   APP_SERVICES_MCP_STATE_DIR > SPRING_MCP_STATE_DIR >
 *   ~/.app-services-manager-mcp (if it exists) >
 *   ~/.spring-mcp (legacy, only if it exists and the new dir does not) >
 *   ~/.app-services-manager-mcp
 */
export function resolveStateDir(): string {
  const fromEnv = getAppEnv("STATE_DIR");
  if (fromEnv) return fromEnv;
  const home = os.homedir();
  const next = path.join(home, STATE_DIR_NAME);
  if (isDir(next)) return next;
  const legacy = path.join(home, LEGACY_STATE_DIR_NAME);
  if (isDir(legacy)) return legacy;
  return next;
}
