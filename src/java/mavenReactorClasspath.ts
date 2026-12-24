import { DOMParser, onErrorStopParsing, type Element } from "@xmldom/xmldom";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolvePomPath } from "../discovery/mavenPlugin.js";
import { SCAN_MAX_MODULES } from "../discovery/scanLimits.js";

export async function readPom(file: string): Promise<Element | undefined> {
  try {
    const xml = await fs.readFile(file, "utf8");
    if (/<!DOCTYPE\b/i.test(xml)) return;
    const root = new DOMParser({ onError: onErrorStopParsing }).parseFromString(xml, "application/xml").documentElement;
    if (root?.localName === "project") return root;
  } catch {
    // 无法确认坐标时保留 Maven 的解析结果。
  }
}

function child(node: Element | undefined, name: string) {
  return node && Array.from(node.children).find(element => element.localName === name);
}

function value(node: Element | undefined, name: string) {
  return child(node, name)?.textContent?.trim();
}

function groupId(pom: Element | undefined) {
  return value(pom, "groupId") ?? value(child(pom, "parent"), "groupId");
}

export async function preferReactorClasses(entries: string[], root: string, moduleDir: string, localRepo?: string) {
  const realRoot = await fs.realpath(root).catch(() => undefined);
  if (!realRoot) return entries;
  async function isProjectFile(file: string) {
    const actual = await fs.realpath(file).catch(() => undefined);
    return actual !== undefined && path.relative(realRoot!, actual) === path.relative(root, file);
  }
  const poms = new Map<string, Element>();
  const pending = [path.resolve(root, "pom.xml")];
  const visited = new Set<string>();
  while (pending.length && visited.size < SCAN_MAX_MODULES) {
    const file = pending.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    if (!(await isProjectFile(file))) continue;
    const pom = await readPom(file);
    if (!pom) continue;
    poms.set(file, pom);
    for (const module of Array.from(child(pom, "modules")?.children ?? [])) {
      const rel = module.textContent?.trim();
      if (module.localName !== "module" || !rel || path.isAbsolute(rel)) continue;
      const target = resolvePomPath(path.dirname(file), rel);
      const fromRoot = path.relative(root, target);
      if (fromRoot.split(path.sep)[0] === ".." || path.isAbsolute(fromRoot)) continue;
      pending.push(target);
    }
  }
  if (!poms.has(path.resolve(moduleDir, "pom.xml"))) return entries;

  function revision(file: string, pom: Element, seen = new Set<string>()): string | undefined {
    const own = value(child(pom, "properties"), "revision");
    if (own || seen.has(file)) return own;
    seen.add(file);
    const parent = child(pom, "parent");
    const rel = value(parent, "relativePath") ?? "../pom.xml";
    if (!parent || !rel) return;
    const parentFile = resolvePomPath(path.dirname(file), rel);
    const model = poms.get(parentFile);
    if (!model || value(model, "artifactId") !== value(parent, "artifactId") || groupId(model) !== value(parent, "groupId")) return;
    const inherited = revision(parentFile, model, seen);
    const expand = (v?: string) => v?.replace("${revision}", inherited ?? "${revision}");
    const parentVersion = value(model, "version") ?? value(child(model, "parent"), "version");
    if (expand(parentVersion) === expand(value(parent, "version"))) return inherited;
  }

  const replacements = new Map<string, string>();
  const repo = localRepo ?? path.join(os.homedir(), ".m2", "repository");
  for (const [file, pom] of poms) {
    const packaging = value(pom, "packaging") ?? "jar";
    if (packaging !== "jar") continue;
    const group = groupId(pom);
    const artifact = value(pom, "artifactId");
    const rawVersion = value(pom, "version") ?? value(child(pom, "parent"), "version");
    const version = rawVersion?.includes("${revision}")
      ? rawVersion.replace("${revision}", revision(file, pom) ?? "${revision}") : rawVersion;
    if (!group || !artifact || !version || ![...group.split("."), artifact, version].every(part => /^[\w-][\w.-]*$/.test(part))) continue;
    const name = `${artifact}-${version}.jar`;
    const suffix = path.join(...group.split("."), artifact, version, name);
    const target = path.join(path.dirname(file), "target");
    const classes = path.join(target, "classes");
    for (const entry of entries) {
      if (path.basename(entry) !== name) continue;
      if (path.normalize(entry) !== path.join(target, name) && path.relative(repo, entry) !== suffix) {
        if (localRepo || !path.normalize(entry).endsWith(path.sep + suffix)) continue;
        // 未显式指定仓库时，核对旁边的 POM，避免把 net.org.demo 错认成 org.demo。
        const adjacent = await readPom(entry.slice(0, -4) + ".pom");
        if (groupId(adjacent) !== group || value(adjacent, "artifactId") !== artifact ||
          (value(adjacent, "version") ?? value(child(adjacent, "parent"), "version")) !== version) continue;
      }
      if (await isProjectFile(classes) && (await fs.readdir(classes).catch(() => [])).length) replacements.set(entry, classes);
    }
  }
  return entries.map(entry => replacements.get(entry) ?? entry);
}
