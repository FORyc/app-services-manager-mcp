import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, afterEach } from "vitest";
import { resolveStateDir, getAppEnv } from "../src/runtime/appPaths.js";
import { getDefaultStateDir } from "../src/daemon/server.js";
import { loadProjectConfig } from "../src/discovery/projectConfig.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "APP_SERVICES_MCP_STATE_DIR",
  "SPRING_MCP_STATE_DIR",
  "APP_SERVICES_MCP_DAEMON_PORT",
  "SPRING_MCP_DAEMON_PORT",
];

function saveEnv(): void {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Rebrand to app-services-manager-mcp & backward compatibility", () => {
  it("uses renamed package, MCP server, Tauri product and CLI bin names", async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, "package.json"), "utf8"));
    expect(pkg.name).toBe("app-services-manager-mcp");
    expect(pkg.bin["app-services-manager-mcp"]).toBe("dist/cli.js");
    expect(pkg.bin["asm-mcp"]).toBe("dist/cli.js");
    for (const kw of ["mcp", "service-manager", "multi-language", "agent", "ai", "microservices", "spring-boot", "frontend", "desktop"]) {
      expect(pkg.keywords).toContain(kw);
    }
    const desktopPkg = JSON.parse(await fs.readFile(path.join(repoRoot, "desktop", "package.json"), "utf8"));
    expect(desktopPkg.name).toBe("app-services-manager-mcp-desktop");
    const tauri = JSON.parse(await fs.readFile(path.join(repoRoot, "desktop", "src-tauri", "tauri.conf.json"), "utf8"));
    expect(tauri.productName).toBe("App Services Manager MCP");
    expect(tauri.identifier).toBe("com.appservices.manager.mcp");
    const mcpSrc = await fs.readFile(path.join(repoRoot, "src", "mcp", "server.ts"), "utf8");
    expect(mcpSrc).toContain('name: "app-services-manager-mcp"');
  });

  it("resolves state dir with new env > legacy env > new dir > legacy dir fallback", async () => {
    saveEnv();
    const home = await makeTempDir("asm-home-");
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.APP_SERVICES_MCP_STATE_DIR;
    delete process.env.SPRING_MCP_STATE_DIR;

    // Fresh install: new directory name
    expect(resolveStateDir()).toBe(path.join(home, ".app-services-manager-mcp"));

    // Upgrade: only legacy dir exists -> keep using it
    await fs.mkdir(path.join(home, ".spring-mcp"));
    expect(resolveStateDir()).toBe(path.join(home, ".spring-mcp"));
    expect(getDefaultStateDir()).toBe(path.join(home, ".spring-mcp"));

    // New dir exists -> prefer it
    await fs.mkdir(path.join(home, ".app-services-manager-mcp"));
    expect(resolveStateDir()).toBe(path.join(home, ".app-services-manager-mcp"));

    // Legacy env var
    process.env.SPRING_MCP_STATE_DIR = path.join(home, "legacy-env");
    expect(resolveStateDir()).toBe(path.join(home, "legacy-env"));

    // New env var wins over legacy env var
    process.env.APP_SERVICES_MCP_STATE_DIR = path.join(home, "new-env");
    expect(resolveStateDir()).toBe(path.join(home, "new-env"));
  });

  it("reads APP_SERVICES_MCP_* env vars before legacy SPRING_MCP_* ones", () => {
    saveEnv();
    delete process.env.APP_SERVICES_MCP_DAEMON_PORT;
    process.env.SPRING_MCP_DAEMON_PORT = "48001";
    expect(getAppEnv("DAEMON_PORT")).toBe("48001");
    process.env.APP_SERVICES_MCP_DAEMON_PORT = "48002";
    expect(getAppEnv("DAEMON_PORT")).toBe("48002");
  });

  it("loads .app-services-mcp.yaml first and falls back to legacy .spring-mcp.yaml", async () => {
    const legacyOnly = await makeTempDir("asm-cfg-legacy-");
    await fs.writeFile(
      path.join(legacyOnly, ".spring-mcp.yaml"),
      "services:\n  legacy-svc:\n    port: 18081\n"
    );
    const legacyCfg = await loadProjectConfig(legacyOnly);
    expect(legacyCfg.configPath).toBe(path.join(legacyOnly, ".spring-mcp.yaml"));
    expect(legacyCfg.services.get("legacy-svc")?.port).toBe(18081);

    const both = await makeTempDir("asm-cfg-both-");
    await fs.writeFile(path.join(both, ".spring-mcp.yaml"), "services:\n  legacy-svc:\n    port: 18081\n");
    await fs.writeFile(path.join(both, ".app-services-mcp.yaml"), "services:\n  new-svc:\n    port: 18082\n");
    const newCfg = await loadProjectConfig(both);
    expect(newCfg.configPath).toBe(path.join(both, ".app-services-mcp.yaml"));
    expect(newCfg.services.has("new-svc")).toBe(true);
    expect(newCfg.services.has("legacy-svc")).toBe(false);
  });
});
