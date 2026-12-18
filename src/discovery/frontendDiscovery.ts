import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import type {
  DiscoveredService,
  FrontendFramework,
  PackageManager,
} from "../types.js";
import { extractFrontendRequirement } from "../runtime/envManager.js";

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "target",
  ".next",
  ".nuxt",
  ".output",
  ".svelte-kit",
  "coverage",
  "out",
  ".idea",
  ".vscode",
]);

const RUNNABLE_SCRIPT_PRIORITY = ["dev", "serve", "start", "preview"];

const FRAMEWORK_DEFAULT_PORTS: Record<FrontendFramework, number> = {
  vite: 5173,
  nextjs: 3000,
  nuxt: 3000,
  "vue-cli": 8080,
  cra: 3000,
  angular: 4200,
  webpack: 8080,
  astro: 4321,
  sveltekit: 5173,
  "node-web": 3000,
  frontend: 3000,
};

const FRONTEND_CONFIG_FILES = [
  "vite.config.ts",
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.mts",
  "next.config.js",
  "next.config.mjs",
  "next.config.ts",
  "nuxt.config.ts",
  "nuxt.config.js",
  "vue.config.js",
  "angular.json",
  "webpack.config.js",
  "webpack.config.ts",
  "astro.config.mjs",
  "astro.config.ts",
  "svelte.config.js",
  "index.html",
];

