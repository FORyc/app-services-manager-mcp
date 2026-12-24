import * as builder from "../src/runtime/projectBuilder.js";
import syncFs from "node:fs";
import { PassThrough } from "node:stream";
import { readProcessLines } from "../src/runtime/processLines.js";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServiceLogStore } from "../src/runtime/logStore.js";
import { parseLogErrorGroups } from "../src/runtime/errorParser.js";
import { DaemonServer } from "../src/daemon/server.js";
import { DaemonClient } from "../src/daemon/client.js";
import { createSpringMcpServer } from "../src/mcp/server.js";
import type { LogEntry } from "../src/types.js";

const tempDirs: string[] = [];
const daemons: DaemonServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.stop();
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Application Log Management & Error Aggregation", () => {
  it("分块 UTF-8 与 CP936 日志在换行和流结束时完整解码", async () => {
    const pipe = new PassThrough();
    const lines: string[] = [];
    readProcessLines(pipe, line => lines.push(line), true);
    const ended = new Promise<void>(resolve => pipe.once("end", resolve));
    const bytes = Buffer.concat([Buffer.from("INFO 中文\r\n"), Buffer.from([0xd6, 0xd0, 0xce, 0xc4])]);
    for (const byte of bytes) pipe.write(Buffer.from([byte]));
    pipe.end();
    await ended;
    expect(lines).toEqual(["INFO 中文", "中文"]);
  });

  it("连续 100 行构建日志只追加一次且可立即导出", async () => {
    const store = new ServiceLogStore({ stateDir: await makeTempDir("asm-build-log-") });
    const append = vi.spyOn(syncFs, "appendFileSync");
    try {
      for (let i = 0; i < 100; i++) {
        store.append("项目", "reactor", { message: String(i), phase: "startup", level: "INFO", stream: "stdout", timestamp: "T" });
      }
      const logs = await store.readAllLogs("项目", "reactor");
      expect(logs).toBe(Array.from({ length: 100 }, (_, i) => "[T] [INFO] [startup] " + i + "\n").join(""));
      expect(append).toHaveBeenCalledTimes(1);
    } finally {
      append.mockRestore();
    }
  });

  it("rotates persistent log files on disk and clears them cleanly", async () => {
    const stateDir = await makeTempDir("spring-mcp-logstore-");
    const store = new ServiceLogStore({
      stateDir,
      maxFileBytes: 1024,
      maxRotatedFiles: 2,
    });

    for (let i = 0; i < 40; i++) {
      store.append("mall-cloud", "order-service", {
        timestamp: new Date().toISOString(),
        stream: "stdout",
        level: "INFO",
        phase: "runtime",
        message: `Order processing log line #${i} padding-xxxxxxxxxxxxxxxxxxxxxxxxxxxx`,
      });
    }

    const stats = await store.getStats("mall-cloud", "order-service");
    expect(stats.exists).toBe(true);
    expect(stats.sizeBytes).toBeGreaterThan(0);
    expect(stats.rotatedFiles).toBeGreaterThanOrEqual(1);
    expect(stats.rotatedFiles).toBeLessThanOrEqual(2);

    const all = await store.readAllLogs("mall-cloud", "order-service");
    expect(all).toContain("Order processing log line #39");

    await store.clear("mall-cloud", "order-service");
    const afterClear = await store.getStats("mall-cloud", "order-service");
    expect(afterClear.exists).toBe(false);
    expect(afterClear.rotatedFiles).toBe(0);
  });

  it("groups and deduplicates Java/Spring stack traces with Root Cause extraction", () => {
    const mk = (message: string, level: LogEntry["level"] = "ERROR", ts = "2026-12-18T12:00:00.000Z"): LogEntry => ({
      timestamp: ts,
      stream: level === "ERROR" ? "stderr" : "stdout",
      level,
      phase: "runtime",
      message,
    });

    const entries: LogEntry[] = [
      mk("2026-12-18 20:00:00.001 INFO 1 --- [main] App : Started App in 1.2s", "INFO"),
      mk("2026-12-18 20:00:01.000 ERROR 1 --- [http-nio] OrderController : Failed to create order #10021", "ERROR", "2026-12-18T12:00:01.000Z"),
      mk("org.springframework.dao.DataAccessResourceFailureException: Unable to acquire JDBC Connection", "ERROR", "2026-12-18T12:00:01.001Z"),
      mk("	at org.springframework.jdbc.datasource.DataSourceUtils.getConnection(DataSourceUtils.java:83)", "ERROR", "2026-12-18T12:00:01.002Z"),
      mk("Caused by: java.sql.SQLTransientConnectionException: HikariPool-1 - Connection is not available, request timed out after 30000ms.", "ERROR", "2026-12-18T12:00:01.003Z"),
      mk("	at com.zaxxer.hikari.pool.HikariPool.createTimeoutException(HikariPool.java:696)", "ERROR", "2026-12-18T12:00:01.004Z"),
      mk("	... 14 more", "ERROR", "2026-12-18T12:00:01.005Z"),
      // Repeat same exception with different order ID -> should deduplicate into count=2
      mk("2026-12-18 20:00:05.000 ERROR 1 --- [http-nio] OrderController : Failed to create order #99812", "ERROR", "2026-12-18T12:00:05.000Z"),
      mk("org.springframework.dao.DataAccessResourceFailureException: Unable to acquire JDBC Connection", "ERROR", "2026-12-18T12:00:05.001Z"),
      mk("	at org.springframework.jdbc.datasource.DataSourceUtils.getConnection(DataSourceUtils.java:83)", "ERROR", "2026-12-18T12:00:05.002Z"),
      mk("Caused by: java.sql.SQLTransientConnectionException: HikariPool-1 - Connection is not available, request timed out after 30000ms.", "ERROR", "2026-12-18T12:00:05.003Z"),
      // Second distinct exception
      mk("java.lang.NullPointerException: Cannot invoke \"User.getId()\" because \"user\" is null", "ERROR", "2026-12-18T12:00:09.000Z"),
      mk("	at com.mall.order.OrderService.placeOrder(OrderService.java:42)", "ERROR", "2026-12-18T12:00:09.001Z"),
    ];

    const groups = parseLogErrorGroups(entries);
    expect(groups).toHaveLength(2);
    // Most recent first -> NullPointerException first, DataAccessResourceFailureException second
    expect(groups[0].exceptionType).toBe("java.lang.NullPointerException");
    expect(groups[0].count).toBe(1);

    expect(groups[1].exceptionType).toBe("org.springframework.dao.DataAccessResourceFailureException");
    expect(groups[1].count).toBe(2);
    expect(groups[1].rootCause).toContain("SQLTransientConnectionException");
    expect(groups[1].lines.length).toBeGreaterThanOrEqual(5);
  });

  it("已注册项目的错误查询隔离服务与项目构建，不产生查询 500", async () => {
    const stateDir = await makeTempDir("asm-log-state-");
    const root = await makeTempDir("asm-log-project-");
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "sample", scripts: { dev: "vite", build: "vite build" },
    }));
    const daemon = new DaemonServer({ port: 0, stateDir });
    daemons.push(daemon);
    const { port } = await daemon.start();
    const base = "http://127.0.0.1:" + port;
    const { services } = await daemon.manager.importProject(root);
    const errors = (params: Record<string, string>) => fetch(base + "/api/logs/errors?" + new URLSearchParams(params));
    const target = { projectRoot: root, serviceName: "@project" };
    const empty = await errors(target);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({ groups: [], totalErrors: 0, uniqueErrors: 0 });
    const run = vi.spyOn(builder, "executeBuildCommand").mockRejectedValue(new Error("ERROR 示例构建失败 password=test-private"));
    try {
      await expect(daemon.manager.runBuild(root, undefined, "full_build", {}, new AbortController().signal)).rejects.toThrow("示例构建失败");
      expect(run).toHaveBeenCalled();
    } finally { run.mockRestore(); }
    const result = await errors(target);
    expect(result.status).toBe(200);
    const body = await result.json();
    expect(body.totalErrors).toBeGreaterThan(0);
    expect(JSON.stringify(body.groups)).toContain("示例构建失败");
    expect(JSON.stringify(body)).not.toContain("test-private");
    const otherRoot = await makeTempDir("asm-log-other-");
    await daemon.manager.importProject(otherRoot);
    const otherProject = await errors({ projectRoot: otherRoot, serviceName: "@project" });
    expect(otherProject.status).toBe(200);
    expect(await otherProject.json()).toMatchObject({ groups: [], totalErrors: 0 });
    const service = await errors({ ...target, serviceId: services[0].serviceId });
    expect(service.status).toBe(200);
    expect(await service.json()).toMatchObject({ totalErrors: 0 });
    const logs = await (await fetch(base + "/api/system-logs?keyword=http.error")).json();
    expect(logs.entries).toHaveLength(0);
    expect((await errors({ ...target, projectRoot: stateDir })).ok).toBe(false);
  });

  it("supports /api/logs/errors, /api/logs/download, /api/logs/stream, /api/logs/clear, and MCP errorsOnly", async () => {
    const stateDir = await makeTempDir("spring-mcp-logapi-state-");
    const projDir = await makeTempDir("spring-mcp-logapi-proj-");
    const port = await getFreePort();

    const appScript = path.join(projDir, "err-app.mjs");
    await fs.writeFile(
      appScript,
      `import http from "node:http";
console.log("2026-12-18 20:00:00.001 INFO 1 --- [main] OrderApp : Starting OrderApp");
const srv = http.createServer((req, res) => {
  if (req.url === "/boom") {
    console.error("2026-12-18 20:00:02.000 ERROR 1 --- [http-nio] OrderController : Order failed");
    console.error("java.lang.IllegalStateException: Inventory lock failed");
    console.error("\tat com.mall.order.StockClient.lock(StockClient.java:55)");
    console.error("Caused by: java.net.ConnectException: Connection refused: 127.0.0.1:8089");
    res.writeHead(500);
    res.end("boom");
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ status: "UP" }));
});
srv.listen(${port}, "127.0.0.1", () => {
  console.log("Started OrderApp in 0.15 seconds");
});
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`,
      "utf8"
    );
    await fs.writeFile(path.join(projDir, "pom.xml"), "<project><artifactId>mall-app</artifactId></project>", "utf8");
    await fs.writeFile(
      path.join(projDir, ".spring-mcp.yaml"),
      `services:
  order-service:
    modulePath: .
    port: ${port}
    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(appScript)}]
`,
      "utf8"
    );

    const daemon = new DaemonServer({
      port: 0,
      stateDir,
      writeStateFile: false,
      persistProjects: true,
      persistLogs: true,
    });
    daemons.push(daemon);
    const st = await daemon.start();
    const base = `http://127.0.0.1:${st.port}`;

    await daemon.manager.importProject(projDir);
    await daemon.manager.startService({
      projectRoot: projDir,
      serviceName: "order-service",
      timeoutMs: 8000,
    });

    // Subscribe to live SSE log stream BEFORE triggering /boom
    const ac = new AbortController();
    const sseRes = await fetch(
      `${base}/api/logs/stream?projectRoot=${encodeURIComponent(projDir)}&serviceName=order-service`,
      { signal: ac.signal }
    );
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    expect(firstChunk).toContain("event: connected");

    // Trigger Java exception
    await fetch(`http://127.0.0.1:${port}/boom`);
    const liveChunk = new TextDecoder().decode((await reader.read()).value);
    expect(liveChunk).toContain("event: log_line");
    ac.abort();

    await new Promise((r) => setTimeout(r, 100));

    // Check /api/logs/errors
    const errRes = await fetch(
      `${base}/api/logs/errors?projectRoot=${encodeURIComponent(projDir)}&serviceName=order-service`
    );
    const errJson = (await errRes.json()) as {
      uniqueErrors: number;
      groups: Array<{ exceptionType: string; rootCause?: string }>;
      fileStats?: { exists: boolean; sizeBytes: number };
    };
    expect(errJson.uniqueErrors).toBeGreaterThanOrEqual(1);
    expect(errJson.groups[0].exceptionType).toBe("java.lang.IllegalStateException");
    expect(errJson.groups[0].rootCause).toContain("ConnectException");
    expect(errJson.fileStats?.exists).toBe(true);
    expect(errJson.fileStats?.sizeBytes).toBeGreaterThan(0);

    // Check /api/logs/download
    const dlRes = await fetch(
      `${base}/api/logs/download?projectRoot=${encodeURIComponent(projDir)}&serviceName=order-service`
    );
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-disposition")).toContain("attachment;");
    const dlText = await dlRes.text();
    expect(dlText).toContain("Inventory lock failed");

    // Check MCP get_logs with errorsOnly: true
    const daemonClient = new DaemonClient({ port: st.port, autoStart: false });
    const mcpServer = createSpringMcpServer({ client: daemonClient });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "log-test", version: "1.0.0" });
    await Promise.all([mcpServer.connect(sT), mcp.connect(cT)]);

    const mcpLogsRes = await mcp.callTool({
      name: "get_logs",
      arguments: { serviceName: "order-service", errorsOnly: true },
    });
    const mcpLogsJson = JSON.parse(
      (mcpLogsRes.content as Array<{ type: string; text: string }>)[0].text
    );
    expect(mcpLogsJson.errorSummary.uniqueErrors).toBeGreaterThanOrEqual(1);
    expect(mcpLogsJson.logs.every((l: string) => l.includes("[ERROR]"))).toBe(true);
    await mcp.close();

    // Check /api/logs/clear
    const clearRes = await fetch(`${base}/api/logs/clear`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectRoot: projDir, serviceName: "order-service" }),
    });
    expect(clearRes.status).toBe(200);

    const afterClear = await fetch(
      `${base}/api/logs/errors?projectRoot=${encodeURIComponent(projDir)}&serviceName=order-service`
    );
    const afterJson = (await afterClear.json()) as { uniqueErrors: number; fileStats?: { exists: boolean } };
    expect(afterJson.uniqueErrors).toBe(0);
    expect(afterJson.fileStats?.exists).toBe(false);
  });
});
