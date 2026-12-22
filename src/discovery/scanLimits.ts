/** Shared early-stop limits for project discovery walks. */

export const SCAN_MAX_DEPTH = 8;
export const SCAN_SOURCE_MAX_DEPTH = 12;
export const SCAN_MAX_FILES = 2500;
export const SCAN_MAX_MODULES = 200;
export const SCAN_FINGERPRINT_MAX_FILES = 800;

export const SCAN_SKIP_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".idea",
  ".vscode",
  "node_modules",
  "dist",
  "build",
  "target",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  ".output",
  ".svelte-kit",
  ".venv",
  "venv",
  "env",
  "__pycache__",
  ".tox",
  "vendor",
  ".mvn",
  ".gradle",
]);
