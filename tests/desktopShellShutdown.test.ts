import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appJsPath = path.resolve(__dirname, "..", "src", "ui", "public", "app.js");
const indexHtmlPath = path.resolve(__dirname, "..", "src", "ui", "public", "index.html");

describe("Desktop shell vs browser must not false-stop Daemon", () => {
  it("isTauriShell recognizes ?shell=tauri, sessionStorage, and __TAURI__", async () => {
    const src = await fs.readFile(appJsPath, "utf8");
    expect(src).toContain("function isTauriShell()");
    expect(src).toContain('get("shell") === "tauri"');
    expect(src).toContain('sessionStorage.getItem("asm_shell") === "tauri"');
    expect(src).toMatch(/__TAURI_INTERNALS__\s*\|\|\s*window\.__TAURI__/);
  });

  it("does not register pagehide sendBeacon shutdown (browser refresh/close tab)", async () => {
    const src = await fs.readFile(appJsPath, "utf8");
    expect(src).not.toMatch(/addEventListener\(\s*["']pagehide["']/);
    expect(src).not.toMatch(/sendBeacon\(\s*["']\/api\/shutdown["']/);
    expect(src).toContain("must never send /api/shutdown");
    expect(src).not.toMatch(/void isTauriShell\(\)/);
  });

  it("opens logs from activity args.serviceName/project, not the selected service", async () => {
    const src = await fs.readFile(appJsPath, "utf8");
    const html = await fs.readFile(indexHtmlPath, "utf8");
    expect(src).toContain("function findServiceForActivity");
    expect(src).toContain("args.serviceName");
    expect(src).toContain("openLogsForActivity");
    expect(html).toContain("查看报错");
    expect(html).toContain("近期记录 ▾");
  });

  it("parseJvmArgsText is present for quoted JVM args in the UI", async () => {
    const src = await fs.readFile(appJsPath, "utf8");
    expect(src).toContain("function parseJvmArgsText");
    expect(src).toContain("parseJvmArgsText(String(state.overrideDraft.jvmArgs");
  });
});
