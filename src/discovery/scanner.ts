import fs from "node:fs/promises";
import path from "node:path";
import type { BuildTool, DiscoveredService } from "../types.js";
import { parseSpringResourcesDir, type ParsedSpringConfig } from "./configParser.js";
import { loadProjectConfig } from "./projectConfig.js";
import { expandIdeaMacros, loadIdeaRunConfigs, type IdeaRunConfig } from "./ideaConfig.js";
import { defaultLanguageRegistry, type LanguageAdapterRegistry } from "../languages/registry.js";
import { extractJavaRequirement } from "../runtime/envManager.js";
import { SCAN_MAX_FILES, SCAN_MAX_MODULES, SCAN_SOURCE_MAX_DEPTH } from "./scanLimits.js";

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function toPosixRelative(from: string, to: string): string {
  const rel = path.relative(from, to);
  if (!rel || rel === "") return ".";
  return rel.split(path.sep).join("/");
}

/**
 * Parse <modules><module>...</module></modules> and <artifactId> from pom.xml.
 */
function parsePomXml(content: string): {
  artifactId?: string;
  modules: string[];
  hasSpringBoot: boolean;
} {
  // Strip XML comments first
  const clean = content.replace(/<!--[\s\S]*?-->/g, "");

  // Extract modules
  const modules: string[] = [];
  const modulesBlockRegex = /<modules>([\s\S]*?)<\/modules>/g;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = modulesBlockRegex.exec(clean)) !== null) {
    const modRegex = /<module>\s*([^<]+?)\s*<\/module>/g;
    let modMatch: RegExpExecArray | null;
    while ((modMatch = modRegex.exec(blockMatch[1])) !== null) {
      const m = modMatch[1].trim();
      if (m && !modules.includes(m)) {
        modules.push(m);
      }
    }
  }

  // Extract module's own <artifactId> (ignore <parent>...</parent>)
  const withoutParent = clean.replace(/<parent>[\s\S]*?<\/parent>/g, "");
  const withoutDeps = withoutParent
    .replace(/<dependencies>[\s\S]*?<\/dependencies>/g, "")
    .replace(/<build>[\s\S]*?<\/build>/g, "");
  const artifactMatch = /<artifactId>\s*([^<]+?)\s*<\/artifactId>/.exec(withoutDeps);
  const artifactId = artifactMatch?.[1]?.trim();

  const hasSpringBoot =
    clean.includes("spring-boot-maven-plugin") ||
    clean.includes("spring-boot-starter-parent") ||
    clean.includes("spring-boot-starter-web") ||
    clean.includes("spring-boot-starter-webflux");

  return { artifactId, modules, hasSpringBoot };
}

/**
 * Parse include(...) entries from settings.gradle or settings.gradle.kts.
 */
function parseGradleSettings(content: string): string[] {
  const modules: string[] = [];
  // Remove single-line and multi-line comments
  const clean = content
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");

  const includeRegex = /include\s*\(?([^\n)]+)\)?/g;
  let match: RegExpExecArray | null;
  while ((match = includeRegex.exec(clean)) !== null) {
    const argsStr = match[1];
    const stringLiteralRegex = /["']([^"']+)["']/g;
    let litMatch: RegExpExecArray | null;
    while ((litMatch = stringLiteralRegex.exec(argsStr)) !== null) {
      const raw = litMatch[1].trim();
      // Convert ":services:order-service" -> "services/order-service"
      const relPath = raw.replace(/^:+/, "").replace(/:/g, "/");
      if (relPath && !modules.includes(relPath)) {
        modules.push(relPath);
      }
    }
  }
  return modules;
}

