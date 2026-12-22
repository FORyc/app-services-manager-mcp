import fs from "node:fs/promises";
import path from "node:path";

export type IdeaConfigSource = "idea-shared" | "idea-workspace";

export interface IdeaRunConfig {
  name: string;
  type: "SpringBootApplicationConfigurationType" | "Application";
  mainClass?: string;
  moduleName?: string;
  activeProfiles?: string;
  vmParameters: string[];
  programParameters: string[];
  portOverride?: number;
  workingDirectory?: string;
  env: Record<string, string>;
  source: IdeaConfigSource;
  /** IDEA ALTERNATIVE_JRE_PATH (macros preserved until moduleDir is known). */
  alternativeJrePath?: string;
  /** IDEA SHORTEN_COMMAND_LINE (e.g. MANIFEST / NONE / CLASSPATH_FILE / ARGS_FILE). */
  shortenCommandLine?: string;
}

/**
 * Named IDEA JDKs such as "1.8" or "jbr-17" are not filesystem paths.
 * Real homes contain a separator, are absolute, or use IDEA macros.
 */
export function looksLikeJreHomePath(raw: string | undefined): boolean {
  if (!raw || !raw.trim()) return false;
  const trimmed = raw.trim();
  return /\$[A-Z_]+\$/.test(trimmed) || /[\\/]/.test(trimmed) || path.isAbsolute(trimmed);
}

export function unescapeXml(str: string): string {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Tokenize a command-line argument string (e.g. VM_PARAMETERS or PROGRAM_PARAMETERS),
 * preserving quoted segments while stripping outer quotes.
 */
export function tokenizeArgs(input: string | undefined): string[] {
  if (!input || !input.trim()) return [];
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      // Only escape quotes or backslashes, keep Windows paths like D:\foo intact
      const next = input[i + 1];
      if (next === '"' || next === "'" || next === "\\") {
        escaping = true;
        continue;
      }
      current += ch;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }

  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function parseAttributes(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const regex = /([A-Za-z0-9_:-]+)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(attrStr)) !== null) {
    attrs[m[1]] = unescapeXml(m[2]);
  }
  return attrs;
}

function extractPortFromArgs(vmArgs: string[], progArgs: string[]): number | undefined {
  for (const arg of vmArgs) {
    const m = /^-Dserver\.port=(\d+)$/.exec(arg);
    if (m) {
      const p = Number.parseInt(m[1], 10);
      if (p > 0 && p <= 65535) return p;
    }
  }
  for (let i = 0; i < progArgs.length; i++) {
    const arg = progArgs[i];
    const m = /^--server\.port=(\d+)$/.exec(arg);
    if (m) {
      const p = Number.parseInt(m[1], 10);
      if (p > 0 && p <= 65535) return p;
    }
    if (arg === "--server.port" && progArgs[i + 1]) {
      const p = Number.parseInt(progArgs[i + 1], 10);
      if (p > 0 && p <= 65535) return p;
    }
  }
  return undefined;
}

function extractProfileFromArgs(vmArgs: string[], progArgs: string[]): string | undefined {
  for (const arg of vmArgs) {
    const m = /^-Dspring\.profiles\.active=(.+)$/.exec(arg);
    if (m && m[1].trim()) return m[1].trim();
  }
  for (let i = 0; i < progArgs.length; i++) {
    const arg = progArgs[i];
    const m = /^--spring\.profiles\.active=(.+)$/.exec(arg);
    if (m && m[1].trim()) return m[1].trim();
    if (arg === "--spring.profiles.active" && progArgs[i + 1]) {
      return progArgs[i + 1].trim();
    }
  }
  return undefined;
}

