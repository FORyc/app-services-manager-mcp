import { fork, type ChildProcess, type ForkOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DiscoveredService } from "../types.js";

const SCAN_CHILD_TIMEOUT_MS = 120_000;
const inflight = new Map<string, Promise<DiscoveredService[]>>();

export type ScanRunner = (projectRoot: string) => Promise<DiscoveredService[]>;

let testRunner: ScanRunner | undefined;

/** Test-only hook to replace the scan implementation (still goes through in-flight dedupe). */
export function setScanRunnerForTests(runner?: ScanRunner): void {
  testRunner = runner;
}

export function resolveScanWorkerPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const js = path.join(here, "scanWorker.js");
  if (fs.existsSync(js)) return js;
  return path.join(here, "scanWorker.ts");
}

function destroyStdio(child: ChildProcess): void {
  try {
    child.stdin?.destroy();
  } catch {
    // ignore
  }
  try {
    child.stdout?.destroy();
  } catch {
    // ignore
  }
  try {
    child.stderr?.destroy();
  } catch {
    // ignore
  }
}

function terminateChild(child: ChildProcess): void {
  try {
    if (child.connected) child.disconnect();
  } catch {
    // ignore
  }
  try {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
  } catch {
    // ignore
  }
  destroyStdio(child);
}

function forkScanChild(projectRoot: string, adapterIds?: string[]): Promise<DiscoveredService[]> {
  const workerPath = resolveScanWorkerPath();
  const adapters = (adapterIds ?? []).filter(Boolean).join(",");
  const forkOpts: ForkOptions = {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true,
    serialization: "json",
    env: {
      ...process.env,
      ASM_MCP_SCAN_WORKER: "1",
      ...(adapters ? { ASM_MCP_SCAN_ADAPTERS: adapters } : {}),
    },
  };
  if (workerPath.endsWith(".ts")) {
    const execArgv = [...process.execArgv];
    if (!execArgv.some((a) => a.includes("tsx") || a.includes("ts-node"))) {
      execArgv.push("--import", "tsx");
    }
    forkOpts.execArgv = execArgv;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let result: DiscoveredService[] | undefined;
    let error: Error | undefined;
    let child: ChildProcess;
    try {
      child = fork(workerPath, adapters ? [projectRoot, adapters] : [projectRoot], forkOpts);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      terminateChild(child);
      if (result) resolve(result);
      else reject(error ?? new Error("Scan worker exited without a result"));
    };

    const timer = setTimeout(() => {
      error = new Error(`Scan worker timed out after ${SCAN_CHILD_TIMEOUT_MS}ms for ${projectRoot}`);
      terminateChild(child);
    }, SCAN_CHILD_TIMEOUT_MS);

    child.on("message", (msg: unknown) => {
      const payload = msg as { ok?: boolean; services?: DiscoveredService[]; error?: string };
      if (payload && payload.ok && Array.isArray(payload.services)) {
        result = payload.services;
      } else {
        error = new Error(payload?.error || "Scan worker failed");
      }
    });
    child.stderr?.on("data", () => {
      // drain to avoid blocking the pipe on Windows
    });
    child.once("error", (err) => {
      error = err;
      finish();
    });
    child.once("exit", () => {
      finish();
    });
  });
}

function normalizeAdapterIds(adapterIds?: string[]): string[] | undefined {
  if (!adapterIds || adapterIds.length === 0) return undefined;
  return [...new Set(adapterIds.map((id) => String(id).trim()).filter(Boolean))].sort();
}

export async function scanProjectServicesInProcess(
  projectRoot: string,
  adapterIds?: string[]
): Promise<DiscoveredService[]> {
  const { discoverServices } = await import("./scanner.js");
  const { createDefaultLanguageRegistry } = await import("../languages/registry.js");
  const registry = createDefaultLanguageRegistry();
  const ids = normalizeAdapterIds(adapterIds);
  if (ids) {
    for (const adapter of [...registry.list()]) {
      if (!ids.includes(adapter.id)) registry.unregister(adapter.id);
    }
  }
  const result = await discoverServices(projectRoot, { registry });
  return result.services;
}

/**
 * Fork a short-lived Node process to discover services so the Daemon does not
 * retain the scanner's peak heap. Falls back to in-process scan if fork fails
 * (e.g. tests running TypeScript without a usable worker).
 */
export async function scanProjectServices(projectRoot: string, adapterIds?: string[]): Promise<DiscoveredService[]> {
  const resolved = path.resolve(projectRoot);
  if (testRunner) return testRunner(resolved);
  const ids = normalizeAdapterIds(adapterIds);
  if (process.env["ASM_MCP_SCAN_IN_PROCESS"] === "1" || (process.env["VITEST"] && process.env["ASM_MCP_SCAN_FORK"] !== "1")) {
    return scanProjectServicesInProcess(resolved, ids);
  }
  try {
    return await forkScanChild(resolved, ids);
  } catch {
    return scanProjectServicesInProcess(resolved, ids);
  }
}

/** In-flight dedupe: concurrent scans of the same project share one Promise. */
export function scanProjectServicesDeduped(projectRoot: string, adapterIds?: string[]): Promise<DiscoveredService[]> {
  const ids = normalizeAdapterIds(adapterIds);
  const key = path.resolve(projectRoot) + "::" + (ids ? ids.join(",") : "*");
  const existing = inflight.get(key);
  if (existing) return existing;
  const p = scanProjectServices(path.resolve(projectRoot), ids).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

export function clearScanInflightForTests(): void {
  inflight.clear();
}
