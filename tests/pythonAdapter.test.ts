import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PythonLanguageAdapter } from "../src/languages/adapters/pythonAdapter.js";
import { discoverServices } from "../src/discovery/scanner.js";
import { createDefaultLanguageRegistry } from "../src/languages/registry.js";
import type { DiscoveredService, LogEntry } from "../src/types.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    await fs.rm(tempDirs.pop()!, {
      recursive: true,
      force: true,
      maxRetries: process.platform === "win32" ? 10 : 0,
      retryDelay: 100,
    });
  }
});

function entry(message: string): LogEntry {
  return {
    timestamp: new Date().toISOString(),
    stream: "stderr",
    level: "ERROR",
    phase: "runtime",
    message,
  };
}

describe("Python language adapter", () => {
  const adapter = new PythonLanguageAdapter();

  it("discovers FastAPI / Flask / Django markers", async () => {
    const root = await makeTempDir("asm-py-");
    const apiDir = path.join(root, "api");
    await fs.mkdir(apiDir, { recursive: true });
    await fs.writeFile(
      path.join(apiDir, "pyproject.toml"),
      '[project]\nname = "shop-api"\ndependencies = ["fastapi", "uvicorn"]\n',
      "utf8"
    );
    await fs.writeFile(path.join(apiDir, "main.py"), "from fastapi import FastAPI\napp = FastAPI()\n", "utf8");

    const webDir = path.join(root, "web");
    await fs.mkdir(webDir, { recursive: true });
    await fs.writeFile(path.join(webDir, "requirements.txt"), "flask==3.0.0\n", "utf8");
    await fs.writeFile(path.join(webDir, "app.py"), "from flask import Flask\napp = Flask(__name__)\n", "utf8");

    const cmsDir = path.join(root, "cms");
    await fs.mkdir(cmsDir, { recursive: true });
    await fs.writeFile(path.join(cmsDir, "manage.py"), "#!/usr/bin/env python\n", "utf8");
    await fs.writeFile(path.join(cmsDir, "requirements.txt"), "django==5.0\n", "utf8");

    const { services } = await discoverServices(root, { registry: createDefaultLanguageRegistry() });
    const kinds = services.filter((s) => s.kind === "python");
    expect(kinds.length).toBeGreaterThanOrEqual(3);
    const names = kinds.map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(["shop-api"]));
    expect(kinds.some((s) => s.pythonFramework === "fastapi")).toBe(true);
    expect(kinds.some((s) => s.pythonFramework === "flask")).toBe(true);
    expect(kinds.some((s) => s.pythonFramework === "django")).toBe(true);
  });

  it("uses effectiveEnv.pythonBin when uv/venv/poetry are not selected", async () => {
    const dir = await makeTempDir("asm-py-sys-");
    await fs.writeFile(path.join(dir, "requirements.txt"), "flask==3.0.0\n", "utf8");
    await fs.writeFile(path.join(dir, "app.py"), "from flask import Flask\napp = Flask(__name__)\n", "utf8");
    const found = await adapter.discover({ projectRoot: dir });
    expect(found).toHaveLength(1);
    expect(found[0].pythonRuntime).not.toBe("uv");
    expect(found[0].pythonRuntime).not.toBe("venv");
    expect(found[0].pythonRuntime).not.toBe("poetry");
    const spec = await adapter.buildLaunchSpec!(found[0], {
      effectiveEnv: {
        env: {},
        pythonBin: "/opt/custom/python",
        preflightErrors: [],
        warnings: [],
      },
    });
    expect(spec.command).toBe("/opt/custom/python");
  });

  it("prefers uv when uv.lock is present", async () => {
    const dir = await makeTempDir("asm-py-uv-");
    await fs.writeFile(path.join(dir, "pyproject.toml"), '[project]\nname = "uv-app"\ndependencies = ["fastapi"]\n', "utf8");
    await fs.writeFile(path.join(dir, "uv.lock"), "# lock\n", "utf8");
    await fs.writeFile(path.join(dir, "main.py"), "from fastapi import FastAPI\napp = FastAPI()\n", "utf8");
    const found = await adapter.discover({ projectRoot: dir });
    expect(found).toHaveLength(1);
    const spec = await adapter.buildLaunchSpec!(found[0], {});
    expect(spec.args.join(" ")).toMatch(/uvicorn/);
    expect(spec.cwd).toBe(found[0].moduleDir);
  });

  it("matches uvicorn / flask / django readiness lines and extracts port", () => {
    const svc = {
      name: "api",
      kind: "python",
      projectRoot: "/tmp/p",
      modulePath: ".",
      moduleDir: "/tmp/p",
      buildTool: "uv",
      port: 8000,
      actuatorBasePath: "/",
      profiles: [],
    } as DiscoveredService;
    expect(adapter.detectReadiness(svc, "INFO:     Uvicorn running on http://127.0.0.1:8001").port).toBe(8001);
    expect(adapter.detectReadiness(svc, " * Running on http://127.0.0.1:5001").ready).toBe(true);
    expect(adapter.detectReadiness(svc, "Starting development server at http://127.0.0.1:8002/").port).toBe(8002);
  });

  it("aggregates Python tracebacks", () => {
    const groups = adapter.extractLogErrors([
      entry("Traceback (most recent call last):"),
      entry('  File "main.py", line 1, in <module>'),
      entry("ValueError: boom"),
    ]);
    expect(groups.length).toBeGreaterThanOrEqual(1);
    expect(groups[0].exceptionType).toBe("ValueError");
    expect(groups[0].message).toContain("boom");
  });
});
