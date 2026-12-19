import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import type { ProjectConfigFile, ServiceConfigOverride } from "../types.js";

export interface NormalizedProjectConfig {
  services: Map<string, ServiceConfigOverride & { name: string }>;
  groups: Record<string, string[]>;
  configPath?: string;
}

export const CONFIG_FILENAMES = [
  ".app-services-mcp.yaml",
  ".app-services-mcp.yml",
  ".spring-mcp.yaml",
  ".spring-mcp.yml",
];

export async function loadProjectConfig(projectRoot: string): Promise<NormalizedProjectConfig> {
  const normalized: NormalizedProjectConfig = {
    services: new Map(),
    groups: {},
  };

  for (const filename of CONFIG_FILENAMES) {
    const fullPath = path.join(projectRoot, filename);
    let content: string;
    try {
      content = await fs.readFile(fullPath, "utf8");
    } catch {
      continue;
    }

    const parsed = YAML.parse(content) as ProjectConfigFile | null;
    if (!parsed || typeof parsed !== "object") {
      normalized.configPath = fullPath;
      return normalized;
    }

    if (parsed.services) {
      if (Array.isArray(parsed.services)) {
        for (const svc of parsed.services) {
          if (svc && typeof svc.name === "string" && svc.name.trim()) {
            normalized.services.set(svc.name.trim(), { ...svc, name: svc.name.trim() });
          }
        }
      } else if (typeof parsed.services === "object") {
        for (const [key, svc] of Object.entries(parsed.services)) {
          if (!svc || typeof svc !== "object") continue;
          const name = (svc.name ?? key).trim();
          if (name) {
            normalized.services.set(name, { ...svc, name });
          }
        }
      }
    }

    if (parsed.groups && typeof parsed.groups === "object") {
      for (const [groupName, members] of Object.entries(parsed.groups)) {
        if (Array.isArray(members)) {
          normalized.groups[groupName] = members.map((m) => String(m));
        }
      }
    }

    normalized.configPath = fullPath;
    return normalized;
  }

  return normalized;
}
