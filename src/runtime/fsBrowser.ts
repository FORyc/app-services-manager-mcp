import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import type { BrowseEntry, BrowseResult, PickFolderResult } from "../types.js";

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function detectWindowsDrives(): Promise<string[]> {
  const drives: string[] = [];
  for (let code = 65; code <= 90; code++) {
    const drive = `${String.fromCharCode(code)}:\\`;
    if (await exists(drive)) {
      drives.push(drive);
    }
  }
  return drives;
}

export interface BrowseOptions {
  mode?: "dir" | "file";
  extensions?: string[];
  includeHidden?: boolean;
}

function matchesExtensionFilter(filename: string, extensions?: string[]): boolean {
  if (!extensions || extensions.length === 0) return true;
  const lower = filename.toLowerCase();
  return extensions.some((raw) => {
    const token = raw.trim().toLowerCase();
    if (!token) return false;
    return lower === token || lower.endsWith(token);
  });
}

export async function browseDirectory(inputPath?: string, options?: BrowseOptions): Promise<BrowseResult> {
  const mode = options?.mode === "file" ? "file" : "dir";
  const extensions = options?.extensions?.map((e) => e.trim()).filter(Boolean);
  const showHiddenDirs = Boolean(options?.includeHidden) || mode === "file";
  const rawTarget = inputPath && inputPath.trim() ? path.resolve(inputPath.trim()) : os.homedir();

  let target = rawTarget;
  let stat;
  try {
    stat = await fs.stat(target);
  } catch {
    throw new Error(`Directory does not exist: ${target}`);
  }

  if (!stat.isDirectory()) {
    if (mode === "file") {
      target = path.dirname(target);
      stat = await fs.stat(target);
    } else {
      throw new Error(`Path is not a directory: ${target}`);
    }
  }

  const dirents = await fs.readdir(target, { withFileTypes: true });
  const allowedDotDirs = new Set([".m2", ".gradle", ".config", ".mvn"]);
  const subdirs = dirents
    .filter((d) => {
      if (!d.isDirectory() || d.name === "node_modules") return false;
      if (d.name.startsWith(".")) {
        return showHiddenDirs && (Boolean(options?.includeHidden) || allowedDotDirs.has(d.name));
      }
      return true;
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const entries: BrowseEntry[] = await Promise.all(
    subdirs.map(async (d) => {
      const fullPath = path.join(target, d.name);
      const [hasPomXml, hasBuildGradle, hasBuildGradleKts, hasSettingsGradle, hasSettingsGradleKts, hasMcpYaml, hasMcpYml, hasIdea, hasPackageJson] =
        await Promise.all([
          exists(path.join(fullPath, "pom.xml")),
          exists(path.join(fullPath, "build.gradle")),
          exists(path.join(fullPath, "build.gradle.kts")),
          exists(path.join(fullPath, "settings.gradle")),
          exists(path.join(fullPath, "settings.gradle.kts")),
          exists(path.join(fullPath, ".app-services-mcp.yaml")),
          exists(path.join(fullPath, ".app-services-mcp.yml")),
          exists(path.join(fullPath, ".spring-mcp.yaml")),
          exists(path.join(fullPath, ".spring-mcp.yml")),
          exists(path.join(fullPath, ".idea")),
          exists(path.join(fullPath, "package.json")),
        ]);
      return {
        name: d.name,
        path: fullPath,
        isDirectory: true,
        hasPomXml,
        hasGradle:
          hasBuildGradle || hasBuildGradleKts || hasSettingsGradle || hasSettingsGradleKts,
        hasSpringMcpConfig: hasMcpYaml || hasMcpYml,
        hasIdea,
        hasPackageJson,
      };
    })
  );

  if (mode === "dir") {
    entries.sort((a, b) => {
      const scoreA = (a.hasIdea ? 2 : 0) + (a.hasPomXml || a.hasGradle || a.hasSpringMcpConfig || a.hasPackageJson ? 1 : 0);
      const scoreB = (b.hasIdea ? 2 : 0) + (b.hasPomXml || b.hasGradle || b.hasSpringMcpConfig || b.hasPackageJson ? 1 : 0);
      if (scoreA !== scoreB) return scoreB - scoreA;
      return a.name.localeCompare(b.name);
    });
  } else {
    const files = dirents
      .filter((d) => d.isFile() && matchesExtensionFilter(d.name, extensions))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const f of files) {
      entries.push({
        name: f.name,
        path: path.join(target, f.name),
        isDirectory: false,
        hasPomXml: false,
        hasGradle: false,
        hasSpringMcpConfig: false,
        hasIdea: false,
      });
    }
  }

  const parsedParent = path.dirname(target);
  const parentPath = parsedParent === target ? null : parsedParent;
  const roots = process.platform === "win32" ? await detectWindowsDrives() : undefined;

  return {
    currentPath: target,
    parentPath,
    entries,
    ...(roots ? { roots } : {}),
  };
}

function runPickerCommand(
  cmd: string,
  args: string[],
  timeoutMs = 120_000
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const exitCode = typeof (err as { code?: unknown }).code === "number"
          ? ((err as { code: number }).code)
          : null;
        resolve({
          ok: false,
          stdout: (stdout ?? "").trim(),
          stderr: (stderr ?? err.message ?? "").trim(),
          code: exitCode,
        });
        return;
      }
      resolve({
        ok: true,
        stdout: (stdout ?? "").trim(),
        stderr: (stderr ?? "").trim(),
        code: 0,
      });
    });
  });
}

