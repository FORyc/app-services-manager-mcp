import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";

export interface ParsedSpringConfig {
  applicationName?: string;
  port?: number;
  managementPort?: number;
  actuatorBasePath?: string;
  profiles: string[];
  profileConfigs: Record<
    string,
    {
      applicationName?: string;
      port?: number;
      managementPort?: number;
      actuatorBasePath?: string;
    }
  >;
}

/**
 * Resolve Spring-style placeholders like "${SERVER_PORT:8081}" or "${PORT:8080}".
 * Checks process.env first, then falls back to the default value after ":".
 */
export function resolvePlaceholder(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const str = String(raw).trim();
  if (!str) return undefined;

  const replaced = str.replace(/\$\{([^}]+)\}/g, (_match, expr: string) => {
    const colonIdx = expr.indexOf(":");
    if (colonIdx === -1) {
      const envVal = process.env[expr.trim()];
      return envVal !== undefined ? envVal : "";
    }
    const varName = expr.slice(0, colonIdx).trim();
    const defaultVal = expr.slice(colonIdx + 1);
    const envVal = process.env[varName];
    return envVal !== undefined && envVal !== "" ? envVal : defaultVal;
  });

  const trimmed = replaced.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parsePort(raw: unknown): number | undefined {
  const resolved = resolvePlaceholder(raw);
  if (!resolved) return undefined;
  const num = Number.parseInt(resolved, 10);
  if (!Number.isFinite(num) || num <= 0 || num > 65535) return undefined;
  return num;
}

export function parsePropertiesContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const eqIdx = line.search(/[=:]/);
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    if (key) {
      result[key] = val;
    }
  }
  return result;
}

function getNested(obj: unknown, dotPath: string): unknown {
  if (!obj || typeof obj !== "object") return undefined;
  const record = obj as Record<string, unknown>;
  if (dotPath in record) return record[dotPath];

  const parts = dotPath.split(".");
  let current: unknown = obj;
  for (let i = 0; i < parts.length; i++) {
    if (!current || typeof current !== "object") return undefined;
    const curObj = current as Record<string, unknown>;
    const remainingKey = parts.slice(i).join(".");
    if (remainingKey in curObj) return curObj[remainingKey];
    current = curObj[parts[i]];
  }
  return current;
}

interface ExtractedFields {
  applicationName?: string;
  port?: number;
  managementPort?: number;
  actuatorBasePath?: string;
}

function extractFromObject(obj: unknown): ExtractedFields {
  const appName = resolvePlaceholder(getNested(obj, "spring.application.name"));
  const port = parsePort(getNested(obj, "server.port"));
  const managementPort = parsePort(getNested(obj, "management.server.port"));
  const actuatorBasePath = resolvePlaceholder(
    getNested(obj, "management.endpoints.web.base-path") ??
      getNested(obj, "management.endpoints.web.basePath")
  );
  return {
    ...(appName ? { applicationName: appName } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(managementPort !== undefined ? { managementPort } : {}),
    ...(actuatorBasePath ? { actuatorBasePath } : {}),
  };
}

export function parseYamlConfig(content: string): {
  base: ExtractedFields;
  docProfiles: Record<string, ExtractedFields>;
} {
  const base: ExtractedFields = {};
  const docProfiles: Record<string, ExtractedFields> = {};

  let docs: YAML.Document[];
  try {
    docs = YAML.parseAllDocuments(content);
  } catch {
    return { base, docProfiles };
  }

  for (const doc of docs) {
    if (doc.errors && doc.errors.length > 0) continue;
    const data = doc.toJSON();
    if (!data || typeof data !== "object") continue;

    const onProfile = resolvePlaceholder(
      getNested(data, "spring.config.activate.on-profile") ??
        getNested(data, "spring.profiles")
    );

    const fields = extractFromObject(data);
    if (onProfile && !onProfile.includes("!") && !onProfile.includes("&")) {
      for (const prof of onProfile.split(",").map((s) => s.trim()).filter(Boolean)) {
        docProfiles[prof] = { ...docProfiles[prof], ...fields };
      }
    } else {
      Object.assign(base, fields);
    }
  }

  return { base, docProfiles };
}

export async function parseSpringResourcesDir(resourcesDir: string): Promise<ParsedSpringConfig> {
  const result: ParsedSpringConfig = {
    profiles: [],
    profileConfigs: {},
  };

  let entries: string[];
  try {
    entries = await fs.readdir(resourcesDir);
  } catch {
    return result;
  }

  const profileSet = new Set<string>();

  // Parse base files first: properties, then yaml, then yml (Spring precedence-friendly)
  const baseCandidates = [
    "bootstrap.properties",
    "bootstrap.yaml",
    "bootstrap.yml",
    "application.properties",
    "application.yaml",
    "application.yml",
  ];

  for (const filename of baseCandidates) {
    if (!entries.includes(filename)) continue;
    const fullPath = path.join(resourcesDir, filename);
    const content = await fs.readFile(fullPath, "utf8").catch(() => "");
    if (!content) continue;

    if (filename.endsWith(".properties")) {
      const props = parsePropertiesContent(content);
      const fields = extractFromObject(props);
      Object.assign(result, fields);
    } else {
      const { base, docProfiles } = parseYamlConfig(content);
      Object.assign(result, base);
      for (const [prof, fields] of Object.entries(docProfiles)) {
        profileSet.add(prof);
        result.profileConfigs[prof] = { ...result.profileConfigs[prof], ...fields };
      }
    }
  }

  // Parse profile-specific files: application-<profile>.(yml|yaml|properties)
  const profileFileRegex = /^(?:application|bootstrap)-([a-zA-Z0-9._-]+)\.(yml|yaml|properties)$/;
  for (const filename of entries) {
    const match = profileFileRegex.exec(filename);
    if (!match) continue;
    const profileName = match[1];
    const ext = match[2];
    profileSet.add(profileName);

    const fullPath = path.join(resourcesDir, filename);
    const content = await fs.readFile(fullPath, "utf8").catch(() => "");
    if (!content) continue;

    if (ext === "properties") {
      const props = parsePropertiesContent(content);
      const fields = extractFromObject(props);
      result.profileConfigs[profileName] = {
        ...result.profileConfigs[profileName],
        ...fields,
      };
    } else {
      const { base } = parseYamlConfig(content);
      result.profileConfigs[profileName] = {
        ...result.profileConfigs[profileName],
        ...base,
      };
    }
  }

  result.profiles = Array.from(profileSet).sort();
  return result;
}
