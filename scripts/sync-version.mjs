#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const rootPkgPath = path.join(repoRoot, "package.json");
const desktopPkgPath = path.join(repoRoot, "desktop", "package.json");
const tauriConfPath = path.join(repoRoot, "desktop", "src-tauri", "tauri.conf.json");
const cargoTomlPath = path.join(repoRoot, "desktop", "src-tauri", "Cargo.toml");
const daemonServerPath = path.join(repoRoot, "src", "daemon", "server.ts");
const mcpServerPath = path.join(repoRoot, "src", "mcp", "server.ts");
const appVersionPath = path.join(repoRoot, "src", "runtime", "appVersion.ts");

function bumpSemver(current, kind) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(current.trim());
  if (!m) throw new Error(`Invalid current semver: ${current}`);
  let major = Number(m[1]);
  let minor = Number(m[2]);
  let patch = Number(m[3]);
  if (kind === "major") {
    major += 1;
    minor = 0;
    patch = 0;
  } else if (kind === "minor") {
    minor += 1;
    patch = 0;
  } else if (kind === "patch") {
    patch += 1;
  }
  return `${major}.${minor}.${patch}`;
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function writeJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + "\n", "utf8");
}

const rootPkg = readJson(rootPkgPath);
const arg = process.argv[2]?.trim();

let targetVersion = rootPkg.version;
if (arg) {
  if (arg === "major" || arg === "minor" || arg === "patch") {
    targetVersion = bumpSemver(rootPkg.version, arg);
  } else if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(arg.replace(/^v/, ""))) {
    targetVersion = arg.replace(/^v/, "");
  } else {
    console.error(`Usage: node scripts/sync-version.mjs [major|minor|patch|X.Y.Z]`);
    process.exit(1);
  }
}

// 1. package.json
rootPkg.version = targetVersion;
writeJson(rootPkgPath, rootPkg);

// 2. desktop/package.json
if (fs.existsSync(desktopPkgPath)) {
  const dPkg = readJson(desktopPkgPath);
  dPkg.version = targetVersion;
  writeJson(desktopPkgPath, dPkg);
}

// 3. desktop/src-tauri/tauri.conf.json
if (fs.existsSync(tauriConfPath)) {
  const tConf = readJson(tauriConfPath);
  tConf.version = targetVersion;
  writeJson(tauriConfPath, tConf);
}

// 4. desktop/src-tauri/Cargo.toml
if (fs.existsSync(cargoTomlPath)) {
  const cargo = fs.readFileSync(cargoTomlPath, "utf8");
  const updatedCargo = cargo.replace(
    /(\[package\][\s\S]*?^version\s*=\s*")[^"]+(")/m,
    `$1${targetVersion}$2`
  );
  fs.writeFileSync(cargoTomlPath, updatedCargo, "utf8");
}

// 5. src/daemon/server.ts & src/mcp/server.ts
if (fs.existsSync(daemonServerPath)) {
  const s = fs.readFileSync(daemonServerPath, "utf8");
  fs.writeFileSync(
    daemonServerPath,
    s.replace(/(export const DAEMON_VERSION = ")[^"]+(";)/, `$1${targetVersion}$2`),
    "utf8"
  );
}
if (fs.existsSync(mcpServerPath)) {
  const m = fs.readFileSync(mcpServerPath, "utf8");
  fs.writeFileSync(
    mcpServerPath,
    m.replace(/(name: "app-services-manager-mcp",\s*\n\s*version: ")[^"]+(")/, `$1${targetVersion}$2`),
    "utf8"
  );
}

// 6. src/runtime/appVersion.ts fallback (built-in plugins import APP_VERSION)
if (fs.existsSync(appVersionPath)) {
  const a = fs.readFileSync(appVersionPath, "utf8");
  fs.writeFileSync(
    appVersionPath,
    a.replace(/(export const FALLBACK_APP_VERSION = ")[^"]+(";)/, `$1${targetVersion}$2`),
    "utf8"
  );
}

console.log(`Synced version ${targetVersion} across package.json, desktop/package.json, tauri.conf.json, Cargo.toml, server constants, and built-in plugin version source.`);
