/**
 * 平台诊断底座综合单测（platform-diagnostics-and-symbolication Tasks 1.4 / 2.4 / 3.2）。
 *
 * 覆盖：
 * 1. PlatformContext 脱敏实时快照（启动即生效 + set/delete 自动刷新 + events.sqlite 零明文 + 30 天保留）；
 * 2. RollingJsonlLogger（10MB×5 滚动轮转、0o600 权限、首行 BuildFingerprint、双层脱敏、写盘失败静默降级）；
 * 3. 进程/Electron 宿主崩溃绑定、Worker 异常绑定、autoUpdater.logger、Renderer 令牌桶限流与 16KB 截断；
 * 4. DebugEscalationController（三构型默认级别、30 分钟手动提级与到期/重启过期自动复位、Ed25519 合法/多公钥/篡改/过期/超限/跨产品令牌校验）；
 * 5. exportDiagnosticBundle（标准 ZIP 解压校验、二次强脱敏、插件聚合与优雅跳过、环境与 SQLite 元数据、黑名单排除、.dmp 默认零包含与显式二次确认 Opt-In 上限 3 个）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { inflateRawSync } from "node:zlib";
import { FileSecretStore } from "@zero/agent-secrets/file-store";
import { createRedactor } from "@zero/agent-secrets/redactor";
import { createAgentEvent } from "@zero/agent-observability/store";
import { buildPlatformContext } from "./platform-context.js";
import {
  RollingJsonlLogger,
  attachProcessCrashHandlers,
  attachWorkerDiagnostics,
  createAutoUpdaterLogger,
  createBuildFingerprint,
  createRendererErrorReporter,
} from "./diagnostics-logger.js";
import {
  DebugEscalationController,
  signDebugEscalationToken,
} from "./debug-escalation.js";
import {
  exportDiagnosticBundle,
  formatDiagnosticBundleFilename,
} from "./diagnostic-bundle.js";

/** 轻量级 PKZIP 读取器（独立校验 createZipBuffer 产出的标准 ZIP 结构与文件内容） */
function readZipEntries(zipBuf: Buffer): Map<string, Buffer> {
  // 定位 EOCD (0x06054b50)
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, "ZIP EOCD signature missing");
  const entryCount = zipBuf.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  const out = new Map<string, Buffer>();
  let pos = centralDirOffset;
  for (let i = 0; i < entryCount; i++) {
    assert.equal(zipBuf.readUInt32LE(pos), 0x02014b50, "ZIP central dir signature");
    const method = zipBuf.readUInt16LE(pos + 10);
    const compressedSize = zipBuf.readUInt32LE(pos + 20);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const localOffset = zipBuf.readUInt32LE(pos + 42);
    const name = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50, "ZIP local header signature");
    const lNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const slice = zipBuf.subarray(dataStart, dataStart + compressedSize);
    const data = method === 0 ? Buffer.from(slice) : inflateRawSync(slice);
    out.set(name, data);
  }
  return out;
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. Task 1.4：PlatformContext 实时脱敏快照 & events.sqlite 零明文 & 30 天保留
// ═════════════════════════════════════════════════════════════════════════════