/**
 * Launch the OS native folder picker dialog (Windows / macOS / Linux).
 * Gracefully degrades if running in a headless environment.
 */
export async function pickNativeFolder(): Promise<PickFolderResult> {
  if (process.platform === "win32") {
    const psScript = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog;",
      "$dlg.Description = '选择 Spring Boot 项目根目录';",
      "$dlg.ShowNewFolderButton = $false;",
      "if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {",
      "  Write-Output $dlg.SelectedPath",
      "}",
    ].join(" ");
    const res = await runPickerCommand("powershell.exe", [
      "-NoProfile",
      "-STA",
      "-Command",
      psScript,
    ]);
    if (!res.ok && res.stderr) {
      return { error: `Windows folder dialog unavailable: ${res.stderr}` };
    }
    if (!res.stdout) return { canceled: true };
    return { path: path.resolve(res.stdout) };
  }

  if (process.platform === "darwin") {
    const res = await runPickerCommand("osascript", [
      "-e",
      'POSIX path of (choose folder with prompt "选择 Spring Boot 项目根目录")',
    ]);
    if (!res.ok) {
      if (res.stderr.includes("-128") || res.stderr.toLowerCase().includes("cancel")) {
        return { canceled: true };
      }
      return { error: `macOS folder dialog unavailable: ${res.stderr}` };
    }
    if (!res.stdout) return { canceled: true };
    return { path: path.resolve(res.stdout) };
  }

  // Linux: check DISPLAY / WAYLAND_DISPLAY first
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return {
      error: "当前为无图形界面（headless）环境，请使用下方内置目录浏览器或直接输入路径。",
    };
  }

  // Try zenity, then kdialog
  const zenity = await runPickerCommand("zenity", [
    "--file-selection",
    "--directory",
    "--title=选择 Spring Boot 项目根目录",
  ]);
  if (zenity.ok && zenity.stdout) {
    return { path: path.resolve(zenity.stdout) };
  }
  if (zenity.code === 1) {
    return { canceled: true };
  }

  const kdialog = await runPickerCommand("kdialog", [
    "--getexistingdirectory",
    os.homedir(),
    "--title",
    "选择 Spring Boot 项目根目录",
  ]);
  if (kdialog.ok && kdialog.stdout) {
    return { path: path.resolve(kdialog.stdout) };
  }
  if (kdialog.code === 1) {
    return { canceled: true };
  }

  return {
    error: "未检测到 zenity 或 kdialog 系统弹窗工具，请使用内置目录浏览器或直接输入路径。",
  };
}
