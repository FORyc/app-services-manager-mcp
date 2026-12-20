import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isWindows } from "../runtime/processTree.js";

export function shouldUseDirectJavaLaunch(opts: {
  buildTool?: string;
  hasSpringBootMavenPlugin: boolean;
  mainClass?: string;
}): boolean {
  return (
    opts.buildTool === "maven" &&
    !opts.hasSpringBootMavenPlugin &&
    Boolean(opts.mainClass?.trim())
  );
}

/**
 * Windows always shortens (CreateProcess 8191-char limit). Elsewhere, follow IDEA
 * SHORTEN_COMMAND_LINE=MANIFEST.
 */
export function shouldUseManifestClasspath(
  shortenCommandLine?: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform === "win32") return true;
  const v = (shortenCommandLine ?? "").trim().toUpperCase();
  return v === "MANIFEST" || v.startsWith("MANIFEST");
}

export function splitClasspath(cp: string): string[] {
  if (!cp || !cp.trim()) return [];
  return cp
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function wrapManifest72(line: string): string {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 72) return line + "\r\n";
  let result = "";
  let offset = 0;
  let first = true;
  while (offset < bytes.length) {
    const budget = first ? 72 : 71;
    let take = Math.min(budget, bytes.length - offset);
    while (take > 1 && offset + take < bytes.length && (bytes[offset + take] & 0xc0) === 0x80) {
      take--;
    }
    const chunk = bytes.subarray(offset, offset + take).toString("utf8");
    result += (first ? "" : " ") + chunk + "\r\n";
    offset += take;
    first = false;
  }
  return result;
}

export function toClassPathUrl(entry: string): string {
  const abs = path.resolve(entry);
  let url = pathToFileURL(abs).href;
  const looksLikeJar = /\.jar$/i.test(abs);
  if (!looksLikeJar && !url.endsWith("/")) url += "/";
  return url;
}

export function buildManifestMf(classpathEntries: string[]): string {
  const urls = classpathEntries.map(toClassPathUrl);
  const headers = [
    "Manifest-Version: 1.0",
    `Class-Path: ${urls.join(" ")}`,
    "Created-By: app-services-manager-mcp",
  ];
  return headers.map(wrapManifest72).join("") + "\r\n";
}

let crcTable: Uint32Array | undefined;

export function crc32(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function buildStoredZip(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, "/"), "utf8");
    const data = entry.content;
    const crc = crc32(data);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(data.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, data);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(data.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);

    offset += 30 + nameBuf.length + data.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

export async function writeManifestClasspathJar(
  classpathEntries: string[],
  destJar: string
): Promise<string> {
  const mf = Buffer.from(buildManifestMf(classpathEntries), "utf8");
  const zip = buildStoredZip([{ name: "META-INF/MANIFEST.MF", content: mf }]);
  await fsp.mkdir(path.dirname(destJar), { recursive: true });
  await fsp.writeFile(destJar, zip);
  return destJar;
}

export function resolveJavaExecutable(opts: { javaBin?: string; javaHome?: string }): string {
  if (opts.javaBin?.trim()) return opts.javaBin.trim();
  const exeNames = isWindows() ? ["java.exe", "java.cmd", "java.bat", "java"] : ["java"];
  if (opts.javaHome?.trim()) {
    for (const name of exeNames) {
      const candidate = path.join(opts.javaHome.trim(), "bin", name);
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        // ignore
      }
    }
    return path.join(opts.javaHome.trim(), "bin", isWindows() ? "java.exe" : "java");
  }
  return isWindows() ? "java.exe" : "java";
}

export function javaLaunchNeedsShell(javaBin: string): boolean {
  return isWindows() && /\.(cmd|bat)$/i.test(javaBin);
}

export function buildDirectJavaLaunchArgs(opts: {
  jvmArgs: string[];
  profile?: string;
  classpathOrJar: string;
  mainClass: string;
  programArgs: string[];
}): string[] {
  const args = [...opts.jvmArgs];
  const profile = opts.profile?.trim();
  if (profile && !args.some((a) => a.startsWith("-Dspring.profiles.active="))) {
    args.push(`-Dspring.profiles.active=${profile}`);
  }
  args.push("-cp", opts.classpathOrJar, opts.mainClass, ...opts.programArgs);
  return args;
}