test("PlatformContext：启动即加载已有密钥快照 + 运行期 set() 自动刷新 + events.sqlite 零明文", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "diag-ctx-"));
  try {
    // 预先落盘一个已有密钥（模拟重启启动期）
    const existingSecret = "corp-internal-api-key-987654321";
    const preStore = new FileSecretStore({
      filePath: join(dataRoot, "secrets.enc"),
      machineId: "ctx-machine",
    });
    await preStore.set({ key: "model.custom.key", scope: "global" }, existingSecret);

    // 构造 PlatformContext，不手动调用 reload() 立即 emit 事件
    const ctx = buildPlatformContext({ dataRoot, machineId: "ctx-machine" });
    await ctx.observability.emit(
      createAgentEvent({
        eventId: "ev-startup",
        kind: "log.entry",
        payload: {
          msg: `used ${existingSecret} and Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig`,
        },
      }),
    );

    // 运行期通过 ctx.secrets.set() 新增密钥，紧接着写入事件（无需手工 reload）
    const runtimeSecret = "runtime-added-secret-alpha-777";
    await ctx.secrets.set({ key: "tool.new.token", scope: "global" }, runtimeSecret);
    await ctx.observability.emit(
      createAgentEvent({
        eventId: "ev-runtime",
        kind: "log.entry",
        payload: {
          msg: `calling with ${runtimeSecret} and wps_sid=V02Sabcdef123456`,
        },
      }),
    );

    const events = await ctx.observability.query({});
    assert.equal(events.length, 2);
    const serialized = JSON.stringify(events);
    assert.ok(!serialized.includes(existingSecret), "启动已有密钥已脱敏");
    assert.ok(!serialized.includes(runtimeSecret), "运行期新增密钥已自动刷新并脱敏");
    assert.ok(!serialized.includes("eyJhbGciOiJIUzI1NiJ9"), "L2 Bearer 已脱敏");
    assert.ok(!serialized.includes("V02Sabcdef123456"), "L2 wps_sid 已脱敏");

    // 校验磁盘上的 events.sqlite + WAL 原字节零明文残留
    const obsStore = ctx.observability as unknown as { close?: () => void };
    obsStore.close?.();
    for (const suffix of ["", "-wal", "-shm"]) {
      const f = join(dataRoot, "observability", `events.sqlite${suffix}`);
      if (existsSync(f)) {
        const raw = readFileSync(f);
        assert.ok(!raw.includes(Buffer.from(existingSecret, "utf8")), `events.sqlite${suffix} 不含启动密钥`);
        assert.ok(!raw.includes(Buffer.from(runtimeSecret, "utf8")), `events.sqlite${suffix} 不含新增密钥`);
      }
    }
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("PlatformContext：默认 30 天保留策略自动清理 35 天前审计事件", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "diag-ctx-ret-"));
  try {
    const ctx1 = buildPlatformContext({
      dataRoot,
      machineId: "ret-machine",
      observabilityRetentionDays: null, // 首次写入测试数据不清理
    });
    const now = Date.now();
    await ctx1.observability.emit(
      createAgentEvent({
        eventId: "old-35",
        kind: "task.started",
        at: new Date(now - 35 * 86_400_000).toISOString(),
        payload: {},
      }),
    );
    await ctx1.observability.emit(
      createAgentEvent({
        eventId: "fresh-5",
        kind: "task.started",
        at: new Date(now - 5 * 86_400_000).toISOString(),
        payload: {},
      }),
    );
    (ctx1.observability as unknown as { close?: () => void }).close?.();

    // 以默认配置重新构建 PlatformContext → 自动按 30 天清理
    const ctx2 = buildPlatformContext({ dataRoot, machineId: "ret-machine" });
    const rows = await ctx2.observability.query({});
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.eventId, "fresh-5");
    (ctx2.observability as unknown as { close?: () => void }).close?.();
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. Task 2.4：RollingJsonlLogger + 崩溃/Worker/Updater/Renderer + DebugEscalation
// ═════════════════════════════════════════════════════════════════════════════

