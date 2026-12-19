import { describe, it, expect } from "vitest";
import { __PASCAL_NAME__LanguageAdapter } from "../src/languages/adapters/__ID__Adapter.js";
import type { DiscoveredService } from "../src/types.js";

describe("__PASCAL_NAME__LanguageAdapter", () => {
  const adapter = new __PASCAL_NAME__LanguageAdapter();

  const sampleService = {
    name: "__ID__-demo",
    kind: "__ID__" as unknown as DiscoveredService["kind"],
    projectRoot: "/tmp/demo",
    modulePath: ".",
    moduleDir: "/tmp/demo",
    buildTool: "npm" as const,
    port: 8000,
    actuatorBasePath: "/health",
    profiles: [],
  };

  it("matches its own service kind and exposes metadata", () => {
    expect(adapter.id).toBe("__ID__");
    expect(adapter.matchesService(sampleService)).toBe(true);
    expect(adapter.getDefaultHealthCheck().type).toBe("http");
  });

  it("builds a launch spec and detects readiness log lines", () => {
    const spec = adapter.buildLaunchSpec(sampleService, {});
    expect(spec.command).toBeTruthy();
    expect(adapter.detectReadiness(sampleService, "Server listening on http://127.0.0.1:8000").ready).toBe(true);
    expect(adapter.detectReadiness(sampleService, "Booting worker...").ready).toBe(false);
  });
});
