import path from "node:path";
import { discoverServices } from "./scanner.js";
import type { DiscoveredService, LocalMiddlewareRef } from "../types.js";
import { extractLocalMiddleware } from "./middlewareParser.js";

export interface ScanWorkerResult {
  ok: boolean;
  projectRoot?: string;
  services?: DiscoveredService[];
  middleware?: LocalMiddlewareRef[];
  groups?: Record<string, string[]>;
  error?: string;
}

function parseAdapterIds(raw?: string): string[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const ids = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return ids.length ? ids : undefined;
}

export async function runProjectScan(projectRoot: string, adapterIds?: string[]): Promise<ScanWorkerResult> {
  const resolved = path.resolve(projectRoot);
  const { createDefaultLanguageRegistry } = await import("../languages/registry.js");
  const registry = createDefaultLanguageRegistry();
  const ids = adapterIds?.length ? [...new Set(adapterIds.map((id) => id.trim()).filter(Boolean))] : undefined;
  if (ids) {
    for (const adapter of [...registry.list()]) {
      if (!ids.includes(adapter.id)) registry.unregister(adapter.id);
    }
  }
  const result = await discoverServices(resolved, { registry });
  const middleware = await extractLocalMiddleware(resolved, result.services);
  return {
    ok: true,
    projectRoot: result.projectRoot,
    services: result.services,
    middleware,
    groups: result.groups,
  };
}

export async function runScanWorkerMain(projectRoot: string | undefined, adapterArg?: string): Promise<void> {
  if (!projectRoot || !projectRoot.trim()) {
    const msg: ScanWorkerResult = { ok: false, error: "projectRoot is required" };
    if (typeof process.send === "function") process.send(msg);
    else process.stderr.write(msg.error + "\n");
    process.exitCode = 1;
    return;
  }
  try {
    const fromEnv = process.env["ASM_MCP_SCAN_ADAPTERS"];
    const adapterIds = parseAdapterIds(adapterArg || fromEnv);
    const result = await runProjectScan(projectRoot, adapterIds);
    if (typeof process.send === "function") {
      process.send(result);
    } else {
      process.stdout.write(JSON.stringify(result) + "\n");
    }
  } catch (err) {
    const msg: ScanWorkerResult = {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    if (typeof process.send === "function") process.send(msg);
    else process.stderr.write(msg.error + "\n");
    process.exitCode = 1;
  }
}

function isDirectWorkerEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const norm = entry.replace(/\\/g, "/");
  return /scanWorker\.(cjs|mjs|js|ts)$/.test(norm);
}

if (isDirectWorkerEntry()) {
  void runScanWorkerMain(process.argv[2], process.argv[3]).finally(() => {
    setImmediate(() => process.exit(process.exitCode ?? 0));
  });
}
