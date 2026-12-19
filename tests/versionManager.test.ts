import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, afterEach } from "vitest";
import { compareSemver, VersionManager } from "../src/runtime/versionManager.js";
import { DaemonServer } from "../src/daemon/server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const tempDirs: string[] = [];
const daemons: DaemonServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.stop();
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Software Version & Update Management", () => {
  it("compares SemVer versions including prereleases accurately", () => {
    expect(compareSemver("0.3.0", "0.2.0")).toBeGreaterThan(0);
    expect(compareSemver("0.2.0", "0.3.0")).toBeLessThan(0);
    expect(compareSemver("v0.2.0", "0.2.0")).toBe(0);
    expect(compareSemver("0.2.0", "0.2.0-beta.1")).toBeGreaterThan(0);
    expect(compareSemver("0.2.0-beta.2", "0.2.0-beta.1")).toBeGreaterThan(0);
    expect(compareSemver("1.0.0", "0.9.9")).toBeGreaterThan(0);
  });

  it("checks mocked GitHub Releases, handles offline fallback, and persists configured repo", async () => {
    const stateDir = await makeTempDir("spring-mcp-ver-");
    const vm = new VersionManager({ stateDir, currentVersion: "0.2.0" });

    // No custom repo configured: falls back to the default GitHub repository (offline mock fetch)
    const defaultFetch = (async () =>
      new Response(JSON.stringify({ tag_name: "v0.2.0" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    const initial = await vm.getVersionInfo({ forceCheck: true, fetchImpl: defaultFetch });
    expect(initial.currentVersion).toBe("0.2.0");
    expect(initial.updateRepo).toBe("FORyc/app-services-manager-mcp");
    expect(initial.checkStatus).toBe("ok");
    expect(initial.updateAvailable).toBe(false);

    // Save GitHub repo & check against mocked GitHub Releases API
    await vm.setUpdateRepo("https://github.com/wangxuan/spring-boot-mcp");
    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          tag_name: "v0.3.0",
          html_url: "https://github.com/wangxuan/spring-boot-mcp/releases/tag/v0.3.0",
          body: "## Highlights\n- macOS & Windows installer",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as unknown as typeof fetch;

    const checked = await vm.getVersionInfo({ forceCheck: true, fetchImpl: mockFetch });
    expect(checked.updateRepo).toBe("wangxuan/spring-boot-mcp");
    expect(checked.latestVersion).toBe("0.3.0");
    expect(checked.updateAvailable).toBe(true);
    expect(checked.checkStatus).toBe("ok");
    expect(checked.releaseNotes).toContain("macOS & Windows");

    // Offline graceful fallback
    const offlineFetch = (async () => {
      throw new Error("ENOTFOUND api.github.com");
    }) as unknown as typeof fetch;
    const offline = await vm.getVersionInfo({ forceCheck: true, fetchImpl: offlineFetch });
    expect(offline.checkStatus).toBe("offline");
    expect(offline.updateAvailable).toBe(false);

    // Repo survives reload in a new VersionManager instance
    const vm2 = new VersionManager({ stateDir, currentVersion: "0.2.0" });
    const reloaded = await vm2.getVersionInfo({ forceCheck: true, fetchImpl: mockFetch });
    expect(reloaded.updateRepo).toBe("wangxuan/spring-boot-mcp");
  });

  it("exposes GET /api/version on Daemon", async () => {
    const stateDir = await makeTempDir("spring-mcp-ver-api-");
    const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: true });
    daemons.push(daemon);
    const st = await daemon.start();

    const res = await fetch(`http://127.0.0.1:${st.port}/api/version`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { currentVersion: string; platform: string; arch: string };
    expect(json.currentVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(json.platform).toBe(process.platform);
    expect(json.arch).toBe(process.arch);
  });

  it("keeps versions synchronized across package.json, desktop/package.json, tauri.conf.json, Cargo.toml, and validates desktop icons", async () => {
    const rootPkg = JSON.parse(await fs.readFile(path.join(repoRoot, "package.json"), "utf8"));
    const desktopPkg = JSON.parse(await fs.readFile(path.join(repoRoot, "desktop/package.json"), "utf8"));
    const tauriConf = JSON.parse(
      await fs.readFile(path.join(repoRoot, "desktop/src-tauri/tauri.conf.json"), "utf8")
    );
    const cargoToml = await fs.readFile(path.join(repoRoot, "desktop/src-tauri/Cargo.toml"), "utf8");
    const cargoVer = /^version\s*=\s*"([^"]+)"/m.exec(cargoToml)?.[1];

    expect(desktopPkg.version).toBe(rootPkg.version);
    expect(tauriConf.version).toBe(rootPkg.version);
    expect(cargoVer).toBe(rootPkg.version);

    // Verify PNG & ICO desktop icons exist with valid magic bytes
    const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    for (const icon of ["32x32.png", "128x128.png", "128x128@2x.png", "icon.png"]) {
      const buf = await fs.readFile(path.join(repoRoot, "desktop/src-tauri/icons", icon));
      expect(buf.subarray(0, 8).equals(pngHeader)).toBe(true);
    }
    const ico = await fs.readFile(path.join(repoRoot, "desktop/src-tauri/icons/icon.ico"));
    expect(ico.readUInt16LE(0)).toBe(0);
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBeGreaterThanOrEqual(1);
  });
});