async function hasGradleSpringBoot(moduleDir: string): Promise<boolean> {
  for (const name of ["build.gradle", "build.gradle.kts"]) {
    const p = path.join(moduleDir, name);
    try {
      const content = await fs.readFile(p, "utf8");
      if (
        content.includes("org.springframework.boot") ||
        content.includes("spring-boot-starter")
      ) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

const MAIN_CLASS_HEURISTIC_RANK: Array<{ suffix: string; rank: number }> = [
  { suffix: "Application.java", rank: 0 },
  { suffix: "Application.kt", rank: 0 },
  { suffix: "Bootstrap.java", rank: 1 },
  { suffix: "Bootstrap.kt", rank: 1 },
  { suffix: "Main.java", rank: 2 },
  { suffix: "Main.kt", rank: 2 },
  { suffix: "Starter.java", rank: 3 },
  { suffix: "Starter.kt", rank: 3 },
];

function mainClassHeuristicRank(fileName: string): number | undefined {
  for (const { suffix, rank } of MAIN_CLASS_HEURISTIC_RANK) {
    if (fileName.endsWith(suffix)) return rank;
  }
  return undefined;
}

function fqnFromSpringSource(content: string, fileName: string): string | undefined {
  if (!content.includes("@SpringBootApplication")) return undefined;
  const pkgMatch = /^\s*package\s+([a-zA-Z0-9_.]+)/m.exec(content);
  const classMatch = /(?:class|object)\s+([A-Za-z0-9_]+)/.exec(content);
  const className = classMatch?.[1] ?? path.basename(fileName, path.extname(fileName));
  return pkgMatch?.[1] ? `${pkgMatch[1]}.${className}` : className;
}

interface SourceFileHit {
  fullPath: string;
  name: string;
  depth: number;
}

function compareSourceHits(a: SourceFileHit, b: SourceFileHit): number {
  if (a.depth !== b.depth) return a.depth - b.depth;
  const ra = mainClassHeuristicRank(a.name) ?? 9;
  const rb = mainClassHeuristicRank(b.name) ?? 9;
  if (ra !== rb) return ra - rb;
  return a.name.localeCompare(b.name);
}

/**
 * Search src/main/java and src/main/kotlin for @SpringBootApplication.
 * Prefers conventional names (*Application / *Bootstrap / *Main / *Starter) and
 * shallower paths so large business trees are not fully read.
 */
export async function findSpringBootMainClass(moduleDir: string): Promise<string | undefined> {
  const sourceRoots = [
    path.join(moduleDir, "src", "main", "java"),
    path.join(moduleDir, "src", "main", "kotlin"),
  ];

  async function collect(srcRoot: string): Promise<{ heuristic: SourceFileHit[]; others: SourceFileHit[] }> {
    const heuristic: SourceFileHit[] = [];
    const others: SourceFileHit[] = [];
    const queue: Array<{ dir: string; depth: number }> = [{ dir: srcRoot, depth: 0 }];

    while (queue.length > 0) {
      if (heuristic.length + others.length >= SCAN_MAX_FILES) break;
      const { dir, depth } = queue.shift()!;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (heuristic.length + others.length >= SCAN_MAX_FILES) break;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth < SCAN_SOURCE_MAX_DEPTH) queue.push({ dir: fullPath, depth: depth + 1 });
        } else if (entry.isFile() && (entry.name.endsWith(".java") || entry.name.endsWith(".kt"))) {
          const hit = { fullPath, name: entry.name, depth };
          if (mainClassHeuristicRank(entry.name) !== undefined) heuristic.push(hit);
          else others.push(hit);
        }
      }
    }
    return { heuristic, others };
  }

  async function readIfSpringBoot(hit: SourceFileHit): Promise<string | undefined> {
    const content = await fs.readFile(hit.fullPath, "utf8").catch(() => "");
    return fqnFromSpringSource(content, hit.name);
  }

  for (const srcRoot of sourceRoots) {
    const { heuristic, others } = await collect(srcRoot);
    heuristic.sort(compareSourceHits);
    for (const hit of heuristic) {
      const found = await readIfSpringBoot(hit);
      if (found) return found;
    }
    others.sort(compareSourceHits);
    for (const hit of others) {
      const found = await readIfSpringBoot(hit);
      if (found) return found;
    }
  }
  return undefined;
}