test("RollingJsonlLogger：首行 BuildFingerprint、滚动轮转上限 5 个分片、0o600 权限、双层脱敏与静默降级", async () => {
  const dir = mkdtempSync(join(tmpdir(), "diag-roll-"));
  try {
    const logsDir = join(dir, "logs");
    const secretStore = new FileSecretStore({ filePath: join(dir, "secrets.enc"), machineId: "m" });
    await secretStore.set({ key: "model.key", scope: "global" }, "secret-token-for-logger-test");
    const redactor = createRedactor(secretStore);
    await redactor.reload();

    const fp = createBuildFingerprint({
      product: "code-studio",
      version: "0.2.0",
      buildId: "20261229-abc1234",
      gitSha: "abc1234",
      electronVersion: "35.7.5",
      profile: "internal-diag",
    });

    // 使用小阈值（1200B × 5）快速验证多轮滚动
    const logger = new RollingJsonlLogger({
      logsDir,
      fingerprint: fp,
      redact: (s) => redactor.redact(s),
      maxFileBytes: 1200,
      maxFiles: 5,
    });

    for (let i = 0; i < 35; i++) {
      const ok = logger.info("main", "test.tick", {
        msg: `seq=${i} secret=secret-token-for-logger-test bearer=Bearer my-live-bearer-token-9999 pad=${"x".repeat(120)}`,
      });
      assert.equal(ok, true);
    }

    const files = readdirSync(logsDir).filter((f) => f.startsWith("main.jsonl")).sort();
    assert.equal(files.length, 5, `保留分片总数应为 5（实测 ${files.join(", ")}）`);
    assert.ok(!existsSync(join(logsDir, "main.jsonl.5")), "不得超出 5 个分片");

    for (const file of files) {
      const fullPath = join(logsDir, file);
      if (process.platform !== "win32") {
        assert.equal(statSync(fullPath).mode & 0o777, 0o600, `${file} 权限必须 0600`);
      }
      const raw = readFileSync(fullPath, "utf8");
      assert.ok(!raw.includes("secret-token-for-logger-test"), `${file} 无 L1 明文`);
      assert.ok(!raw.includes("my-live-bearer-token-9999"), `${file} 无 L2 明文`);
      const lines = raw.trim().split("\n");
      assert.ok(lines.length >= 2);
      const first = JSON.parse(lines[0]!) as Record<string, unknown>;
      assert.equal(first.kind, "fingerprint", `${file} 第 1 行必须为 fingerprint`);
      assert.equal(first.buildId, "20261229-abc1234");
      assert.equal(first.product, "code-studio");
      assert.equal(first.profile, "internal-diag");
      for (const line of lines) JSON.parse(line); // 全部行必须是合法 JSON
    }

    // 写盘失败静默降级（把普通文件当作 logsDir 触发 ENOTDIR/EEXIST）
    const badPath = join(dir, "not-a-dir");
    writeFileSync(badPath, "blocker");
    const brokenLogger = new RollingJsonlLogger({
      logsDir: badPath,
      fingerprint: fp,
      redact: (s) => redactor.redact(s),
    });
    assert.equal(brokenLogger.error("main", "should.not.throw", { msg: "ok" }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("进程崩溃捕获、真实 Worker 异常捕获与 autoUpdater.logger 全部脱敏落盘对应通道", async () => {
  const dir = mkdtempSync(join(tmpdir(), "diag-hooks-"));
  try {
    const logsDir = join(dir, "logs");
    const fp = createBuildFingerprint({ product: "zero", buildId: "b-hooks-1", profile: "dev" });
    const store = new FileSecretStore({ filePath: join(dir, "secrets.enc"), machineId: "m" });
    const redactor = createRedactor(store);
    await redactor.reload();
    const logger = new RollingJsonlLogger({ logsDir, fingerprint: fp, redact: (s) => redactor.redact(s) });

    // 1. 进程 / app / window 事件绑定
    const fakeProc = new EventEmitter();
    const fakeApp = new EventEmitter();
    const fakeWin = Object.assign(new EventEmitter(), { id: 7 });
    const binding = attachProcessCrashHandlers({ logger, proc: fakeProc, app: fakeApp });
    binding.attachWindow(fakeWin, "main-window");

    fakeProc.emit("uncaughtExceptionMonitor", new Error("fatal sk-proj-AbCdEfGhIjKlMnOpQrSt"), "uncaughtException");
    fakeProc.emit("unhandledRejection", new Error("rejected https://bob:superPass123@git.corp.local/a.git"));
    fakeApp.emit("render-process-gone", {}, { id: 42 }, { reason: "crashed", exitCode: -1 });
    fakeApp.emit("child-process-gone", {}, { type: "Utility", reason: "oom", exitCode: 137 });
    fakeWin.emit("unresponsive");
    binding.dispose();

    // dispose 后再发事件不再记录
    fakeWin.emit("unresponsive");

    const mainLines = readFileSync(join(logsDir, "main.jsonl"), "utf8").trim().split("\n").slice(1).map((l) => JSON.parse(l));
    assert.equal(mainLines.length, 5);
    assert.deepEqual(
      mainLines.map((r) => r.event),
      [
        "process.uncaughtException",
        "process.unhandledRejection",
        "app.render-process-gone",
        "app.child-process-gone",
        "window.unresponsive",
      ],
    );
    assert.ok(mainLines[0].error.stack && mainLines[0].buildId === "b-hooks-1");
    assert.ok(!JSON.stringify(mainLines).includes("AbCdEfGhIjKlMnOpQrSt"));
    assert.ok(!JSON.stringify(mainLines).includes("superPass123"));

    // 2. 真实 worker_threads Worker 崩溃落盘 worker.jsonl
    const worker = new Worker(`throw new Error("worker boom Bearer secret-worker-jwt-99999");`, { eval: true });
    const detachWorker = attachWorkerDiagnostics(worker, { logger, workerName: "document-parser-worker" });
    await new Promise<void>((resolve) => worker.once("exit", () => resolve()));
    detachWorker();

    const workerRaw = readFileSync(join(logsDir, "worker.jsonl"), "utf8");
    assert.ok(workerRaw.includes("worker.error"));
    assert.ok(workerRaw.includes("worker.exit"));
    assert.ok(workerRaw.includes("document-parser-worker"));
    assert.ok(!workerRaw.includes("secret-worker-jwt-99999"));

    // 3. autoUpdater.logger 落盘 updater.jsonl
    const updaterLogger = createAutoUpdaterLogger(logger);
    updaterLogger.info("Checking for updates");
    updaterLogger.warn("Retry download with Authorization: Bearer updater-token-12345678");
    updaterLogger.error(new Error("Checksum mismatch"));
    updaterLogger.debug("Detailed delta block info");

    const updaterRaw = readFileSync(join(logsDir, "updater.jsonl"), "utf8");
    assert.ok(updaterRaw.includes("Checking for updates"));
    assert.ok(updaterRaw.includes("Checksum mismatch"));
    assert.ok(!updaterRaw.includes("updater-token-12345678"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Renderer 错误上报器：Schema 校验、16KB 截断与 20条/10s 令牌桶限流", async () => {
  const dir = mkdtempSync(join(tmpdir(), "diag-renderer-"));
  try {
    const logsDir = join(dir, "logs");
    const fp = createBuildFingerprint({ product: "code-studio", buildId: "b-ren", profile: "release-protected" });
    const store = new FileSecretStore({ filePath: join(dir, "secrets.enc"), machineId: "m" });
    const redactor = createRedactor(store);
    let clock = 1_700_000_000_000;
    const logger = new RollingJsonlLogger({
      logsDir,
      fingerprint: fp,
      redact: (s) => redactor.redact(s),
      now: () => clock,
    });
    const reporter = createRendererErrorReporter({ logger, now: () => clock });

    // 非法 payload 拒绝
    assert.deepEqual(reporter.report(null), { accepted: false, reason: "invalid-payload" });
    assert.deepEqual(reporter.report({ message: "missing kind" }), { accepted: false, reason: "invalid-payload" });

    // 超大 payload (> 16KB) 自动截断并脱敏
    const huge = reporter.report({
      kind: "error-boundary",
      message: "crash " + "A".repeat(20_000),
      stack: "Error: sk-proj-AbCdEfGhIjKlMnOpQrSt\n" + "at fn (app.js:1:1)\n".repeat(2000),
      componentStack: "in App\n".repeat(2000),
      windowId: 1,
    });
    assert.equal(huge.accepted, true);
    assert.equal(huge.truncated, true);

    // 连续上报到 20 条上限，第 21~40 条触发限流
    for (let i = 1; i < 20; i++) {
      assert.equal(reporter.report({ kind: "window-error", message: `err-${i}`, windowId: 1 }).accepted, true);
    }
    for (let i = 0; i < 20; i++) {
      assert.deepEqual(reporter.report({ kind: "window-error", message: `flood-${i}`, windowId: 1 }), {
        accepted: false,
        reason: "rate-limited",
      });
    }

    // 推进 10 秒窗口后恢复放行
    clock += 10_000;
    assert.equal(reporter.report({ kind: "window-error", message: "recovered", windowId: 1 }).accepted, true);

    const raw = readFileSync(join(logsDir, "renderer.jsonl"), "utf8");
    const records = raw.trim().split("\n").slice(1).map((l) => JSON.parse(l));
    // 20 accepted + 1 rate_limited summary + 1 recovered = 22
    assert.equal(records.length, 22);
    assert.ok(!raw.includes("AbCdEfGhIjKlMnOpQrSt"), "Renderer 堆栈同样经过脱敏");
    // 验证第一条超大记录落盘总字节严格受 16KB 约束
    const firstLineBytes = Buffer.byteLength(raw.trim().split("\n")[1]!, "utf8");
    assert.ok(firstLineBytes <= 16 * 1024, `单条截断后应严格 <= 16KB（实测 ${firstLineBytes}B）`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DebugEscalationController：三构型默认级别、30 分钟手动提级、重启过期复位与 Ed25519 令牌全场景校验", async () => {
  const dir = mkdtempSync(join(tmpdir(), "diag-esc-"));
  try {
    const logsDir = join(dir, "logs");
    const store = new FileSecretStore({ filePath: join(dir, "secrets.enc"), machineId: "m" });
    await store.set({ key: "model.key", scope: "global" }, "super-secret-in-debug-mode");
    const redactor = createRedactor(store);
    await redactor.reload();

    // 1. dev 与 internal-diag 默认即 DEBUG
    for (const profile of ["dev", "internal-diag"] as const) {
      const fp = createBuildFingerprint({ product: "zero", buildId: "b-1", profile });
      const logger = new RollingJsonlLogger({ logsDir, fingerprint: fp, redact: (s) => redactor.redact(s) });
      const ctrl = new DebugEscalationController({ logsDir, fingerprint: fp, logger });
      assert.equal(ctrl.getState().level, "debug");
      ctrl.dispose();
    }

    // 2. release-protected 默认 INFO；手动提级上限 30 分钟且到期自动复位
    let clock = 1_700_000_000_000;
    const { publicKey: pub1, privateKey: priv1 } = generateKeyPairSync("ed25519");
    const { publicKey: pub2, privateKey: priv2 } = generateKeyPairSync("ed25519");
    const { privateKey: attackerPriv } = generateKeyPairSync("ed25519");

    const fp = createBuildFingerprint({
      product: "zero",
      version: "0.2.5",
      buildId: "zero-build-42",
      profile: "release-protected",
    });
    const logger = new RollingJsonlLogger({
      logsDir,
      fingerprint: fp,
      redact: (s) => redactor.redact(s),
      now: () => clock,
    });
    const ctrl = new DebugEscalationController({
      logsDir,
      fingerprint: fp,
      logger,
      publicKeys: [pub1, pub2],
      now: () => clock,
    });

    assert.equal(ctrl.getState().level, "info");
    assert.equal(logger.debug("main", "hidden.before.escalation", { msg: "nope" }), false);

    // 申请 90 分钟会被硬上限截断到 30 分钟
    const manual = ctrl.activateManual(90);
    assert.equal(manual.active, true);
    assert.equal(manual.level, "debug");
    assert.equal(manual.source, "manual");
    assert.equal(manual.remainingMs, 30 * 60_000);
    assert.ok(existsSync(ctrl.stateFilePath), "持久化 .debug-escalation.json 存在");

    // 提级期间 DEBUG 可写入且双层脱敏依然强制生效
    assert.equal(
      logger.debug("main", "trace.during.debug", { msg: "key=super-secret-in-debug-mode Bearer live-tok-12345678" }),
      true,
    );
    const mainRaw = readFileSync(join(logsDir, "main.jsonl"), "utf8");
    assert.ok(mainRaw.includes("trace.during.debug"));
    assert.ok(!mainRaw.includes("super-secret-in-debug-mode"), "DEBUG 提级期间绝不放松 L1 脱敏");
    assert.ok(!mainRaw.includes("live-tok-12345678"), "DEBUG 提级期间绝不放松 L2 脱敏");

    // 模拟重启（未过期 → 恢复 DEBUG）
    ctrl.dispose();
    clock += 10 * 60_000;
    const ctrlRestartValid = new DebugEscalationController({
      logsDir,
      fingerprint: fp,
      logger,
      publicKeys: [pub1, pub2],
      now: () => clock,
    });
    assert.equal(ctrlRestartValid.getState().active, true);
    assert.equal(ctrlRestartValid.getState().level, "debug");
    ctrlRestartValid.dispose();

    // 模拟重启（已过 30 分钟 → 自动清除状态文件并复位为 INFO）
    clock += 21 * 60_000;
    const ctrlRestartExpired = new DebugEscalationController({
      logsDir,
      fingerprint: fp,
      logger,
      publicKeys: [pub1, pub2],
      now: () => clock,
    });
    assert.equal(ctrlRestartExpired.getState().active, false);
    assert.equal(ctrlRestartExpired.getState().level, "info");
    assert.ok(!existsSync(ctrlRestartExpired.stateFilePath), "过期持久化状态已自动清理");

    // 3. Ed25519 诊断令牌校验：合法（含多公钥轮换与 JSON 信封）
    const validToken = signDebugEscalationToken(
      {
        product: "zero",
        buildId: "zero-build-42",
        level: "debug",
        maxDurationMinutes: 15,
        expiresAt: new Date(clock + 20 * 60_000).toISOString(),
        tokenId: "tok-001",
      },
      priv2, // 使用第 2 把公钥对应的私钥，验证多公钥数组支持
      { format: "json", keyId: "k2" },
    );
    const okRes = ctrlRestartExpired.activateWithToken(validToken);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.state.active, true);
    assert.equal(okRes.state.source, "signed-token");
    assert.equal(okRes.state.remainingMs, 15 * 60_000);
    assert.equal(okRes.state.tokenId, "tok-001");

    // 满 15 分钟自动复位
    clock += 15 * 60_000;
    assert.equal(ctrlRestartExpired.getState().active, false);
    assert.equal(ctrlRestartExpired.getState().level, "info");

    // 4. 篡改签名 / 未知私钥 / 过期 / 超 30 分钟 / 跨产品 / buildId 不匹配 全部拒绝
    const forgedToken = signDebugEscalationToken(
      {
        product: "zero",
        level: "debug",
        maxDurationMinutes: 10,
        expiresAt: new Date(clock + 10 * 60_000).toISOString(),
      },
      attackerPriv,
    );
    assert.equal(ctrlRestartExpired.activateWithToken(forgedToken).ok, false);

    // 篡改合法令牌载荷
    const goodCompact = signDebugEscalationToken(
      {
        product: "zero",
        level: "debug",
        maxDurationMinutes: 10,
        expiresAt: new Date(clock + 10 * 60_000).toISOString(),
      },
      priv1,
    );
    const [, sigPart] = goodCompact.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        product: "zero",
        level: "debug",
        maxDurationMinutes: 30,
        expiresAt: new Date(clock + 30 * 60_000).toISOString(),
      }),
      "utf8",
    ).toString("base64url");
    assert.equal(ctrlRestartExpired.activateWithToken(`${tamperedPayload}.${sigPart}`).reason, "invalid_signature");

    // 过期令牌
    const expiredToken = signDebugEscalationToken(
      {
        product: "zero",
        level: "debug",
        maxDurationMinutes: 10,
        expiresAt: new Date(clock - 1000).toISOString(),
      },
      priv1,
    );
    assert.equal(ctrlRestartExpired.activateWithToken(expiredToken).reason, "token_expired");

    // maxDurationMinutes > 30 拒绝
    const overLimitToken = signDebugEscalationToken(
      {
        product: "zero",
        level: "debug",
        maxDurationMinutes: 31,
        expiresAt: new Date(clock + 60 * 60_000).toISOString(),
      },
      priv1,
    );
    assert.equal(ctrlRestartExpired.activateWithToken(overLimitToken).reason, "duration_exceeds_limit");

    // 跨产品拒绝
    const wrongProductToken = signDebugEscalationToken(
      {
        product: "code-studio",
        level: "debug",
        maxDurationMinutes: 10,
        expiresAt: new Date(clock + 10 * 60_000).toISOString(),
      },
      priv1,
    );
    assert.equal(ctrlRestartExpired.activateWithToken(wrongProductToken).reason, "product_mismatch");

    // buildId 不匹配拒绝
    const wrongBuildToken = signDebugEscalationToken(
      {
        product: "zero",
        buildId: "other-build",
        level: "debug",
        maxDurationMinutes: 10,
        expiresAt: new Date(clock + 10 * 60_000).toISOString(),
      },
      priv1,
    );
    assert.equal(ctrlRestartExpired.activateWithToken(wrongBuildToken).reason, "build_id_mismatch");

    // 全部拒绝后日志级别仍锁定为 INFO
    assert.equal(ctrlRestartExpired.getState().level, "info");
    ctrlRestartExpired.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. Task 3.2：一键导出脱敏诊断包与 .dmp 硬红线隔离
// ═════════════════════════════════════════════════════════════════════════════

test("exportDiagnosticBundle：二次强脱敏、白名单排除红线、插件聚合与默认绝不含 .dmp", async () => {
  const root = mkdtempSync(join(tmpdir(), "diag-bundle-"));
  try {
    const fakeHome = "/home/alice";
    const dataRoot = join(root, "data");
    const logsDir = join(dataRoot, "logs");
    const crashDir = join(root, "crashDumps");
    const pluginLogDir = join(dataRoot, "plugins-data", "wps-notifications", "logs");
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(join(crashDir, "completed"), { recursive: true });
    mkdirSync(pluginLogDir, { recursive: true });

    const ctx = buildPlatformContext({ dataRoot, machineId: "bundle-machine" });
    const l1Secret = "super-secret-bundle-key-888888";
    await ctx.secrets.set({ key: "model.openai.key", scope: "global" }, l1Secret);
    await ctx.observability.emit(
      createAgentEvent({
        eventId: "obs-1",
        kind: "model.request",
        payload: { prompt: "PRIVATE_SQLITE_USER_CHAT_BODY" },
      }),
    );

    // 故意在日志与插件日志中直接写入未脱敏残余明文，验证导出期二次强脱敏！
    writeFileSync(
      join(logsDir, "main.jsonl"),
      `{"kind":"fingerprint","buildId":"b-99"}\n{"msg":"leaked ${l1Secret} path=/home/alice/.zero Bearer residual-bearer-999999"}\n`,
    );
    writeFileSync(join(logsDir, ".debug-escalation.json"), JSON.stringify({ source: "manual", expiresAt: "2099-01-01T00:00:00Z" }));
    writeFileSync(join(pluginLogDir, "plugin.log"), "poll failed wps_sid=V02SPluginLeak123456 at /home/alice/work\n");

    // 放置应被绝对排除的敏感/源码/聊天文件
    writeFileSync(join(dataRoot, "chat-history.json"), JSON.stringify({ messages: ["TOP_SECRET_USER_CHAT_CONTENT"] }));
    writeFileSync(join(dataRoot, "secret-source.ts"), "export const x = 1;");

    // 放置 5 个 .dmp 文件（不同修改时间）
    const baseTime = 1_700_000_000;
    for (let i = 1; i <= 5; i++) {
      const p = join(crashDir, i <= 3 ? `crash-${i}.dmp` : `completed/crash-${i}.dmp`);
      writeFileSync(p, Buffer.from(`MDMP-FAKE-DUMP-${i}`));
      utimesSync(p, baseTime + i * 100, baseTime + i * 100);
    }

    const fp = createBuildFingerprint({
      product: "zero",
      version: "0.2.5",
      buildId: "zero-b99",
      gitSha: "deadbeef",
      profile: "release-protected",
    });

    // A. 默认导出（includeMinidumps 未传）
    const resDefault = await exportDiagnosticBundle({
      dataRoot,
      fingerprint: fp,
      redactor: ctx.redactor,
      outputDir: root,
      crashDumpsDir: crashDir,
      homeDir: fakeHome,
      username: "alice",
      now: () => new Date("2026-12-29T17:30:00.000Z"),
      environment: {
        installType: "installer",
        remoteTopology: [
          { kind: "ssh", host: "prod-db.corp.internal", ip: "10.20.30.40", username: "root", arch: "x64", status: "connected" },
        ],
      },
      pluginDiagProvider: {
        collect: () => [
          {
            id: "wps-notifications",
            version: "1.0.0",
            status: "running",
            enabled: true,
            meta: { apiKey: "should-be-redacted", cookieSid: "should-be-redacted", endpoint: "https://im.wps.cn" },
            logPath: join(pluginLogDir, "plugin.log"),
          },
        ],
      },
    });

    assert.ok(resDefault.outputPath.endsWith(formatDiagnosticBundleFilename("zero", new Date("2026-12-29T17:30:00.000Z"))));
    assert.deepEqual(resDefault.includedMinidumps, []);

    const zipEntries = readZipEntries(readFileSync(resDefault.outputPath));
    const names = [...zipEntries.keys()].sort();
    assert.ok(names.includes("build-fingerprint.json"));
    assert.ok(names.includes("logs/main.jsonl"));
    assert.ok(names.includes("plugins/summary.json"));
    assert.ok(names.includes("plugins/wps-notifications/plugin.log"));
    assert.ok(names.includes("environment.json"));
    assert.ok(names.includes("sqlite-health.json"));

    // 硬红线断言：无 .dmp、无 secrets.enc、无聊天文件、无源码、无 .debug-escalation.json
    for (const name of names) {
      assert.ok(!name.endsWith(".dmp") && !name.startsWith("crash-dumps/"), `默认导出绝不含 dmp: ${name}`);
      assert.ok(!name.includes("secrets.enc"), `绝不含 secrets.enc: ${name}`);
      assert.ok(!name.includes("chat-history"), `绝不含聊天记录: ${name}`);
      assert.ok(!name.endsWith(".ts") && !name.endsWith(".js"), `绝不含源码: ${name}`);
      assert.ok(!name.includes(".debug-escalation"), `绝不含内部状态文件: ${name}`);
    }

    // 全包解压内容零敏感明文断言
    const allText = [...zipEntries.values()].map((b) => b.toString("utf8")).join("\n");
    assert.ok(!allText.includes(l1Secret), "二次脱敏清除 L1 密钥");
    assert.ok(!allText.includes("residual-bearer-999999"), "二次脱敏清除 Bearer Token");
    assert.ok(!allText.includes("V02SPluginLeak123456"), "二次脱敏清除插件 wps_sid");
    assert.ok(!allText.includes("/home/alice"), "用户主目录已替换为 ~");
    assert.ok(!allText.includes("prod-db.corp.internal"), "SSH 主机名已不可逆哈希");
    assert.ok(!allText.includes("10.20.30.40"), "SSH IP 已不可逆哈希");
    assert.ok(!allText.includes("should-be-redacted"), "插件元数据敏感键已脱敏");
    assert.ok(!allText.includes("PRIVATE_SQLITE_USER_CHAT_BODY"), "SQLite 体检绝不含业务行正文");
    assert.ok(!allText.includes("TOP_SECRET_USER_CHAT_CONTENT"), "绝不含聊天文件正文");

    const envJson = JSON.parse(zipEntries.get("environment.json")!.toString("utf8"));
    assert.match(envJson.remoteTopology[0].host, /^host#[0-9a-f]{8}$/);
    assert.match(envJson.remoteTopology[0].ip, /^ip#[0-9a-f]{8}$/);
    assert.equal(envJson.remoteTopology[0].username, "<redacted>");

    const healthJson = JSON.parse(zipEntries.get("sqlite-health.json")!.toString("utf8"));
    assert.equal(healthJson[0].quickCheckOk, true);
    assert.ok(healthJson[0].tables.some((t: { name: string; rowCount: number }) => t.name === "events" && t.rowCount === 1));

    // B. 仅传 includeMinidumps: true 但未传 minidumpConfirmed: true → 仍拒绝附带任何 .dmp！
    const resUnconfirmed = await exportDiagnosticBundle({
      dataRoot,
      fingerprint: fp,
      redactor: ctx.redactor,
      outputPath: join(root, "unconfirmed.zip"),
      crashDumpsDir: crashDir,
      includeMinidumps: true,
      minidumpConfirmed: false,
    });
    assert.deepEqual(resUnconfirmed.includedMinidumps, []);
    const unconfirmedEntries = readZipEntries(readFileSync(resUnconfirmed.outputPath));
    assert.ok(![...unconfirmedEntries.keys()].some((n) => n.endsWith(".dmp") || n.startsWith("crash-dumps/")));
    assert.ok(![...unconfirmedEntries.keys()].some((n) => n.startsWith("plugins/")), "无 pluginDiagProvider 优雅跳过 plugins/");

    // C. 显式 includeMinidumps: true && minidumpConfirmed: true → 最多附带最近 3 个 .dmp
    const resConfirmed = await exportDiagnosticBundle({
      dataRoot,
      fingerprint: fp,
      redactor: ctx.redactor,
      outputPath: join(root, "confirmed.zip"),
      crashDumpsDir: crashDir,
      includeMinidumps: true,
      minidumpConfirmed: true,
    });
    assert.equal(resConfirmed.includedMinidumps.length, 3);
    assert.deepEqual(resConfirmed.includedMinidumps, [
      "crash-dumps/crash-5.dmp",
      "crash-dumps/crash-4.dmp",
      "crash-dumps/crash-3.dmp",
    ]);
    const confirmedEntries = readZipEntries(readFileSync(resConfirmed.outputPath));
    assert.equal(confirmedEntries.get("crash-dumps/crash-5.dmp")!.toString("utf8"), "MDMP-FAKE-DUMP-5");
    assert.equal(confirmedEntries.has("crash-dumps/crash-2.dmp"), false);

    (ctx.observability as unknown as { close?: () => void }).close?.();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
