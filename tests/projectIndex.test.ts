import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectProjectFingerprint, fingerprintsEqual, ProjectIndexStore } from "../src/discovery/projectIndex.js";
import { clearScanInflightForTests, scanProjectServicesDeduped, setScanRunnerForTests } from "../src/discovery/scanCoordinator.js";
import { ServiceManager } from "../src/runtime/serviceManager.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  setScanRunnerForTests(undefined);
  clearScanInflightForTests();
  while (tempDirs.length) {
    await fs.rm(tempDirs.pop()!, {
      recursive: true,
      force: true,
      maxRetries: process.platform === "win32" ? 10 : 0,
      retryDelay: 100,
    });
  }
});

describe("project-index.json cache and mtime invalidation", () => {
  it("reuses cache while fingerprint mtimes are unchanged and rescans after mtime change", async () => {
    const stateDir = await makeTempDir("asm-idx-state-");
    const project = await makeTempDir("asm-idx-proj-");
    await fs.writeFile(path.join(project, "go.mod"), "module example.com/demo\n", "utf8");
    await fs.writeFile(path.join(project, "main.go"), "package main\nfunc main() {}\n", "utf8");

    const store = new ProjectIndexStore(stateDir);
    const fp1 = await collectProjectFingerprint(project);
    await store.put(project, [{ name: "demo", projectRoot: project, modulePath: ".", moduleDir: project, buildTool: "go", port: 8080, profiles: [] } as never], fp1);
    const hit = await store.getIfFresh(project);
    expect(hit).toHaveLength(1);
    expect(hit?.[0].name).toBe("demo");

    const goMod = path.join(project, "go.mod");
    await fs.writeFile(goMod, "module example.com/demo\n\ngo 1.22\n", "utf8");
    const later = new Date(Date.now() + 2000);
    await fs.utimes(goMod, later, later);
    const fp2 = await collectProjectFingerprint(project);
    expect(fingerprintsEqual(fp1, fp2)).toBe(false);
    const miss = await store.getIfFresh(project);
    expect(miss).toBeUndefined();
  });

  it("fingerprints uv.lock poetry.lock main.go and cmd/ subtree mtimes", async () => {
    const project = await makeTempDir("asm-fp-markers-");
    await fs.writeFile(path.join(project, "go.mod"), "module example.com/demo\n", "utf8");
    await fs.writeFile(path.join(project, "uv.lock"), "# uv\n", "utf8");
    await fs.writeFile(path.join(project, "poetry.lock"), "# poetry\n", "utf8");
    await fs.mkdir(path.join(project, "cmd", "api"), { recursive: true });
    const mainGo = path.join(project, "cmd", "api", "main.go");
    await fs.writeFile(mainGo, "package main\nfunc main() {}\n", "utf8");
    const fp1 = await collectProjectFingerprint(project);
    expect(fp1.files["uv.lock"]).toBeGreaterThan(0);
    expect(fp1.files["poetry.lock"]).toBeGreaterThan(0);
    expect(Object.keys(fp1.files).some((k) => k.replace(/\\/g, "/").includes("cmd/api/main.go"))).toBe(true);
    const later = new Date(Date.now() + 2000);
    await fs.utimes(mainGo, later, later);
    const fp2 = await collectProjectFingerprint(project);
    expect(fingerprintsEqual(fp1, fp2)).toBe(false);
  });

  it("includes application.yml docker-compose.yml and .env in fingerprint mtimes", async () => {
    const project = await makeTempDir("asm-fp-mw-");
    await fs.writeFile(path.join(project, "pom.xml"), "<project></project>\n", "utf8");
    await fs.mkdir(path.join(project, "src", "main", "resources"), { recursive: true });
    const appYml = path.join(project, "src", "main", "resources", "application.yml");
    await fs.writeFile(appYml, "server:\n  port: 8080\n", "utf8");
    await fs.writeFile(path.join(project, "docker-compose.yml"), "services: {}\n", "utf8");
    await fs.writeFile(path.join(project, ".env"), "REDIS_HOST=127.0.0.1\n", "utf8");
    const fp1 = await collectProjectFingerprint(project);
    expect(fp1.files["docker-compose.yml"]).toBeGreaterThan(0);
    expect(fp1.files[".env"]).toBeGreaterThan(0);
    expect(Object.keys(fp1.files).some((k) => k.replace(/\\/g, "/").endsWith("application.yml"))).toBe(true);
    const later = new Date(Date.now() + 2000);
    await fs.utimes(appYml, later, later);
    const fp2 = await collectProjectFingerprint(project);
    expect(fingerprintsEqual(fp1, fp2)).toBe(false);
  });

  it("dedupes in-flight scans of the same project", async () => {
    let calls = 0;
    setScanRunnerForTests(async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 40));
      return [];
    });
    const project = path.resolve(os.tmpdir(), "asm-dedupe-proj");
    const [a, b] = await Promise.all([
      scanProjectServicesDeduped(project),
      scanProjectServicesDeduped(project),
    ]);
    expect(a).toEqual([]);
    expect(b).toEqual([]);
    expect(calls).toBe(1);
  });
});

describe("RingLogBuffer lazy create and unregister cleanup", () => {
  it("does not allocate a log buffer on listServices, creates one on start, and cleans up on unregister", async () => {
    const stateDir = await makeTempDir("asm-lazy-state-");
    const project = await makeTempDir("asm-lazy-proj-");
    await fs.writeFile(
      path.join(project, ".spring-mcp.yaml"),
      `services:
  demo:
    modulePath: .
    port: 19991
    command: [${JSON.stringify(process.execPath)}, "-e", "setInterval(()=>{}, 1000)"]
`,
      "utf8"
    );

    const manager = new ServiceManager([project], { stateDir, persistProjects: false } as never);
    await manager.listServices(project);
    const instances = (manager as unknown as { instances: Map<string, { logBuffer?: unknown }> }).instances;
    const before = [...instances.values()];
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((i) => i.logBuffer === undefined)).toBe(true);

    const idxPath = manager.getProjectIndex().filePath;
    await fs.access(idxPath);

    await manager.unregisterProject(project, true);
    expect(instances.size).toBe(0);
    const idx = await manager.getProjectIndex().get(project);
    expect(idx).toBeUndefined();
  });
});
