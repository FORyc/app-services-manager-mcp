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

  it("sends Authorization Bearer from settings.json githubToken and never returns the raw token", async () => {
    const stateDir = await makeTempDir("spring-mcp-ver-token-");
    const secret = "ghp_unit_test_secret_token_do_not_leak";
    await fs.writeFile(
      path.join(stateDir, "settings.json"),
      JSON.stringify({ githubToken: secret, updateRepo: "acme/private-app" }, null, 2) + "\n",
      "utf8"
    );
    const prev = {
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      APP_SERVICES_MCP_GITHUB_TOKEN: process.env.APP_SERVICES_MCP_GITHUB_TOKEN,
      SPRING_MCP_GITHUB_TOKEN: process.env.SPRING_MCP_GITHUB_TOKEN,
    };
    delete process.env.GITHUB_TOKEN;
    delete process.env.APP_SERVICES_MCP_GITHUB_TOKEN;
    delete process.env.SPRING_MCP_GITHUB_TOKEN;
    try {
      const vm = new VersionManager({ stateDir, currentVersion: "0.3.4" });
      let authHeader: string | undefined;
      const mockFetch = (async (_url: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        authHeader = headers.get("authorization") ?? undefined;
        return new Response(
          JSON.stringify({ tag_name: "v0.4.0", html_url: "https://github.com/acme/private-app/releases/tag/v0.4.0" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as unknown as typeof fetch;
      const info = await vm.getVersionInfo({ forceCheck: true, fetchImpl: mockFetch });
      expect(authHeader).toBe(`Bearer ${secret}`);
      expect(info.hasToken).toBe(true);
      expect(info.updateAvailable).toBe(true);
      expect(JSON.stringify(info)).not.toContain(secret);

      const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: true });
      daemons.push(daemon);
      const st = await daemon.start();
      const settingsRes = await fetch(`http://127.0.0.1:${st.port}/api/settings`);
      const settingsJson = (await settingsRes.json()) as Record<string, unknown>;
      expect(settingsJson.hasGithubToken).toBe(true);
      expect(JSON.stringify(settingsJson)).not.toContain(secret);

      const tokenRes = await fetch(`http://127.0.0.1:${st.port}/api/version/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: null }),
      });
      expect(tokenRes.status).toBe(200);
      const tokenJson = (await tokenRes.json()) as { hasToken: boolean; version: { hasToken: boolean } };
      expect(tokenJson.hasToken).toBe(false);
      expect(tokenJson.version.hasToken).toBe(false);
      expect(JSON.stringify(tokenJson)).not.toContain(secret);
      const onDisk = JSON.parse(await fs.readFile(path.join(stateDir, "settings.json"), "utf8")) as Record<
        string,
        unknown
      >;
      expect(onDisk.githubToken).toBeUndefined();
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("prefers settings.json token over APP_SERVICES_MCP_GITHUB_TOKEN over GITHUB_TOKEN", async () => {
    const stateDir = await makeTempDir("spring-mcp-ver-token-prio-");
    const prev = {
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      APP_SERVICES_MCP_GITHUB_TOKEN: process.env.APP_SERVICES_MCP_GITHUB_TOKEN,
      SPRING_MCP_GITHUB_TOKEN: process.env.SPRING_MCP_GITHUB_TOKEN,
    };
    process.env.GITHUB_TOKEN = "token_from_github_token";
    process.env.APP_SERVICES_MCP_GITHUB_TOKEN = "token_from_app_env";
    delete process.env.SPRING_MCP_GITHUB_TOKEN;
    try {
      const captured: string[] = [];
      const mockFetch = (async (_url: string, init?: RequestInit) => {
        captured.push(new Headers(init?.headers).get("authorization") ?? "");
        return new Response(JSON.stringify({ tag_name: "v0.3.4" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const envOnly = new VersionManager({ stateDir, currentVersion: "0.3.4" });
      await envOnly.getVersionInfo({ forceCheck: true, fetchImpl: mockFetch });
      expect(captured[0]).toBe("Bearer token_from_app_env");

      await envOnly.setGithubToken("token_from_settings");
      await envOnly.getVersionInfo({ forceCheck: true, fetchImpl: mockFetch });
      expect(captured[1]).toBe("Bearer token_from_settings");
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("exposes GET /api/version on Daemon", async () => {
    const stateDir = await makeTempDir("spring-mcp-ver-api-");
    const daemon = new DaemonServer({ port: 0, stateDir, writeStateFile: false, persistProjects: true });
    daemons.push(daemon);
    const st = await daemon.start();

    const res = await fetch(`http://127.0.0.1:${st.port}/api/version`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      currentVersion: string;
      platform: string;
      arch: string;
      hasToken: boolean;
    };
    expect(json.currentVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(json.platform).toBe(process.platform);
    expect(json.arch).toBe(process.arch);
    expect(typeof json.hasToken).toBe("boolean");
    expect(JSON.stringify(json).toLowerCase()).not.toContain("ghp_");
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

    const appVersionSrc = await fs.readFile(path.join(repoRoot, "src/runtime/appVersion.ts"), "utf8");
    expect(appVersionSrc).toContain(`FALLBACK_APP_VERSION = "${rootPkg.version}"`);
    for (const pluginFile of ["javaPlugin.ts", "frontendPlugin.ts", "javaDevtoolsPlugin.ts"]) {
      const src = await fs.readFile(path.join(repoRoot, "src/plugins/builtins", pluginFile), "utf8");
      expect(src).toContain("version: APP_VERSION");
      expect(src).not.toMatch(/version:\s*"0\.2\.0"/);
    }
    expect(tauriConf.bundle.windows.wix.upgradeCode).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
    expect(tauriConf.bundle.windows.nsis.installMode).toBe("currentUser");
    expect(tauriConf.bundle.windows.nsis.installerHooks).toContain("installer-hooks.nsh");
    await fs.access(path.join(repoRoot, "desktop/src-tauri/windows/installer-hooks.nsh"));
    await fs.access(path.join(repoRoot, "desktop/src-tauri/windows/preinstall.ps1"));
    const hooks = await fs.readFile(
      path.join(repoRoot, "desktop/src-tauri/windows/installer-hooks.nsh"),
      "utf8"
    );
    expect(hooks).toContain("NSIS_HOOK_PREINSTALL");
    const preinstall = await fs.readFile(
      path.join(repoRoot, "desktop/src-tauri/windows/preinstall.ps1"),
      "utf8"
    );
    expect(preinstall).toContain("/api/shutdown");
    expect(preinstall).not.toMatch(/Remove-Item.*\.app-services-manager-mcp/);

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
