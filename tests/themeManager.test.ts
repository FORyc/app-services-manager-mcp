import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_THEME_PRESETS, ThemeManager } from "../src/runtime/themeManager.js";
import { DaemonServer } from "../src/daemon/server.js";

const tmpDirs: string[] = [];

async function makeTempDir(prefix = "asm-theme-test-"): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Config-Based Theme / Skin Manager (ThemeManager & Daemon API)", () => {
  it("exposes 4 built-in presets and falls back to dark-default when theme.json does not exist", async () => {
    const stateDir = await makeTempDir();
    const tm = new ThemeManager({ stateDir });

    const presets = tm.getPresets();
    expect(presets.map((p) => p.id)).toEqual([
      "dark-default",
      "light-clean",
      "nord-slate",
      "midnight-emerald",
    ]);
    expect(BUILTIN_THEME_PRESETS).toHaveLength(4);

    const active = await tm.getActiveTheme();
    expect(active.presetId).toBe("dark-default");
    expect(active.colorScheme).toBe("dark");
    expect(tm.getThemePath()).toBe(path.join(stateDir, "theme.json"));
  });

  it("switches presets, updates custom tokens, and persists across ThemeManager restarts", async () => {
    const stateDir = await makeTempDir();

    const tm1 = new ThemeManager({ stateDir });
    const light = await tm1.selectPreset("light-clean");
    expect(light.colorScheme).toBe("light");
    expect(light.colors.bg).toBe("#f3f5f9");

    const updated = await tm1.updateTheme({
      colors: { accent: "#ff5500" },
      typography: { fontSizeBase: 15 },
      shape: { radiusMd: 14 },
      density: "compact",
    });
    expect(updated.colors.accent).toBe("#ff5500");
    expect(updated.typography.fontSizeBase).toBe(15);
    expect(updated.shape.radiusMd).toBe(14);
    expect(updated.density).toBe("compact");

    // Verify theme.json written on disk
    const raw = await fsp.readFile(path.join(stateDir, "theme.json"), "utf8");
    const parsed = JSON.parse(raw);
    expect(parsed.colors.accent).toBe("#ff5500");
    expect(parsed.density).toBe("compact");

    // Reload from fresh ThemeManager instance
    const tm2 = new ThemeManager({ stateDir });
    const reloaded = await tm2.getActiveTheme();
    expect(reloaded.presetId).toBe("light-clean");
    expect(reloaded.colorScheme).toBe("light");
    expect(reloaded.colors.accent).toBe("#ff5500");
    expect(reloaded.typography.fontSizeBase).toBe(15);
    expect(reloaded.shape.radiusMd).toBe(14);
    expect(reloaded.density).toBe("compact");
  });

  it("strictly sanitizes unsafe CSS injection values and clamps out-of-range numbers", async () => {
    const stateDir = await makeTempDir();
    const tm = new ThemeManager({ stateDir });

    const sanitized = await tm.updateTheme({
      colors: {
        bg: "red; background-image: url(https://evil.test/x)",
        accent: "#3366ff",
        panel: "rgba(20, 30, 40, 0.9)",
        text: "expression(alert(1))",
      },
      typography: {
        fontSans: 'Inter; } body { display: none; } <script>',
        fontSizeBase: 999,
      },
      shape: {
        radiusSm: -50,
        radiusMd: 100,
        radiusLg: 12,
      },
      density: "ultra-wide" as unknown as "compact",
      colorScheme: "neon" as unknown as "dark",
    });

    // Unsafe colors fell back to safe defaults; valid hex & rgba accepted
    expect(sanitized.colors.bg).toBe("#0c0e14");
    expect(sanitized.colors.text).toBe("#e6eaf2");
    expect(sanitized.colors.accent).toBe("#3366ff");
    expect(sanitized.colors.panel).toBe("rgba(20, 30, 40, 0.9)");

    // Typography & shape clamped / stripped
    expect(sanitized.typography.fontSans).not.toMatch(/[;{}<>]/);
    expect(sanitized.typography.fontSizeBase).toBe(18);
    expect(sanitized.shape.radiusSm).toBe(0);
    expect(sanitized.shape.radiusMd).toBe(20);
    expect(sanitized.shape.radiusLg).toBe(12);

    // Invalid enums fell back safely
    expect(sanitized.density).toBe("comfortable");
    expect(sanitized.colorScheme).toBe("dark");
  });

  it("supports export/import roundtrip (envelope & plain theme), rejects invalid imports, and resets", async () => {
    const stateDir = await makeTempDir();
    const tm = new ThemeManager({ stateDir });

    await tm.selectPreset("nord-slate");
    await tm.updateTheme({ colors: { accent: "#88c0d0" }, density: "spacious" });

    const exported = await tm.exportTheme();
    expect(exported.schemaVersion).toBe(1);
    expect(typeof exported.exportedAt).toBe("string");
    expect(exported.theme.presetId).toBe("nord-slate");

    // Reset back to default
    const reset = await tm.resetTheme();
    expect(reset.presetId).toBe("dark-default");
    expect(reset.density).toBe("comfortable");

    // Import exported envelope JSON string
    const importedEnv = await tm.importTheme(JSON.stringify(exported));
    expect(importedEnv.presetId).toBe("nord-slate");
    expect(importedEnv.density).toBe("spacious");

    // Import plain ThemeConfig object
    const importedPlain = await tm.importTheme({
      presetId: "midnight-emerald",
      colorScheme: "dark",
      colors: { accent: "#10b981" },
      density: "compact",
    });
    expect(importedPlain.presetId).toBe("midnight-emerald");
    expect(importedPlain.density).toBe("compact");

    // Reject malformed JSON, unsafe CSS color, and invalid schemaVersion
    await expect(tm.importTheme("{not-valid-json")).rejects.toThrow(/JSON/);
    await expect(
      tm.importTheme({ colors: { bg: "url(javascript:alert(1))" } })
    ).rejects.toThrow(/非法|不安全/);
    await expect(
      tm.importTheme({ schemaVersion: 99, theme: { presetId: "dark-default" } })
    ).rejects.toThrow(/schemaVersion/);
  });

  it("exposes Daemon REST API: GET /api/theme, POST /api/theme, /api/theme/import, /api/theme/reset", async () => {
    const stateDir = await makeTempDir("asm-daemon-theme-");
    const daemon = new DaemonServer({
      host: "127.0.0.1",
      port: 0,
      stateDir,
      writeStateFile: false,
      persistProjects: true,
      persistLogs: false,
      persistSystemLogs: false,
    });
    await daemon.start();

    try {
      // 1. GET /api/theme
      const getRes = await fetch(`${daemon.url}/api/theme`);
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as {
        themePath: string;
        activeTheme: { presetId: string; colorScheme: string };
        presets: Array<{ id: string }>;
      };
      expect(getJson.themePath).toBe(path.join(stateDir, "theme.json"));
      expect(getJson.activeTheme.presetId).toBe("dark-default");
      expect(getJson.presets).toHaveLength(4);

      // 2. POST /api/theme (switch preset + customize)
      const postRes = await fetch(`${daemon.url}/api/theme`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          presetId: "light-clean",
          colors: { accent: "#2563eb" },
          density: "compact",
        }),
      });
      expect(postRes.status).toBe(200);
      const postJson = (await postRes.json()) as {
        activeTheme: { presetId: string; colorScheme: string; density: string };
      };
      expect(postJson.activeTheme.presetId).toBe("light-clean");
      expect(postJson.activeTheme.colorScheme).toBe("light");
      expect(postJson.activeTheme.density).toBe("compact");

      // 3. POST /api/theme/import (valid envelope)
      const importOk = await fetch(`${daemon.url}/api/theme/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          schemaVersion: 1,
          theme: {
            presetId: "nord-slate",
            colorScheme: "dark",
            colors: { accent: "#88c0d0" },
            density: "spacious",
          },
        }),
      });
      expect(importOk.status).toBe(200);
      const importOkJson = (await importOk.json()) as {
        activeTheme: { presetId: string; density: string };
      };
      expect(importOkJson.activeTheme.presetId).toBe("nord-slate");
      expect(importOkJson.activeTheme.density).toBe("spacious");

      // 4. POST /api/theme/import (invalid color -> 400 Chinese error)
      const importBad = await fetch(`${daemon.url}/api/theme/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          raw: JSON.stringify({ colors: { bg: "red; } body{display:none}" } }),
        }),
      });
      expect(importBad.status).toBe(400);
      const importBadJson = (await importBad.json()) as { error: string };
      expect(importBadJson.error).toMatch(/皮肤导入失败/);

      // 5. POST /api/theme/reset
      const resetRes = await fetch(`${daemon.url}/api/theme/reset`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(resetRes.status).toBe(200);
      const resetJson = (await resetRes.json()) as {
        activeTheme: { presetId: string; colorScheme: string };
      };
      expect(resetJson.activeTheme.presetId).toBe("dark-default");
      expect(resetJson.activeTheme.colorScheme).toBe("dark");
    } finally {
      await daemon.stop();
    }
  });
});
