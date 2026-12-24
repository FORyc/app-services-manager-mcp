// Copies dist/ into desktop/src-tauri/bundled-dist for Tauri packaging.
// Maps onto resource path "dist/" (not "../../dist" → "_up_/_up_/dist") and
// drops TypeScript declarations / source maps that are unused at runtime.
import fs from "node:fs";
import os from "node:os";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function shouldSkipDesktopResource(filePath) {
  const base = path.basename(filePath);
  if (base.endsWith(".d.ts") || base.endsWith(".d.ts.map")) return true;
  if (base.endsWith(".js.map") || base.endsWith(".mjs.map") || base.endsWith(".cjs.map")) return true;
  return false;
}

export function prepareDesktopResources({
  src = process.env.ASM_BUNDLE_SRC || path.join(root, "dist"),
  dest = process.env.ASM_BUNDLE_DEST || path.join(root, "desktop", "src-tauri", "bundled-dist"),
} = {}) {
  if (!fs.existsSync(path.join(src, "cli.js"))) {
    throw new Error("[prepare-desktop-resources] dist/cli.js not found; run tsc first.");
  }

  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, {
    recursive: true,
    dereference: true,
    filter: (p) => {
      try {
        if (fs.statSync(p).isDirectory()) return true;
      } catch {
        return true;
      }
      return !shouldSkipDesktopResource(p);
    },
  });

  if (!fs.existsSync(path.join(dest, "cli.js"))) {
    throw new Error("[prepare-desktop-resources] bundled-dist/cli.js missing after copy.");
  }
  if (fs.existsSync(path.join(dest, "cli.d.ts"))) {
    throw new Error("[prepare-desktop-resources] cli.d.ts must not be packaged.");
  }
  return dest;
}

// 固定官方 Windows x64 发行包和 SHASUMS256.txt 中的摘要。缓存同样需要校验。
function bundleWindowsNode(dest) {
  const version = "v22.24.0";
  const name = `node-${version}-win-x64`;
  const sha256 = "4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366";
  const cache = path.join(root, "desktop/src-tauri/target/asm-node");
  const archive = path.join(cache, name + ".zip");
  fs.mkdirSync(cache, { recursive: true });
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "asm-runtime-"));
  const valid = (file) => fs.existsSync(file) && createHash("sha256").update(fs.readFileSync(file)).digest("hex") === sha256;
  try {
    if (!valid(archive)) {
      const download = path.join(stage, "node.zip");
      execFileSync("curl.exe", ["--fail", "--silent", "--show-error", "--location", "--retry", "2", "--max-time", "180",
        `https://nodejs.org/dist/${version}/${name}.zip`, "--output", download]);
      if (!valid(download)) throw new Error("官方 Node.js 压缩包摘要不匹配");
      fs.copyFileSync(download, archive);
    }
    execFileSync("tar.exe", ["-xf", archive, "-C", stage, name + "/node.exe", name + "/LICENSE"]);
    fs.cpSync(path.join(stage, name), path.join(dest, "asm-runtime"), { recursive: true });
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  try {
    const dest = prepareDesktopResources();
    if (process.platform === "win32") bundleWindowsNode(dest);
    console.log(`[prepare-desktop-resources] copied runtime dist -> ${path.relative(root, dest)}`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
