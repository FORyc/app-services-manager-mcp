import { OperationHistory } from "../src/runtime/operationHistory.js";
import { redactSecrets } from "../src/runtime/redactSecrets.js";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DaemonServer } from "../src/daemon/server.js";
import { probeRuntime, ServiceManager } from "../src/runtime/serviceManager.js";
import * as ports from "../src/runtime/portOccupant.js";
import { afterEach, expect, it, vi } from "vitest";
import { RingLogBuffer } from "../src/runtime/logBuffer.js";

it("在缓存和回调之前遮盖凭据，分别跟踪标准输出和错误流中的私钥", () => {
  const buffer = new RingLogBuffer();
  expect(buffer.push("Bearer abc password=abc ghp_abc https://me:abc@host").message)
    .toBe("Bearer [REDACTED] password=[REDACTED] [REDACTED] https://[REDACTED]@host");
  buffer.push("-----BEGIN PRIVATE KEY-----");
  expect(buffer.push("普通日志", "stderr").message).toBe("普通日志");
  expect(buffer.push("abc").message).toBe("[REDACTED]");
  buffer.push("-----END PRIVATE KEY-----");
  expect(buffer.push("结束").message).toBe("结束");
});

it("分页隔离操作，限制行数和字节数，后续成功清除失败摘要", () => {
  const history = new OperationHistory();
  const target = { targetId: "甲", projectId: "乙", serviceId: "丙" };
  for (const [action, stage] of [["install", "install"], ["full_build", "build"], ["start", "start"], ["stop", "unknown"]] as const) {
    const record = history.begin(action, target, action);
    record.state = "running";
    history.context.run(action, () => {
      history.append("fatal EACCES password=abcdef");
      for (let i = 0; i < 301; i++) history.append("密".repeat(100));
    });
    history.finish(record, true, { exitCode: 7 });
    const page = history.page(action, 0, 1000)!;
    expect(Buffer.byteLength(page.lines.join("\n"))).toBeLessThanOrEqual(32768);
    expect(page.lines.length).toBeLessThanOrEqual(200);
    expect(page).toMatchObject({ hasMore: true, truncated: true, failureSummary: {
      stage, exitCode: 7, firstFatalError: "fatal EACCES password=[REDACTED]", suggestion: "检查当前用户的访问权限",
    } });
    expect(history.page(action, 0, 2, "其他服务")).toBeUndefined();
    expect(history.page(action, page.nextCursor, 1)?.nextCursor).toBe(page.nextCursor + 1);
  }
  history.finish(history.begin("成功", target, "start"), false);
  expect(history.snapshot(target.targetId).lastFailure).toBeNull();
  for (let i = 0; i < 100; i++) history.begin(String(i), target, "start");
  expect(history.page("成功")).toBeUndefined();
});

it("受管 Spring Boot 服务遇到 404 时仅推断的健康端点降级为端口监听", async () => {
  const service = { kind: "spring-boot" as const, port: 18080, actuatorBasePath: "/actuator" };
  vi.spyOn(ports, "listeningProcess").mockResolvedValue({ pid: 2 });
  vi.spyOn(ports, "listenerBelongsTo").mockResolvedValue(true);
  const fetch = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  const healthUrl = "http://127.0.0.1:18080/actuator/health";
  expect(await probeRuntime(service, "starting", 1)).toMatchObject({ readinessState: "port_listening", readinessEvidence: "port_listening" });
  expect(fetch).toHaveBeenCalledWith(new URL(healthUrl), expect.anything());
  expect(await probeRuntime({ ...service, readiness: { healthUrl } }, "starting", 1)).toMatchObject({ readinessState: "pending", readinessEvidence: "none" });
});

