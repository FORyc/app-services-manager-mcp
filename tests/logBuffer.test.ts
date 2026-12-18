import { describe, it, expect } from "vitest";
import { RingLogBuffer, inferLogLevel } from "../src/runtime/logBuffer.js";

describe("RingLogBuffer", () => {
  it("infers log levels accurately", () => {
    expect(inferLogLevel("2026-12-18 INFO Something started", "stdout")).toBe("INFO");
    expect(inferLogLevel("2026-12-18 WARN Disk almost full", "stdout")).toBe("WARN");
    expect(inferLogLevel("2026-12-18 ERROR Failed to connect", "stdout")).toBe("ERROR");
    expect(inferLogLevel("java.lang.NullPointerException: boom", "stdout")).toBe("ERROR");
    expect(inferLogLevel("plain stderr output", "stderr")).toBe("ERROR");
    expect(inferLogLevel("2026-12-18 DEBUG sql query", "stdout")).toBe("DEBUG");
    expect(inferLogLevel("just plain stdout text", "stdout")).toBe("UNKNOWN");
  });

  it("evicts oldest entries when exceeding capacity", () => {
    const buf = new RingLogBuffer(10);
    for (let i = 1; i <= 15; i++) {
      buf.push(`INFO line-${i}`, "stdout");
    }
    expect(buf.size()).toBe(10);
    const res = buf.query({ lines: 20 });
    expect(res.entries[0].message).toBe("INFO line-6");
    expect(res.entries[9].message).toBe("INFO line-15");
  });

  it("filters by startupOnly, level, keyword/regex, and tail lines", () => {
    const buf = new RingLogBuffer(50);
    buf.push("INFO Starting OrderApplication", "stdout");
    buf.push("WARN Missing optional config key", "stdout");
    buf.push("INFO Started OrderApplication in 1.2 seconds", "stdout");

    buf.setPhase("runtime");
    buf.push("INFO Handling GET /orders/1", "stdout");
    buf.push("ERROR Database connection timeout on order #42", "stderr");
    buf.push("ERROR Timeout calling payment-service", "stderr");

    const startupRes = buf.query({ startupOnly: true });
    expect(startupRes.matchedCount).toBe(3);

    const errRes = buf.query({ level: "ERROR" });
    expect(errRes.matchedCount).toBe(2);

    const kwRes = buf.query({ keyword: "timeout" });
    expect(kwRes.matchedCount).toBe(2);

    // Invalid regex falls back to case-insensitive substring
    const badRegexRes = buf.query({ keyword: "order #42[" });
    expect(badRegexRes.matchedCount).toBe(0);

    const tailRes = buf.query({ lines: 2 });
    expect(tailRes.entries).toHaveLength(2);
    expect(tailRes.entries[1].message).toContain("payment-service");

    const excerpt = buf.getRecentErrorExcerpt(5);
    expect(excerpt).toHaveLength(2);
    expect(excerpt[0]).toContain("Database connection timeout");
  });
});
