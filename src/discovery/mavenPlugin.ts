import fs from "node:fs/promises";
import path from "node:path";

/**
 * True when a POM declares spring-boot-maven-plugin in <plugin> (including pluginManagement).
 * Comments are stripped first so commented-out plugins do not count.
 */
export function pomDeclaresSpringBootMavenPlugin(xml: string): boolean {
  const clean = xml.replace(/<!--[\s\S]*?-->/g, "");
  const pluginRegex = /<plugin\b[\s\S]*?<\/plugin>/g;
  let match: RegExpExecArray | null;
  while ((match = pluginRegex.exec(clean)) !== null) {
    if (/<artifactId>\s*spring-boot-maven-plugin\s*<\/artifactId>/.test(match[0])) {
      return true;
    }
  }
  return false;
}

/**
 * Maven default relativePath is ../pom.xml.
 * Empty / self-closing <relativePath/> means "look in the repository, not the filesystem".
 */
export function parseMavenParentRelativePath(xml: string): string | undefined {
  const clean = xml.replace(/<!--[\s\S]*?-->/g, "");
  const parent = /<parent>([\s\S]*?)<\/parent>/.exec(clean);
  if (!parent) return undefined;
  if (/<relativePath\s*\/>/.test(parent[1])) return undefined;
  const rp = /<relativePath\b[^>]*>([\s\S]*?)<\/relativePath>/.exec(parent[1]);
  if (!rp) return "../pom.xml";
  const val = rp[1].trim();
  return val || undefined;
}

async function readIfExists(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function resolveParentPomPath(currentDir: string, relativePath: string): string {
  const resolved = path.resolve(currentDir, relativePath);
  if (resolved.toLowerCase().endsWith(".xml")) return resolved;
  return path.join(resolved, "pom.xml");
}

function isInsideOrEqual(root: string, dir: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(dir));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Walk the module POM, filesystem parent POMs (via <relativePath>), and aggregator
 * POMs up to projectRoot looking for spring-boot-maven-plugin.
 */
export async function moduleOrParentHasSpringBootMavenPlugin(
  moduleDir: string,
  projectRoot: string,
  maxHops = 8
): Promise<boolean> {
  const visited = new Set<string>();
  const root = path.resolve(projectRoot);
  let currentDir = path.resolve(moduleDir);

  for (let hop = 0; hop < maxHops; hop++) {
    const pomPath = path.join(currentDir, "pom.xml");
    const key = path.resolve(pomPath);
    if (visited.has(key)) break;
    visited.add(key);

    const xml = await readIfExists(pomPath);
    if (xml && pomDeclaresSpringBootMavenPlugin(xml)) return true;

    const rel = xml ? parseMavenParentRelativePath(xml) : undefined;
    if (rel) {
      const parentPom = resolveParentPomPath(currentDir, rel);
      const parentKey = path.resolve(parentPom);
      if (!visited.has(parentKey)) {
        const parentXml = await readIfExists(parentPom);
        if (parentXml) {
          currentDir = path.dirname(parentPom);
          continue;
        }
      }
    }

    if (path.resolve(currentDir) === root) break;
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) break;
    if (!isInsideOrEqual(root, parentDir) && path.resolve(parentDir) !== root) break;
    currentDir = parentDir;
  }

  return false;
}