it("从异常消息提取脱敏且限长的单行失败原因", () => {
  const history = new OperationHistory();
  const op = history.begin("操作", { targetId: "甲", projectId: "乙", serviceId: "丙" }, "start");
  history.finish(op, true, new Error("  启动失败\npassword=abcdef " + "甲".repeat(300)));
  expect(history.snapshot("甲").lastFailure?.firstFatalError).toBe(("启动失败 password=[REDACTED] " + "甲".repeat(300)).slice(0, 300));
});

it.each(["Basic abc", "token=abc", "passwd=abc", "secret=abc", "api_key=abc", "apikey=abc",
  "GITHUB_TOKEN=abc", "ghp_abc", "sk-abc", "jdbc:mysql://user:abc@host", "jdbc:oracle:thin:user/abc@host"])("遮盖凭据 %s", value => {
  expect(redactSecrets(value)).not.toContain("abc");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("就绪探测区分未监听、归属未知、外部占用、端口监听与健康端点", async () => {
  const service = { kind: "go" as const, port: 18080, actuatorBasePath: "/actuator" };
  const listener = vi.spyOn(ports, "listeningProcess").mockResolvedValue(undefined);
  const owned = vi.spyOn(ports, "listenerBelongsTo").mockResolvedValue(undefined);
  const health = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", health);
  expect(await probeRuntime(service, "stopped")).toMatchObject({ readinessState: "unknown" });
  expect(await probeRuntime(service, "starting", 1)).toMatchObject({ readinessState: "pending" });
  listener.mockResolvedValue({ pid: 2 });
  expect(await probeRuntime(service, "running", 1)).toMatchObject({ readinessState: "unknown" });
  owned.mockResolvedValue(false);
  const configured = { ...service, readiness: { healthUrl: "http://127.0.0.1:18080/health" } };
  expect(await probeRuntime(configured, "running", 1)).toMatchObject({
    readinessState: "ownership_suspect", readinessEvidence: "pid_mismatch", ownershipSuspect: true, managedPid: 1, listenerPid: 2,
  });
  expect(health).not.toHaveBeenCalled();
  owned.mockResolvedValue(true);
  expect(await probeRuntime(service, "running", 1)).toMatchObject({ readinessState: "port_listening" });
  expect(await probeRuntime(configured, "running", 1)).toMatchObject({ readinessState: "ready", readinessEvidence: "health_endpoint" });
  health.mockResolvedValue(new Response(null, { status: 503 }));
  expect(await probeRuntime(configured, "running", 1)).toMatchObject({ readinessState: "pending" });
});

it("启动组在限时内公开等待进度，到期返回失败并保留中间件告警", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "asm-group-wait-"));
  const onStatusChange = vi.fn();
  const manager = new ServiceManager([root], { stateDir: root, callbacks: { onStatusChange } });
  try {
    await writeFile(path.join(root, ".app-services-mcp.yaml"), [
      "services:", "  sleeper:", "    modulePath: .", "    port: 1",
      "    command: " + JSON.stringify([process.execPath, "-e", "setInterval(() => {}, 1000)"]),
    ].join("\n"));

    const group = await manager.saveLaunchGroup({ name: "等待", projectRoot: root,
      members: [{ serviceName: "sleeper" }], readyTimeoutSec: 1 });
    const warning = { type: "redis" as const, name: "redis", host: "127.0.0.1", port: 6379, sourceFile: "application.yml" };
    vi.spyOn(manager, "collectMiddlewareWarnings").mockResolvedValue([warning]);
    const pending = manager.startLaunchGroup(group.id);
    expect(await pending).toMatchObject({ started: [], failed: [{ serviceName: "sleeper", reason: "等待就绪超时" }], middlewareWarnings: [warning] });
    expect(onStatusChange).toHaveBeenCalledWith(expect.objectContaining({
      waitingForService: "sleeper", waitTimeoutSec: 1, waitElapsedSec: expect.any(Number),
    }));
    expect((await manager.listServices(root))[0].waitingForService).toBeUndefined();
  } finally {
    await manager.shutdownAll();
    await rm(root, { recursive: true, force: true });
  }
});

