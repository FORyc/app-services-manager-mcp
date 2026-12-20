// Bundles production-only Node.js dependencies into dist/node_modules so the
// desktop packages (.dmg/.app, NSIS/.msi, .deb/.rpm/.AppImage) can launch the
// bundled dist/cli.js on machines without a separate "npm install".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "dist");
const target = path.join(distDir, "node_modules");

if (!fs.existsSync(path.join(distDir, "cli.js"))) {
  console.error("[bundle-runtime-deps] dist/cli.js not found; run tsc first.");
  process.exit(1);
}

const staging = fs.mkdtempSync(path.join(os.tmpdir(), "spring-mcp-prod-deps-"));
try {
  fs.copyFileSync(path.join(root, "package.json"), path.join(staging, "package.json"));
  fs.copyFileSync(path.join(root, "package-lock.json"), path.join(staging, "package-lock.json"));
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const res = spawnSync(
    npmCmd,
    ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: staging, stdio: "inherit", shell: process.platform === "win32" }
  );
  if (res.status !== 0) {
    // Fall back to copying production deps from the local node_modules if the registry is unreachable.
    console.warn("[bundle-runtime-deps] npm ci --omit=dev failed; falling back to local node_modules copy.");
    const ls = spawnSync(npmCmd, ["ls", "--omit=dev", "--all", "--parseable"], {
      cwd: root,
      encoding: "utf8",
      shell: process.platform === "win32",
    });
    const localNm = path.join(root, "node_modules");
    fs.mkdirSync(path.join(staging, "node_modules"), { recursive: true });
    for (const line of (ls.stdout || "").split(/\r?\n/)) {
      const p = line.trim();
      if (!p.startsWith(localNm + path.sep)) continue;
      const rel = path.relative(localNm, p);
      if (rel.startsWith(".bin")) continue;
      fs.cpSync(p, path.join(staging, "node_modules", rel), { recursive: true, dereference: true });
    }
  }

  const stagedNm = path.join(staging, "node_modules");
  if (!fs.existsSync(path.join(stagedNm, "yaml")) || !fs.existsSync(path.join(stagedNm, "zod"))) {
    console.error("[bundle-runtime-deps] production dependencies could not be resolved.");
    process.exit(1);
  }
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(stagedNm, target, {
    recursive: true,
    dereference: true,
    filter: (src) => path.basename(src) !== ".bin" && path.basename(src) !== ".package-lock.json",
  });
  // Ensure bundled dist/ always has its own package.json with "type": "module"
  // so Node.js 20 (< 22.12, before default ESM syntax detection) can run dist/cli.js
  // inside packaged desktop apps (.msi/.exe/.dmg/.deb/.rpm) without the repo root package.json.
  const rootPkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const distPkgPath = path.join(distDir, "package.json");
  fs.writeFileSync(
    distPkgPath,
    JSON.stringify(
      {
        name: rootPkg.name || "app-services-manager-mcp",
        version: rootPkg.version || "0.3.1",
        private: true,
        type: "module",
        ...(rootPkg.repository ? { repository: rootPkg.repository } : {}),
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  const count = fs.readdirSync(target).filter((n) => !n.startsWith(".")).length;
  console.log(`[bundle-runtime-deps] bundled ${count} production packages into dist/node_modules`);
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
