import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GoLanguageAdapter } from "../src/languages/adapters/goAdapter.js";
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

describe("Go language adapter", () => {
  const adapter = new GoLanguageAdapter();

  it("discovers cmd/* services and root main.go", async () => {
    const root = await makeTempDir("asm-go-");
    await fs.writeFile(path.join(root, "go.mod"), "module example.com/shop\n\ngo 1.22\n", "utf8");
    await fs.mkdir(path.join(root, "cmd", "api"), { recursive: true });
    await fs.mkdir(path.join(root, "cmd", "worker"), { recursive: true });
    await fs.writeFile(
      path.join(root, "cmd", "api", "main.go"),
      'package main\nfunc main() { http.ListenAndServe(":9091", nil) }\n',
      "utf8"
    );
    await fs.writeFile(path.join(root, "cmd", "worker", "main.go"), "package main\nfunc main() {}\n", "utf8");

    const { services } = await discoverServices(root, { registry: createDefaultLanguageRegistry() });
    const goSvcs = services.filter((s) => s.kind === "go");
    expect(goSvcs.map((s) => s.name).sort()).toEqual(["api", "worker"]);
    const api = goSvcs.find((s) => s.name === "api")!;
    expect(api.port).toBe(9091);
    const spec = adapter.buildLaunchSpec!(api, {});
    expect(spec.command).toBe("go");
    expect(spec.args).toEqual(["run", "./cmd/api"]);
  });

  it("discovers a single-module root main.go", async () => {
    const root = await makeTempDir("asm-go-root-");
    await fs.writeFile(path.join(root, "go.mod"), "module example.com/hello\n\ngo 1.22\n", "utf8");
    await fs.writeFile(
      path.join(root, "main.go"),
      'package main\nfunc main() { log.Println("listening on :8088") }\n',
      "utf8"
    );
    const found = await adapter.discover({ projectRoot: root });
    expect(found).toHaveLength(1);
    expect(found[0].name).toBe("hello");
    const spec = adapter.buildLaunchSpec!(found[0], {});
    expect(spec.args).toEqual(["run", "."]);
  });

  it("detects readiness and aggregates panic stacks", () => {
    const svc = {
      name: "api",
      kind: "go",
      projectRoot: "/tmp/p",
      modulePath: ".",
      moduleDir: "/tmp/p",
      buildTool: "go",
      port: 8080,
      actuatorBasePath: "/",
      profiles: [],
    } as DiscoveredService;
    expect(adapter.detectReadiness(svc, "listening on :7070").port).toBe(7070);
    const groups = adapter.extractLogErrors([
      {
        timestamp: new Date().toISOString(),
        stream: "stderr",
        level: "ERROR",
        phase: "runtime",
        message: "panic: runtime error: invalid memory address",
      } satisfies LogEntry,
      {
        timestamp: new Date().toISOString(),
        stream: "stderr",
        level: "ERROR",
        phase: "runtime",
        message: "goroutine 1 [running]:",
      },
    ]);
    expect(groups[0].exceptionType).toBe("panic");
    expect(groups[0].message).toContain("invalid memory address");
  });
});
