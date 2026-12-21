// Copies dist/ into desktop/src-tauri/bundled-dist for Tauri packaging.
// Maps onto resource path "dist/" (not "../../dist" → "_up_/_up_/dist") and
// drops TypeScript declarations / source maps that are unused at runtime.
import fs from "node:fs";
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

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  try {
    const dest = prepareDesktopResources();
    console.log(`[prepare-desktop-resources] copied runtime dist -> ${path.relative(root, dest)}`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