it("守护进程的服务快照、操作摘要和两种日志入口关联同一次真实启动失败", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "asm-failure-"));
  const daemon = new DaemonServer({ stateDir: root, port: 0, initialProjects: [root], writeStateFile: false });
  try {
    await writeFile(path.join(root, ".app-services-mcp.yaml"), [
      "services:", "  demo:", "    modulePath: .", "    port: 1",
      "    command: " + JSON.stringify([process.execPath, "-e", "console.error('fatal password=credential');process.exitCode=7"]),
    ].join("\n"));
    const { port } = await daemon.start();
    const base = `http://127.0.0.1:${port}`;
    const start = await (await fetch(base + "/services/start", { method: "POST", body: JSON.stringify({ projectRoot: root, serviceName: "demo" }) })).json();
    const { opId } = start;
    expect(start).toMatchObject({ ready: false, exitCode: 7 });
    for (const route of [`/api/operations/${opId}`, `/api/operations/${opId}/logs`, `/api/services/demo/logs?opId=${opId}`]) {
      const page = await (await fetch(base + route)).json();
      expect(page).toMatchObject({ opId, failureSummary: { stage: "start", exitCode: 7, firstFatalError: "fatal password=[REDACTED]", suggestion: null } });
      expect(JSON.stringify(page)).not.toContain("credential");
    }
    const [service] = (await (await fetch(base + "/api/services")).json()).services;
    expect(service).toMatchObject({ lastOperation: { opId, outcome: "failed" }, lastFailure: { opId } });
    const health = await (await fetch(base + "/api/services/demo/health")).json();
    expect(health).toMatchObject({ readinessState: "unknown", processState: "failed" });
  } finally {
    await daemon.stop();
    await rm(root, { recursive: true, force: true });
  }
});


it("进程归属允许多级子进程，无法闭合或成环的进程表返回未知", () => {
  const table = "9 5\n5 3\n3 1\n7 1\n11 12\n12 11";
  expect(ports.belongsToProcessTree(3, 3, table)).toBe(true);
  expect(ports.belongsToProcessTree(3, 9, table)).toBe(true);
  expect(ports.belongsToProcessTree(3, 7, table)).toBe(false);
  expect(ports.belongsToProcessTree(3, 10, table)).toBeUndefined();
  expect(ports.belongsToProcessTree(3, 11, table)).toBeUndefined();
});

it("慢启动维持同一次操作，停止后旧查询不会注册项目", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "asm-slow-"));
  const daemon = new DaemonServer({ stateDir: root, port: 0, initialProjects: [root], writeStateFile: false });
  let listener: number | undefined;
  vi.spyOn(ports, "listeningProcess").mockImplementation(async () => listener ? { pid: listener } : undefined);
  vi.spyOn(ports, "listenerBelongsTo").mockResolvedValue(true);
  try {
    await writeFile(path.join(root, ".app-services-mcp.yaml"), [
      "services:", "  demo:", "    modulePath: .", "    port: 1",
      "    command: " + JSON.stringify([process.execPath, "-e", "console.error('ERROR nonfatal');setInterval(() => {}, 1000)"]),
    ].join("\n"));
    const { port } = await daemon.start();
    const base = "http://127.0.0.1:" + port;
    const post = async (action: string, args = {}) => (await fetch(base + "/services/" + action, {
      method: "POST", body: JSON.stringify({ projectRoot: root, serviceName: "demo", timeoutMs: 100, ...args }),
    })).json();
    const start = await post("start");
    expect(start).toMatchObject({ ready: false, monitoring: true, service: { status: "starting", lastFailure: null } });
    const duplicate = await post("start", { timeoutMs: 150 });
    expect(duplicate).toMatchObject({ opId: start.opId, deduplicated: true });
    await expect(daemon.manager.unregisterProject(root)).rejects.toThrow(/running/);
    listener = start.service.pid;
    await vi.waitFor(async () => {
      const record = await (await fetch(base + "/api/operations/" + start.opId)).json();
      expect(record.outcome).toBe("completed");
    }, { timeout: 12000, interval: 150 });
    expect((await daemon.manager.listServices(root))[0]).toMatchObject({ status: "running", lastFailure: null });
    listener = undefined;
    await post("stop");
    const again = await post("start");
    await post("stop");
    expect((await (await fetch(base + "/api/operations/" + again.opId)).json()).outcome).toBe("cancelled");
    await daemon.manager.unregisterProject(root);
    await Promise.all([daemon.manager.listServices(root), daemon.manager.rescanProject(root)]);
    expect(daemon.manager.getRegisteredProjects()).toEqual([]);
  } finally {
    await daemon.stop();
    await rm(root, { recursive: true, force: true });
  }
});