function ideaConfigMatchesCandidate(
  cfg: IdeaRunConfig,
  candidate: CandidateModule,
  projectRoot: string
): boolean {
  if (cfg.moduleName) {
    const folder = path.basename(candidate.moduleDir);
    const modulePath = toPosixRelative(projectRoot, candidate.moduleDir);
    const mod = cfg.moduleName;
    if (
      folder === mod ||
      candidate.artifactId === mod ||
      modulePath === mod ||
      mod.endsWith(`.${folder}`) ||
      mod.endsWith(`/${folder}`)
    ) {
      return true;
    }
  }
  if (cfg.workingDirectory && !cfg.workingDirectory.includes("$MODULE_DIR$")) {
    const resolvedWd = path.resolve(cfg.workingDirectory);
    if (resolvedWd === path.resolve(candidate.moduleDir)) return true;
  }
  return false;
}

async function ideaMainClassFileExists(
  candidate: Pick<CandidateModule, "moduleDir">,
  mainClass: string,
  requireSpring = false
): Promise<boolean> {
  const rel = mainClass.replace(/\./g, path.sep);
  for (const src of [
    path.join("src", "main", "java"),
    path.join("src", "main", "kotlin"),
  ]) {
    for (const ext of [".java", ".kt"]) {
      const source = path.join(candidate.moduleDir, src, `${rel}${ext}`);
      if (await fileExists(source)) {
        if (!requireSpring) return true;
        if (/@SpringBootApplication\b|\bSpringApplication\s*\.\s*run\s*\(/.test(await fs.readFile(source, "utf8"))) return true;
      }
    }
  }
  return false;
}

/**
 * If an IDEA Run Configuration already provides mainClass for this module,
 * reuse it and skip walking / reading source files.
 */
async function pickIdeaMainClassForModule(
  candidate: CandidateModule,
  ideaConfigs: IdeaRunConfig[],
  projectRoot: string
): Promise<string | undefined> {
  for (const cfg of ideaConfigs) {
    if (!cfg.mainClass) continue;
    if (ideaConfigMatchesCandidate(cfg, candidate, projectRoot) &&
        (cfg.type !== "Application" || await ideaMainClassFileExists(candidate, cfg.mainClass, true))) {
      return cfg.mainClass;
    }
  }
  for (const cfg of ideaConfigs) {
    if (!cfg.mainClass) continue;
    if (await ideaMainClassFileExists(candidate, cfg.mainClass, cfg.type === "Application")) {
      return cfg.mainClass;
    }
  }
  return undefined;
}

interface CandidateModule {
  moduleDir: string;
  buildTool: BuildTool;
  artifactId?: string;
  hasSpringBootBuildMarker: boolean;
}

async function collectMavenModules(
  dir: string,
  visited: Set<string>,
  out: CandidateModule[]
): Promise<void> {
  const resolved = path.resolve(dir);
  if (visited.has(resolved)) return;
  if (visited.size >= SCAN_MAX_MODULES) return;
  visited.add(resolved);

  const pomPath = path.join(resolved, "pom.xml");
  let content: string;
  try {
    content = await fs.readFile(pomPath, "utf8");
  } catch {
    return;
  }

  const parsed = parsePomXml(content);
  if (parsed.modules.length > 0) {
    for (const mod of parsed.modules) {
      await collectMavenModules(path.join(resolved, mod), visited, out);
    }
  }

  // Always check this dir itself too (could be a single-module app or a parent that also has src)
  out.push({
    moduleDir: resolved,
    buildTool: "maven",
    artifactId: parsed.artifactId,
    hasSpringBootBuildMarker: parsed.hasSpringBoot,
  });
}

async function collectGradleModules(
  projectRoot: string,
  out: CandidateModule[]
): Promise<void> {
  const resolvedRoot = path.resolve(projectRoot);
  const visited = new Set<string>();

  for (const settingsName of ["settings.gradle", "settings.gradle.kts"]) {
    const settingsPath = path.join(resolvedRoot, settingsName);
    try {
      const content = await fs.readFile(settingsPath, "utf8");
      const subModules = parseGradleSettings(content);
      for (const rel of subModules) {
        const modDir = path.resolve(resolvedRoot, rel);
        if (visited.has(modDir)) continue;
        visited.add(modDir);
        const hasSb = await hasGradleSpringBoot(modDir);
        out.push({
          moduleDir: modDir,
          buildTool: "gradle",
          artifactId: path.basename(modDir),
          hasSpringBootBuildMarker: hasSb,
        });
      }
      break;
    } catch {
      // try next
    }
  }

  // Also check root itself if it has build.gradle(.kts)
  if (!visited.has(resolvedRoot)) {
    const hasBuild =
      (await fileExists(path.join(resolvedRoot, "build.gradle"))) ||
      (await fileExists(path.join(resolvedRoot, "build.gradle.kts")));
    if (hasBuild) {
      const hasSb = await hasGradleSpringBoot(resolvedRoot);
      out.push({
        moduleDir: resolvedRoot,
        buildTool: "gradle",
        artifactId: path.basename(resolvedRoot),
        hasSpringBootBuildMarker: hasSb,
      });
    }
  }
}

/**
 * Discover Java / Spring Boot services (Maven & Gradle + IntelliJ IDEA Run Configurations).
 * Called by the built-in JavaLanguageAdapter.
 */
export async function discoverJavaServices(projectRootInput: string): Promise<DiscoveredService[]> {
  const projectRoot = path.resolve(projectRootInput);
  const candidates: CandidateModule[] = [];

  if (await fileExists(path.join(projectRoot, "pom.xml"))) {
    await collectMavenModules(projectRoot, new Set(), candidates);
  }
  if (
    (await fileExists(path.join(projectRoot, "settings.gradle"))) ||
    (await fileExists(path.join(projectRoot, "settings.gradle.kts"))) ||
    (await fileExists(path.join(projectRoot, "build.gradle"))) ||
    (await fileExists(path.join(projectRoot, "build.gradle.kts")))
  ) {
    await collectGradleModules(projectRoot, candidates);
  }

  const discoveredByKey = new Map<string, DiscoveredService>();
  const autoDiscoveredByModulePath = new Map<string, DiscoveredService>();
  const springConfigByModuleDir = new Map<string, ParsedSpringConfig>();
  const ideaConfigs = await loadIdeaRunConfigs(projectRoot);

  for (const candidate of candidates) {
    const mainClass =
      (await pickIdeaMainClassForModule(candidate, ideaConfigs, projectRoot)) ??
      (await findSpringBootMainClass(candidate.moduleDir));
    const resourcesDir = path.join(candidate.moduleDir, "src", "main", "resources");
    const hasResources = await fileExists(resourcesDir);

    // Must have @SpringBootApplication OR (Spring Boot build marker + src/main/resources with app config)
    const springConfig: ParsedSpringConfig = hasResources
      ? await parseSpringResourcesDir(resourcesDir)
      : { profiles: [], profileConfigs: {} };

    // Also inspect optional <moduleDir>/config directory (Spring Boot external config dir)
    const externalConfigDir = path.join(candidate.moduleDir, "config");
    if (await fileExists(externalConfigDir)) {
      const extCfg = await parseSpringResourcesDir(externalConfigDir);
      if (extCfg.applicationName) springConfig.applicationName = extCfg.applicationName;
      if (extCfg.port !== undefined) springConfig.port = extCfg.port;
      if (extCfg.managementPort !== undefined) springConfig.managementPort = extCfg.managementPort;
      if (extCfg.actuatorBasePath) springConfig.actuatorBasePath = extCfg.actuatorBasePath;
      for (const p of extCfg.profiles) {
        if (!springConfig.profiles.includes(p)) springConfig.profiles.push(p);
      }
      for (const [p, pc] of Object.entries(extCfg.profileConfigs)) {
        springConfig.profileConfigs[p] = { ...(springConfig.profileConfigs[p] ?? {}), ...pc };
      }
      springConfig.profiles.sort();
    }

    const hasAppConfig =
      springConfig.applicationName !== undefined ||
      springConfig.port !== undefined ||
      springConfig.profiles.length > 0;

    if (!mainClass && !(candidate.hasSpringBootBuildMarker && hasAppConfig)) {
      continue;
    }

    const modulePath = toPosixRelative(projectRoot, candidate.moduleDir);
    const fallbackName =
      candidate.artifactId ||
      (modulePath === "." ? path.basename(projectRoot) : path.basename(candidate.moduleDir));
    const name = springConfig.applicationName || fallbackName;

    const javaReq = await extractJavaRequirement(projectRoot, candidate.moduleDir);
    const service: DiscoveredService = {
      name,
      kind: "spring-boot",
      requiredJavaVersion: javaReq.requiredJavaVersion,
      projectRoot,
      modulePath,
      moduleDir: candidate.moduleDir,
      buildTool: candidate.buildTool,
      port: springConfig.port ?? 8080,
      managementPort: springConfig.managementPort,
      actuatorBasePath: springConfig.actuatorBasePath ?? "/actuator",
      profiles: springConfig.profiles,
      mainClass,
      configSource: "scan",
    };

    discoveredByKey.set(name, service);
    autoDiscoveredByModulePath.set(modulePath, service);
    springConfigByModuleDir.set(candidate.moduleDir, springConfig);
  }

  // Apply IntelliJ IDEA Run Configurations (.idea/runConfigurations/*.xml & .idea/workspace.xml)
  // IDEA run configs take priority over default application.yml/.properties values.
  if (ideaConfigs.length > 0) {
    const baseScanned = Array.from(discoveredByKey.values());
    const claimedBaseServices = new Set<DiscoveredService>();

    const matchIdeaToService = (cfg: IdeaRunConfig): DiscoveredService | undefined => {
      if (cfg.mainClass) {
        const exact = baseScanned.find((s) => s.mainClass === cfg.mainClass);
        if (exact) return exact;
        const simple = cfg.mainClass.split(".").pop();
        if (simple) {
          const bySimple = baseScanned.filter(
            (s) => s.mainClass && s.mainClass.endsWith(`.${simple}`)
          );
          if (bySimple.length === 1) return bySimple[0];
        }
      }
      if (cfg.moduleName) {
        const mod = cfg.moduleName;
        const byMod = baseScanned.find((s) => {
          const folder = path.basename(s.moduleDir);
          return (
            folder === mod ||
            s.name === mod ||
            s.modulePath === mod ||
            mod.endsWith(`.${folder}`) ||
            mod.endsWith(`/${folder}`)
          );
        });
        if (byMod) return byMod;
      }
      if (cfg.workingDirectory && !cfg.workingDirectory.includes("$MODULE_DIR$")) {
        const resolvedWd = path.resolve(cfg.workingDirectory);
        const byWd = baseScanned.find((s) => path.resolve(s.moduleDir) === resolvedWd);
        if (byWd) return byWd;
      }
      return undefined;
    };

    const applyIdeaToService = (target: DiscoveredService, cfg: IdeaRunConfig): void => {
      const springCfg = springConfigByModuleDir.get(target.moduleDir);
      target.configSource = "idea";
      target.ideaConfigName = cfg.name;
      if (cfg.mainClass && !target.mainClass) {
        target.mainClass = cfg.mainClass;
      }

      // Resolve active profiles from IDEA ACTIVE_PROFILES / VM / program args / SPRING_PROFILES_ACTIVE env
      const resolvedProfilesStr =
        cfg.activeProfiles ?? cfg.env.SPRING_PROFILES_ACTIVE ?? target.defaultProfile;
      if (resolvedProfilesStr) {
        target.defaultProfile = resolvedProfilesStr;
        const activeList = resolvedProfilesStr
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        for (const p of activeList) {
          if (!target.profiles.includes(p)) {
            target.profiles = [...target.profiles, p].sort();
          }
          // Apply application-<profile>.yml/.yaml/.properties overrides in profile order
          const profCfg = springCfg?.profileConfigs[p];
          if (profCfg) {
            if (profCfg.port !== undefined) target.port = profCfg.port;
            if (profCfg.managementPort !== undefined) target.managementPort = profCfg.managementPort;
            if (profCfg.actuatorBasePath) target.actuatorBasePath = profCfg.actuatorBasePath;
          }
        }
      }

      // Explicit port overrides take highest precedence: SERVER_PORT env, then -Dserver.port / --server.port
      if (cfg.env.SERVER_PORT) {
        const envPort = Number.parseInt(cfg.env.SERVER_PORT.trim(), 10);
        if (Number.isFinite(envPort) && envPort > 0 && envPort <= 65535) {
          target.port = envPort;
        }
      }
      if (cfg.portOverride !== undefined) {
        target.port = cfg.portOverride;
      }

      if (cfg.vmParameters.length > 0) {
        target.jvmArgs = [...cfg.vmParameters];
      }
      if (cfg.programParameters.length > 0) {
        target.programArgs = [...cfg.programParameters];
      }
      if (Object.keys(cfg.env).length > 0) {
        target.env = { ...(target.env ?? {}), ...cfg.env };
      }
      if (cfg.workingDirectory) {
        target.workingDirectory = expandIdeaMacros(
          cfg.workingDirectory,
          projectRoot,
          target.moduleDir
        );
      }
      if (cfg.alternativeJrePath) {
        const resolvedJre = expandIdeaMacros(
          cfg.alternativeJrePath,
          projectRoot,
          target.moduleDir
        );
        if (resolvedJre && !resolvedJre.includes("$MODULE_DIR$")) {
          target.javaHome = resolvedJre;
        }
      }
      if (cfg.shortenCommandLine) {
        target.shortenCommandLine = cfg.shortenCommandLine;
      }
    };

    for (const cfg of ideaConfigs) {
      const matched = matchIdeaToService(cfg);
      if (!matched) continue;
      if (cfg.type === "Application" && (!cfg.mainClass || !await ideaMainClassFileExists(matched, cfg.mainClass, true))) continue;

      if (!claimedBaseServices.has(matched)) {
        claimedBaseServices.add(matched);
        applyIdeaToService(matched, cfg);
      } else {
        // Multiple IDEA run configs for the same module: preserve each as a distinct runnable entry
        let variantName = cfg.name;
        if (discoveredByKey.has(variantName)) {
          variantName = `${matched.name} (${cfg.name})`;
        }
        const baseCfg = springConfigByModuleDir.get(matched.moduleDir);
        const clone: DiscoveredService = {
          ...matched,
          name: variantName,
          port: baseCfg?.port ?? 8080,
          managementPort: baseCfg?.managementPort,
          actuatorBasePath: baseCfg?.actuatorBasePath ?? "/actuator",
          defaultProfile: undefined,
          profiles: [...(baseCfg?.profiles ?? matched.profiles)],
          jvmArgs: undefined,
          programArgs: undefined,
          env: undefined,
          workingDirectory: undefined,
          javaHome: undefined,
          shortenCommandLine: undefined,
        };
        applyIdeaToService(clone, cfg);
        discoveredByKey.set(clone.name, clone);
      }
    }
  }

  return Array.from(discoveredByKey.values());
}

export async function discoverServices(
  projectRootInput: string,
  options?: { registry?: LanguageAdapterRegistry }
): Promise<{
  projectRoot: string;
  services: DiscoveredService[];
  groups: Record<string, string[]>;
  configPath?: string;
}> {
  const projectRoot = path.resolve(projectRootInput);
  const registry = options?.registry ?? defaultLanguageRegistry;
  const adapterServices = await registry.discoverAll({ projectRoot });

  const discoveredByKey = new Map<string, DiscoveredService>();
  const autoDiscoveredByModulePath = new Map<string, DiscoveredService>();
  for (const svc of adapterServices) {
    discoveredByKey.set(svc.name, svc);
    if (!autoDiscoveredByModulePath.has(svc.modulePath)) {
      autoDiscoveredByModulePath.set(svc.modulePath, svc);
    }
  }

  // Merge optional .spring-mcp.yaml overrides and custom declarations
  const projectConfig = await loadProjectConfig(projectRoot);
  for (const [overrideName, override] of projectConfig.services.entries()) {
    const normalizedModPath = override.modulePath
      ? override.modulePath.replace(/\\/g, "/").replace(/^\.\//, "") || "."
      : undefined;

    // Match existing discovered service by name, or by modulePath (only for unclaimed auto-discovered services)
    const matchedByName = discoveredByKey.get(overrideName);
    const matchedByPath =
      !matchedByName && normalizedModPath
        ? autoDiscoveredByModulePath.get(normalizedModPath)
        : undefined;
    const existing = matchedByName ?? matchedByPath;

    if (existing) {
      if (matchedByPath && normalizedModPath) {
        autoDiscoveredByModulePath.delete(normalizedModPath);
      }
      // If renamed via override, update map key
      if (existing.name !== overrideName) {
        discoveredByKey.delete(existing.name);
        existing.name = overrideName;
        discoveredByKey.set(overrideName, existing);
      }
      if (override.port !== undefined) existing.port = override.port;
      if (override.managementPort !== undefined) existing.managementPort = override.managementPort;
      if (override.actuatorBasePath !== undefined)
        existing.actuatorBasePath = override.actuatorBasePath;
      if (override.defaultProfile !== undefined) existing.defaultProfile = override.defaultProfile;
      if (override.programArgs !== undefined) existing.programArgs = override.programArgs;
      if (override.workingDirectory !== undefined) existing.workingDirectory = path.resolve(projectRoot, override.workingDirectory);
      if (override.jvmArgs !== undefined) existing.jvmArgs = override.jvmArgs;
      if (override.env !== undefined) existing.env = override.env;
      if (override.readiness !== undefined) existing.readiness = override.readiness;
      if (override.dependsOn !== undefined) existing.dependsOn = override.dependsOn;
      if (override.command !== undefined) existing.command = override.command;
      if (override.kind !== undefined) existing.kind = override.kind;
      if (override.javaHome !== undefined) existing.javaHome = override.javaHome;
      if (override.nodeHome !== undefined) existing.nodeHome = override.nodeHome;
      if (override.script !== undefined) existing.defaultScript = override.script;
    } else {
      // Custom declared service (e.g. custom command or non-standard layout)
      const modulePath = normalizedModPath ?? ".";
      const moduleDir = path.resolve(projectRoot, modulePath);
      const customService: DiscoveredService = {
        name: overrideName,
        kind: override.kind ?? "spring-boot",
        javaHome: override.javaHome,
        nodeHome: override.nodeHome,
        defaultScript: override.script,
        projectRoot,
        modulePath,
        moduleDir,
        buildTool: override.command ? "custom" : "maven",
        port: override.port ?? 8080,
        managementPort: override.managementPort,
        actuatorBasePath: override.actuatorBasePath ?? "/actuator",
        profiles: override.defaultProfile ? [override.defaultProfile] : [],
        defaultProfile: override.defaultProfile,
        programArgs: override.programArgs,
        workingDirectory: override.workingDirectory && path.resolve(projectRoot, override.workingDirectory),
        jvmArgs: override.jvmArgs,
        env: override.env,
        readiness: override.readiness,
        dependsOn: override.dependsOn,
        command: override.command,
        configSource: "spring-mcp-yaml",
      };
      discoveredByKey.set(overrideName, customService);
    }
  }

  const services = Array.from(discoveredByKey.values()).sort((a, b) =>
    a.name.localeCompare(b.name)
  );

  return {
    projectRoot,
    services,
    groups: projectConfig.groups,
    configPath: projectConfig.configPath,
  };
}
