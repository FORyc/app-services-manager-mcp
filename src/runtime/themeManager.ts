import fsp from "node:fs/promises";
import path from "node:path";
import type {
  ThemeColorScheme,
  ThemeColors,
  ThemeConfig,
  ThemeDensity,
  ThemeExportEnvelope,
  ThemePatch,
  ThemePreset,
  ThemeShape,
  ThemeTypography,
} from "../types.js";

const DEFAULT_FONT_SANS =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
const DEFAULT_FONT_MONO =
  '"JetBrains Mono", "Cascadia Code", "Fira Code", Consolas, monospace';

const SAFE_HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SAFE_FUNC_COLOR_RE = /^(?:rgba?|hsla?)\(\s*[0-9.%\s,/+-]+\s*\)$/i;

export function isSafeCssColor(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return false;
  if (/[;{}<>\\]/.test(trimmed)) return false;
  return SAFE_HEX_RE.test(trimmed) || SAFE_FUNC_COLOR_RE.test(trimmed);
}

export function sanitizeFontFamily(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value
    .replace(/[;{}<>\\\r\n\t]/g, "")
    .trim()
    .slice(0, 200);
  return cleaned.length > 0 ? cleaned : fallback;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function isValidDensity(v: unknown): v is ThemeDensity {
  return v === "compact" || v === "comfortable" || v === "spacious";
}

function isValidColorScheme(v: unknown): v is ThemeColorScheme {
  return v === "dark" || v === "light";
}

export const BUILTIN_THEME_PRESETS: readonly ThemePreset[] = [
  {
    id: "dark-default",
    presetId: "dark-default",
    name: "深邃暗黑",
    description: "默认高对比度暗黑开发者主题，长时间看日志舒适护眼",
    builtin: true,
    colorScheme: "dark",
    colors: {
      bg: "#0c0e14",
      bgElevated: "#131620",
      panel: "#171b27",
      border: "#252b3d",
      text: "#e6eaf2",
      textMuted: "#8b95ab",
      accent: "#5b8cff",
      accentHover: "#4678f5",
      success: "#34d399",
      warning: "#fbbf24",
      danger: "#f87171",
    },
    typography: {
      fontSans: DEFAULT_FONT_SANS,
      fontMono: DEFAULT_FONT_MONO,
      fontSizeBase: 13,
    },
    shape: {
      radiusSm: 6,
      radiusMd: 10,
      radiusLg: 14,
    },
    density: "comfortable",
  },
  {
    id: "light-clean",
    presetId: "light-clean",
    name: "清爽亮白",
    description: "高对比度明亮浅色主题，适合白天办公环境与高亮度屏幕",
    builtin: true,
    colorScheme: "light",
    colors: {
      bg: "#f3f5f9",
      bgElevated: "#ffffff",
      panel: "#ffffff",
      border: "#d8dee9",
      text: "#182030",
      textMuted: "#526078",
      accent: "#2563eb",
      accentHover: "#1d4ed8",
      success: "#059669",
      warning: "#d97706",
      danger: "#dc2626",
    },
    typography: {
      fontSans: DEFAULT_FONT_SANS,
      fontMono: DEFAULT_FONT_MONO,
      fontSizeBase: 13,
    },
    shape: {
      radiusSm: 6,
      radiusMd: 10,
      radiusLg: 14,
    },
    density: "comfortable",
  },
  {
    id: "nord-slate",
    presetId: "nord-slate",
    name: "北欧灰蓝",
    description: "柔和冷静的北极灰蓝暗色主题，低视觉疲劳",
    builtin: true,
    colorScheme: "dark",
    colors: {
      bg: "#242933",
      bgElevated: "#2e3440",
      panel: "#353c4a",
      border: "#434c5e",
      text: "#eceff4",
      textMuted: "#9aa6ba",
      accent: "#88c0d0",
      accentHover: "#81a1c1",
      success: "#a3be8c",
      warning: "#ebcb8b",
      danger: "#bf616a",
    },
    typography: {
      fontSans: DEFAULT_FONT_SANS,
      fontMono: DEFAULT_FONT_MONO,
      fontSizeBase: 13,
    },
    shape: {
      radiusSm: 6,
      radiusMd: 10,
      radiusLg: 14,
    },
    density: "comfortable",
  },
  {
    id: "midnight-emerald",
    presetId: "midnight-emerald",
    name: "极夜翠绿",
    description: "深邃炭黑基底搭配翠绿高亮，致敬终端与服务端监控风格",
    builtin: true,
    colorScheme: "dark",
    colors: {
      bg: "#090f0d",
      bgElevated: "#0f1916",
      panel: "#14221e",
      border: "#213630",
      text: "#e6f4ef",
      textMuted: "#86a89c",
      accent: "#10b981",
      accentHover: "#059669",
      success: "#34d399",
      warning: "#fbbf24",
      danger: "#f87171",
    },
    typography: {
      fontSans: DEFAULT_FONT_SANS,
      fontMono: DEFAULT_FONT_MONO,
      fontSizeBase: 13,
    },
    shape: {
      radiusSm: 6,
      radiusMd: 10,
      radiusLg: 14,
    },
    density: "comfortable",
  },
];

function cloneTheme(t: ThemeConfig): ThemeConfig {
  return {
    presetId: t.presetId,
    name: t.name,
    colorScheme: t.colorScheme,
    colors: { ...t.colors },
    typography: { ...t.typography },
    shape: { ...t.shape },
    density: t.density,
  };
}

function getPresetById(presetId?: string): ThemePreset {
  return (
    BUILTIN_THEME_PRESETS.find((p) => p.id === presetId) ?? BUILTIN_THEME_PRESETS[0]
  );
}

const COLOR_KEYS: ReadonlyArray<keyof ThemeColors> = [
  "bg",
  "bgElevated",
  "panel",
  "border",
  "text",
  "textMuted",
  "accent",
  "accentHover",
  "success",
  "warning",
  "danger",
];

function sanitizeThemeConfig(raw: unknown, baseFallback?: ThemeConfig): ThemeConfig {
  const input = raw && typeof raw === "object" ? (raw as Partial<ThemeConfig>) : {};
  const preset = getPresetById(typeof input.presetId === "string" ? input.presetId : baseFallback?.presetId);
  const base = baseFallback ? cloneTheme(baseFallback) : cloneTheme(preset);

  const colorScheme: ThemeColorScheme = isValidColorScheme(input.colorScheme)
    ? input.colorScheme
    : base.colorScheme;

  const colors: ThemeColors = { ...base.colors };
  if (input.colors && typeof input.colors === "object") {
    const rawColors = input.colors as unknown as Record<string, unknown>;
    for (const key of COLOR_KEYS) {
      if (rawColors[key] !== undefined && isSafeCssColor(rawColors[key])) {
        colors[key] = rawColors[key].trim();
      }
    }
  }

  const rawTypo =
    input.typography && typeof input.typography === "object"
      ? (input.typography as Partial<ThemeTypography>)
      : {};
  const typography: ThemeTypography = {
    fontSans: sanitizeFontFamily(rawTypo.fontSans, base.typography.fontSans),
    fontMono: sanitizeFontFamily(rawTypo.fontMono, base.typography.fontMono),
    fontSizeBase: clampNumber(rawTypo.fontSizeBase, 12, 18, base.typography.fontSizeBase),
  };

  const rawShape =
    input.shape && typeof input.shape === "object" ? (input.shape as Partial<ThemeShape>) : {};
  const shape: ThemeShape = {
    radiusSm: clampNumber(rawShape.radiusSm, 0, 20, base.shape.radiusSm),
    radiusMd: clampNumber(rawShape.radiusMd, 0, 20, base.shape.radiusMd),
    radiusLg: clampNumber(rawShape.radiusLg, 0, 20, base.shape.radiusLg),
  };

  const density: ThemeDensity = isValidDensity(input.density) ? input.density : base.density;
  const presetId =
    typeof input.presetId === "string" && input.presetId.trim().length > 0
      ? input.presetId.replace(/[;{}<>\\]/g, "").trim().slice(0, 64)
      : base.presetId;
  const name =
    typeof input.name === "string" && input.name.trim().length > 0
      ? input.name.replace(/[<>]/g, "").trim().slice(0, 64)
      : base.name;

  return {
    presetId,
    name,
    colorScheme,
    colors,
    typography,
    shape,
    density,
  };
}

export interface ThemeManagerOptions {
  stateDir: string;
  persist?: boolean;
}

export class ThemeManager {
  private readonly themePath: string;
  private readonly persist: boolean;
  private loaded = false;
  private activeTheme: ThemeConfig = cloneTheme(BUILTIN_THEME_PRESETS[0]);

  constructor(options: ThemeManagerOptions) {
    this.themePath = path.join(path.resolve(options.stateDir), "theme.json");
    this.persist = options.persist ?? true;
  }

  public getThemePath(): string {
    return this.themePath;
  }

  public getPresets(): ThemePreset[] {
    return BUILTIN_THEME_PRESETS.map((p) => ({
      ...cloneTheme(p),
      id: p.id,
      description: p.description,
      builtin: true as const,
    }));
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.persist) return;
    try {
      const raw = await fsp.readFile(this.themePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      this.activeTheme = sanitizeThemeConfig(parsed);
    } catch {
      this.activeTheme = cloneTheme(BUILTIN_THEME_PRESETS[0]);
    }
  }

  private async save(): Promise<void> {
    if (!this.persist) return;
    await fsp.mkdir(path.dirname(this.themePath), { recursive: true });
    await fsp.writeFile(
      this.themePath,
      JSON.stringify(this.activeTheme, null, 2) + "\n",
      "utf8"
    );
  }

  public async getActiveTheme(): Promise<ThemeConfig> {
    await this.ensureLoaded();
    return cloneTheme(this.activeTheme);
  }

  public async selectPreset(presetId: string): Promise<ThemeConfig> {
    await this.ensureLoaded();
    const preset = BUILTIN_THEME_PRESETS.find((p) => p.id === presetId);
    if (!preset) {
      throw new Error(`未找到内置皮肤预设: ${presetId}`);
    }
    this.activeTheme = cloneTheme(preset);
    await this.save();
    return cloneTheme(this.activeTheme);
  }

  public async updateTheme(patch: ThemePatch): Promise<ThemeConfig> {
    await this.ensureLoaded();
    // If patch switches presetId to a known builtin preset, start from that preset first
    let base = this.activeTheme;
    if (
      patch.presetId &&
      patch.presetId !== this.activeTheme.presetId &&
      BUILTIN_THEME_PRESETS.some((p) => p.id === patch.presetId)
    ) {
      base = cloneTheme(getPresetById(patch.presetId));
    }

    const merged: Partial<ThemeConfig> = {
      ...base,
      ...(patch.presetId !== undefined ? { presetId: patch.presetId } : {}),
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.colorScheme !== undefined ? { colorScheme: patch.colorScheme } : {}),
      ...(patch.density !== undefined ? { density: patch.density } : {}),
      colors: { ...base.colors, ...(patch.colors ?? {}) },
      typography: { ...base.typography, ...(patch.typography ?? {}) },
      shape: { ...base.shape, ...(patch.shape ?? {}) },
    };

    this.activeTheme = sanitizeThemeConfig(merged, base);
    await this.save();
    return cloneTheme(this.activeTheme);
  }

  public async resetTheme(presetId = "dark-default"): Promise<ThemeConfig> {
    await this.ensureLoaded();
    const preset = getPresetById(presetId);
    this.activeTheme = cloneTheme(preset);
    await this.save();
    return cloneTheme(this.activeTheme);
  }

  public async exportTheme(): Promise<ThemeExportEnvelope> {
    const theme = await this.getActiveTheme();
    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      theme,
    };
  }

  public async importTheme(rawJsonOrObj: string | Record<string, unknown>): Promise<ThemeConfig> {
    await this.ensureLoaded();
    let parsed: unknown;
    if (typeof rawJsonOrObj === "string") {
      try {
        parsed = JSON.parse(rawJsonOrObj);
      } catch {
        throw new Error("皮肤导入失败：JSON 格式无效，请检查语法。");
      }
    } else {
      parsed = rawJsonOrObj;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("皮肤导入失败：配置根节点必须是 JSON 对象。");
    }

    const obj = parsed as Record<string, unknown>;
    let themeCandidate: unknown = obj;
    if ("theme" in obj && obj.theme !== undefined) {
      if (obj.schemaVersion !== undefined && obj.schemaVersion !== 1) {
        throw new Error(`皮肤导入失败：不支持的 schemaVersion (${String(obj.schemaVersion)})，仅支持版本 1。`);
      }
      if (!obj.theme || typeof obj.theme !== "object" || Array.isArray(obj.theme)) {
        throw new Error("皮肤导入失败：theme 字段必须是对象。");
      }
      themeCandidate = obj.theme;
    }

    const tc = themeCandidate as Record<string, unknown>;
    const hasRecognizedField =
      "colors" in tc ||
      "presetId" in tc ||
      "colorScheme" in tc ||
      "typography" in tc ||
      "shape" in tc ||
      "density" in tc;
    if (!hasRecognizedField) {
      throw new Error("皮肤导入失败：缺少有效的皮肤配置字段（colors / presetId / colorScheme / typography / shape / density）。");
    }

    // Strict check on colors so CSS injection strings are rejected loudly on import
    if (tc.colors !== undefined) {
      if (!tc.colors || typeof tc.colors !== "object" || Array.isArray(tc.colors)) {
        throw new Error("皮肤导入失败：colors 字段必须是键值对象。");
      }
      for (const [k, v] of Object.entries(tc.colors as Record<string, unknown>)) {
        if (v !== undefined && !isSafeCssColor(v)) {
          throw new Error(`皮肤导入失败：颜色字段 "${k}" 包含非法或不安全的 CSS 颜色值。`);
        }
      }
    }

    if (tc.colorScheme !== undefined && !isValidColorScheme(tc.colorScheme)) {
      throw new Error("皮肤导入失败：colorScheme 必须为 'dark' 或 'light'。");
    }
    if (tc.density !== undefined && !isValidDensity(tc.density)) {
      throw new Error("皮肤导入失败：density 必须为 'compact'、'comfortable' 或 'spacious'。");
    }

    const base = getPresetById(typeof tc.presetId === "string" ? tc.presetId : "dark-default");
    this.activeTheme = sanitizeThemeConfig(tc, base);
    await this.save();
    return cloneTheme(this.activeTheme);
  }
}