it("启动前刷新不会判失败，停止后迟到的准备结果不能覆盖新的进程", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "asm-preparing-"));
  const daemon = new DaemonServer({ stateDir: root, port: 0, initialProjects: [root], writeStateFile: false });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await writeFile(path.join(root, ".app-services-mcp.yaml"), [
      "services:", "  demo:", "    modulePath: .", "    port: 1",
      "    command: " + JSON.stringify([process.execPath, "-e", "setInterval(() => {}, 1000)"]),
    ].join("\n"));
    await daemon.start();
    const manager = daemon.manager;
    const prepare = vi.spyOn(manager as unknown as { ensureCompiledForDirectJavaLaunch(): Promise<void> }, "ensureCompiledForDirectJavaLaunch")
      .mockImplementationOnce(() => gate);
    const options = { projectRoot: root, serviceName: "demo", waitForReady: false };
    const old = manager.startService(options);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled(), { timeout: 5000 });
    expect((await manager.listServices(root))[0]).toMatchObject({ status: "starting", lastFailure: null });
    await expect(manager.unregisterProject(root)).rejects.toThrow(/running/);
    await manager.stopService(root, "demo");
    const next = await manager.startService(options);
    release();
    expect(await old).toMatchObject({ cancelled: true });
    expect((await manager.listServices(root))[0]).toMatchObject({ status: "starting", pid: next.service.pid });
    expect(daemon.systemLogger.sessionErrors).toBe(0);
  } finally {
    release();
    await daemon.stop();
    await rm(root, { recursive: true, force: true });
  }
});

it("旧启动的端口探测在重启后返回也不能改变新进程状态", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "asm-old-probe-"));
  const daemon = new DaemonServer({ stateDir: root, initialProjects: [root], port: 0, writeStateFile: false });
  const listener = vi.spyOn(ports, "listeningProcess").mockResolvedValue(undefined);
  vi.spyOn(ports, "listenerBelongsTo").mockResolvedValue(true);
  let release!: (value: { pid: number }) => void;
  const delayed = new Promise<{ pid: number }>(resolve => { release = resolve; });
  try {
    await writeFile(path.join(root, ".app-services-mcp.yaml"), [
      "services:", "  demo:", "    modulePath: .", "    port: 1",
      "    command: " + JSON.stringify([process.execPath, "-e", "setInterval(() => {}, 1000)"]),
    ].join("\n"));
    await daemon.start();
    const manager = daemon.manager;
    const options = { projectRoot: root, serviceName: "demo", waitForReady: false };
    const old = await manager.startService(options);
    let probing = false;
    listener.mockImplementationOnce(() => { probing = true; return delayed; });
    await vi.waitFor(() => expect(probing).toBe(true), { timeout: 5000 });
    const next = await manager.restartService(options);
    expect(next.service.pid).not.toBe(old.service.pid);
    release({ pid: old.service.pid! });
    await new Promise(resolve => setImmediate(resolve));
    expect((await manager.listServices(root))[0]).toMatchObject({ status: "starting", pid: next.service.pid });
  } finally {
    release({ pid: 0 });
    await daemon.stop();
    await rm(root, { recursive: true, force: true });
  }
});