export function expandIdeaMacros(
  rawPath: string | undefined,
  projectRoot: string,
  moduleDir?: string
): string | undefined {
  if (!rawPath || !rawPath.trim()) return undefined;
  let cleaned = rawPath.trim().replace(/^file:\/\//, "");
  // Keep $MODULE_DIR$ if moduleDir not yet resolved, else expand it
  cleaned = cleaned.replace(/\$PROJECT_DIR\$/g, projectRoot);
  if (moduleDir) {
    cleaned = cleaned.replace(/\$MODULE_DIR\$/g, moduleDir);
  }
  if (cleaned.includes("$MODULE_DIR$")) {
    return cleaned;
  }
  return path.resolve(projectRoot, cleaned);
}

export function parseIdeaRunConfigsFromXml(
  xml: string,
  projectRoot: string,
  source: IdeaConfigSource
): IdeaRunConfig[] {
  const configs: IdeaRunConfig[] = [];
  const configRegex = /<configuration\b([^>]*)>([\s\S]*?)<\/configuration>/g;
  let match: RegExpExecArray | null;

  while ((match = configRegex.exec(xml)) !== null) {
    const attrs = parseAttributes(match[1]);
    const body = match[2];

    if (attrs.default === "true" || attrs.temporary === "true") continue;
    const type = attrs.type;
    if (type !== "SpringBootApplicationConfigurationType" && type !== "Application") {
      continue;
    }

    const name = attrs.name?.trim();
    if (!name) continue;

    // Parse <option name="..." value="..." />
    const options: Record<string, string> = {};
    const optRegex = /<option\b([^>]*?)\/>/g;
    let optMatch: RegExpExecArray | null;
    while ((optMatch = optRegex.exec(body)) !== null) {
      const optAttrs = parseAttributes(optMatch[1]);
      if (optAttrs.name && optAttrs.value !== undefined) {
        options[optAttrs.name] = optAttrs.value;
      }
    }

    // Parse <module name="..." />
    const modMatch = /<module\b([^>]*?)\/>/.exec(body);
    const moduleName = modMatch ? parseAttributes(modMatch[1]).name?.trim() : undefined;

    // Parse <envs><env name="..." value="..." /></envs>
    const env: Record<string, string> = {};
    const envsBlock = /<envs>([\s\S]*?)<\/envs>/.exec(body);
    if (envsBlock) {
      const envRegex = /<env\b([^>]*?)\/>/g;
      let envMatch: RegExpExecArray | null;
      while ((envMatch = envRegex.exec(envsBlock[1])) !== null) {
        const envAttrs = parseAttributes(envMatch[1]);
        if (envAttrs.name && envAttrs.value !== undefined) {
          env[envAttrs.name] = envAttrs.value;
        }
      }
    }

    const mainClass =
      options["SPRING_BOOT_MAIN_CLASS"]?.trim() ||
      options["MAIN_CLASS_NAME"]?.trim() ||
      undefined;

    const vmParameters = tokenizeArgs(options["VM_PARAMETERS"]);
    const programParameters = tokenizeArgs(options["PROGRAM_PARAMETERS"]);
    const activeProfiles =
      options["ACTIVE_PROFILES"]?.trim() ||
      extractProfileFromArgs(vmParameters, programParameters) ||
      undefined;
    const portOverride = extractPortFromArgs(vmParameters, programParameters);
    const workingDirectory = expandIdeaMacros(options["WORKING_DIRECTORY"], projectRoot);

    const altEnabled = options["ALTERNATIVE_JRE_PATH_ENABLED"]?.trim().toLowerCase();
    const rawAltJre = options["ALTERNATIVE_JRE_PATH"]?.trim();
    const alternativeJrePath =
      altEnabled === "false" || altEnabled === "0" || !looksLikeJreHomePath(rawAltJre)
        ? undefined
        : rawAltJre;

    let shortenCommandLine = options["SHORTEN_COMMAND_LINE"]?.trim() || undefined;
    if (!shortenCommandLine) {
      const shortenMatch = /<shortenClasspath\b([^>]*?)\/>/.exec(body);
      if (shortenMatch) {
        shortenCommandLine = parseAttributes(shortenMatch[1]).name?.trim() || undefined;
      }
    }

    configs.push({
      name,
      type,
      mainClass,
      moduleName,
      activeProfiles,
      vmParameters,
      programParameters,
      portOverride,
      workingDirectory,
      env,
      source,
      alternativeJrePath,
      shortenCommandLine,
    });
  }

  return configs;
}

/**
 * Slice `<component name="RunManager">...</component>` from a workspace.xml document.
 * Callers should parse only this fragment so the rest of a multi-MB file is never
 * turned into a full configuration object tree.
 */
export function extractRunManagerXmlFragment(xml: string): string | undefined {
  const startRe = /<component\b(?=[^>]*\bname="RunManager")[^>]*\/?>/;
  const match = startRe.exec(xml);
  if (!match) return undefined;
  const openTag = match[0];
  const start = match.index;
  if (/\/>\s*$/.test(openTag)) return openTag;
  const endTag = "</component>";
  const end = xml.indexOf(endTag, start + openTag.length);
  if (end < 0) return undefined;
  return xml.slice(start, end + endTag.length);
}

/**
 * Load IntelliJ IDEA Run Configurations from:
 * 1. .run/*.xml / .run/*.run.xml (IntelliJ IDEA 2020+ "Store as project file", highest priority)
 * 2. .idea/runConfigurations/*.xml (legacy shared run configurations)
 * 3. .idea/workspace.xml (<component name="RunManager">)
 */
export async function loadIdeaRunConfigs(projectRoot: string): Promise<IdeaRunConfig[]> {
  const resolvedRoot = path.resolve(projectRoot);
  const ideaDir = path.join(resolvedRoot, ".idea");
  const byName = new Map<string, IdeaRunConfig>();

  // 1. Shared .run/*.xml and .idea/runConfigurations/*.xml (higher priority than workspace.xml)
  const sharedDirs = [
    path.join(resolvedRoot, ".run"),
    path.join(ideaDir, "runConfigurations"),
  ];
  for (const sharedDir of sharedDirs) {
    try {
      const files = (await fs.readdir(sharedDir)).filter((f) => f.endsWith(".xml")).sort();
      for (const file of files) {
        const content = await fs.readFile(path.join(sharedDir, file), "utf8").catch(() => "");
        if (!content) continue;
        for (const cfg of parseIdeaRunConfigsFromXml(content, resolvedRoot, "idea-shared")) {
          if (!byName.has(cfg.name)) {
            byName.set(cfg.name, cfg);
          }
        }
      }
    } catch {
      // directory not present
    }
  }

  // 2. .idea/workspace.xml — parse only the RunManager component fragment
  const workspaceXmlPath = path.join(ideaDir, "workspace.xml");
  try {
    const content = await fs.readFile(workspaceXmlPath, "utf8");
    const fragment = extractRunManagerXmlFragment(content);
    if (fragment) {
      for (const cfg of parseIdeaRunConfigsFromXml(fragment, resolvedRoot, "idea-workspace")) {
        if (!byName.has(cfg.name)) {
          byName.set(cfg.name, cfg);
        }
      }
    }
  } catch {
    // no workspace.xml
  }

  return Array.from(byName.values());
}