interface PackageJsonShape {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
  packageManager?: string;
  engines?: { node?: string };
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readPackageJson(dir: string): Promise<PackageJsonShape | null> {
  try {
    const raw = await fs.readFile(path.join(dir, "package.json"), "utf8");
    const parsed = JSON.parse(raw) as PackageJsonShape;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function detectFramework(pkg: PackageJsonShape, hasConfigFile: (name: string) => boolean): FrontendFramework | null {
  const deps = {
    ...(pkg.dependencies ?? {}),
    ...(pkg.devDependencies ?? {}),
  };
  const allScripts = Object.values(pkg.scripts ?? {}).join(" ").toLowerCase();

  if ("next" in deps || hasConfigFile("next.config.js") || hasConfigFile("next.config.mjs") || hasConfigFile("next.config.ts") || /\bnext\s+dev\b/.test(allScripts)) {
    return "nextjs";
  }
  if ("nuxt" in deps || "nuxt3" in deps || hasConfigFile("nuxt.config.ts") || hasConfigFile("nuxt.config.js")) {
    return "nuxt";
  }
  if ("@sveltejs/kit" in deps || hasConfigFile("svelte.config.js")) {
    return "sveltekit";
  }
  if ("astro" in deps || hasConfigFile("astro.config.mjs") || hasConfigFile("astro.config.ts")) {
    return "astro";
  }
  if ("@angular/core" in deps || hasConfigFile("angular.json")) {
    return "angular";
  }
  if ("vite" in deps || hasConfigFile("vite.config.ts") || hasConfigFile("vite.config.js") || hasConfigFile("vite.config.mjs") || /\bvite\b/.test(allScripts)) {
    return "vite";
  }
  if ("@vue/cli-service" in deps || hasConfigFile("vue.config.js")) {
    return "vue-cli";
  }
  if ("react-scripts" in deps) {
    return "cra";
  }
  if ("webpack-dev-server" in deps || "webpack" in deps || hasConfigFile("webpack.config.js") || hasConfigFile("webpack.config.ts")) {
    return "webpack";
  }
  if ("react" in deps || "vue" in deps || "svelte" in deps || "solid-js" in deps || hasConfigFile("index.html")) {
    return "frontend";
  }
  return null;
}

async function inferPort(
  moduleDir: string,
  scriptBody: string,
  framework: FrontendFramework
): Promise<number> {
  // 1. CLI flags in script: --port 5174, --port=5174, -p 3001, PORT=3002
  const scriptMatch =
    /(?:--port(?:=|\s+)|-p\s+)(\d{2,5})/i.exec(scriptBody) ??
    /\b(?:VITE_)?PORT=(\d{2,5})/i.exec(scriptBody);
  if (scriptMatch) {
    const p = Number.parseInt(scriptMatch[1], 10);
    if (p > 0 && p <= 65535) return p;
  }

  // 2. vite.config.* server.port
  for (const vf of ["vite.config.ts", "vite.config.js", "vite.config.mjs", "vite.config.mts"]) {
    const vp = path.join(moduleDir, vf);
    if (await fileExists(vp)) {
      try {
        const text = await fs.readFile(vp, "utf8");
        const m = /server\s*:\s*\{[\s\S]*?port\s*:\s*(\d{2,5})/m.exec(text);
        if (m) {
          const p = Number.parseInt(m[1], 10);
          if (p > 0 && p <= 65535) return p;
        }
      } catch {
        // ignore
      }
    }
  }

  // 3. .env.local / .env PORT or VITE_PORT
  for (const ef of [".env.local", ".env.development.local", ".env.development", ".env"]) {
    const ep = path.join(moduleDir, ef);
    if (await fileExists(ep)) {
      try {
        const text = await fs.readFile(ep, "utf8");
        const m = /^(?:VITE_)?PORT\s*=\s*['"]?(\d{2,5})['"]?/m.exec(text);
        if (m) {
          const p = Number.parseInt(m[1], 10);
          if (p > 0 && p <= 65535) return p;
        }
      } catch {
        // ignore
      }
    }
  }

  return FRAMEWORK_DEFAULT_PORTS[framework] ?? 3000;
}

async function expandWorkspaceGlobs(projectRoot: string, patterns: string[]): Promise<string[]> {
  const dirs: string[] = [];
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!pattern || pattern.startsWith("!")) continue;
    if (pattern.endsWith("/*")) {
      const parentRel = pattern.slice(0, -2);
      const parentAbs = path.join(projectRoot, parentRel);
      try {
        const entries = await fs.readdir(parentAbs, { withFileTypes: true });
        for (const e of entries) {
          if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) {
            dirs.push(path.join(parentAbs, e.name));
          }
        }
      } catch {
        // ignore
      }
    } else if (!pattern.includes("*")) {
      const abs = path.join(projectRoot, pattern);
      if (await fileExists(path.join(abs, "package.json"))) {
        dirs.push(abs);
      }
    }
  }
  return dirs;
}

async function collectCandidateDirs(projectRoot: string): Promise<string[]> {
  const candidates = new Set<string>();
  const rootPkg = await readPackageJson(projectRoot);
  if (rootPkg) {
    candidates.add(projectRoot);
  }

  // 1. pnpm-workspace.yaml
  const pnpmWsPath = path.join(projectRoot, "pnpm-workspace.yaml");
  if (await fileExists(pnpmWsPath)) {
    try {
      const parsed = YAML.parse(await fs.readFile(pnpmWsPath, "utf8")) as { packages?: string[] } | null;
      if (Array.isArray(parsed?.packages)) {
        for (const d of await expandWorkspaceGlobs(projectRoot, parsed.packages)) {
          candidates.add(d);
        }
      }
    } catch {
      // ignore
    }
  }

  // 2. package.json#workspaces
  if (rootPkg?.workspaces) {
    const patterns = Array.isArray(rootPkg.workspaces)
      ? rootPkg.workspaces
      : Array.isArray(rootPkg.workspaces.packages)
        ? rootPkg.workspaces.packages
        : [];
    for (const d of await expandWorkspaceGlobs(projectRoot, patterns)) {
      candidates.add(d);
    }
  }

  // 3. Common frontend subdirs + 1-level scan for mixed full-stack repos
  const topEntries = await fs.readdir(projectRoot, { withFileTypes: true }).catch(() => []);
  for (const e of topEntries) {
    if (!e.isDirectory() || SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
    const sub = path.join(projectRoot, e.name);
    if (await fileExists(path.join(sub, "package.json"))) {
      candidates.add(sub);
    }
    if (["apps", "packages", "frontend", "web", "clients"].includes(e.name.toLowerCase())) {
      const nested = await fs.readdir(sub, { withFileTypes: true }).catch(() => []);
      for (const n of nested) {
        if (!n.isDirectory() || SKIP_DIRS.has(n.name) || n.name.startsWith(".")) continue;
        const nDir = path.join(sub, n.name);
        if (await fileExists(path.join(nDir, "package.json"))) {
          candidates.add(nDir);
        }
      }
    }
  }

  return Array.from(candidates);
}

function deriveServiceName(
  projectRoot: string,
  moduleDir: string,
  pkgName?: string
): string {
  const rel = path.relative(projectRoot, moduleDir).replace(/\\/g, "/");
  if (pkgName && pkgName.trim()) {
    // Strip npm scope e.g. @mall/admin-web -> admin-web
    const stripped = pkgName.trim().replace(/^@[^/]+\//, "");
    if (stripped) return stripped;
  }
  return rel ? path.basename(moduleDir) : path.basename(projectRoot);
}

export async function discoverFrontendServices(projectRootInput: string): Promise<DiscoveredService[]> {
  const projectRoot = path.resolve(projectRootInput);
  const candidateDirs = await collectCandidateDirs(projectRoot);
  if (candidateDirs.length === 0) return [];

  const hasWorkspaceSubApps = candidateDirs.length > 1;
  const discovered: DiscoveredService[] = [];
  const usedNames = new Set<string>();

  for (const dir of candidateDirs) {
    const pkg = await readPackageJson(dir);
    if (!pkg || !pkg.scripts || typeof pkg.scripts !== "object") continue;

    // If this is a monorepo root with workspaces and sub-apps, skip the root package.json
    // unless it directly has a frontend framework dependency.
    const isRoot = path.resolve(dir) === projectRoot;
    const runnableScripts = Object.keys(pkg.scripts).filter((s) =>
      RUNNABLE_SCRIPT_PRIORITY.includes(s) || /^dev[:_-]/.test(s) || /^start[:_-]/.test(s)
    );
    if (runnableScripts.length === 0) continue;

    const existingConfigs = new Set<string>();
    await Promise.all(
      FRONTEND_CONFIG_FILES.map(async (f) => {
        if (await fileExists(path.join(dir, f))) existingConfigs.add(f);
      })
    );

    const detectedFw = detectFramework(pkg, (f) => existingConfigs.has(f));
    if (isRoot && hasWorkspaceSubApps && pkg.workspaces && !detectedFw) {
      continue;
    }

    // Require either a frontend framework indicator OR a clear dev/serve/start script in a non-Java module
    const isJavaRoot =
      (await fileExists(path.join(dir, "pom.xml"))) ||
      (await fileExists(path.join(dir, "build.gradle"))) ||
      (await fileExists(path.join(dir, "build.gradle.kts")));

    if (!detectedFw) {
      if (isJavaRoot) continue;
      // Only treat as node-web if it has dev/serve/start and not purely a CLI/library
      const hasPrimary = runnableScripts.some((s) => s === "dev" || s === "serve" || s === "start");
      if (!hasPrimary) continue;
    }

    const framework: FrontendFramework = detectedFw ?? "node-web";
    const defaultScript =
      RUNNABLE_SCRIPT_PRIORITY.find((s) => runnableScripts.includes(s)) ?? runnableScripts[0];
    const scriptBody = pkg.scripts[defaultScript] ?? "";
    const port = await inferPort(dir, scriptBody, framework);
    const req = await extractFrontendRequirement(projectRoot, dir);

    let name = deriveServiceName(projectRoot, dir, pkg.name);
    if (usedNames.has(name)) {
      const relSlug = path.relative(projectRoot, dir).replace(/[\\/]+/g, "-");
      name = relSlug || `${name}-web`;
    }
    usedNames.add(name);

    const relPath = path.relative(projectRoot, dir).replace(/\\/g, "/") || ".";
    const pm: PackageManager = req.packageManager;

    discovered.push({
      name,
      kind: "frontend",
      projectRoot,
      modulePath: relPath,
      moduleDir: dir,
      buildTool: pm,
      port,
      actuatorBasePath: "/",
      profiles: runnableScripts,
      defaultProfile: defaultScript,
      framework,
      packageManager: pm,
      scripts: runnableScripts,
      defaultScript,
      requiredNodeVersion: req.requiredNodeVersion,
      hasNodeModules: req.hasNodeModules,
      configSource: "scan",
    });
  }

  return discovered.sort((a, b) => a.name.localeCompare(b.name));
}
