/**
 * DefaultObservabilityStore 默认 30 天保留策略与只读 SQLite 健康检查单测
 * （platform-diagnostics-and-symbolication Tasks 1.3 / 1.4）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_OBSERVABILITY_RETENTION_DAYS,
  DefaultObservabilityStore,
  createAgentEvent,
  inspectSqliteDatabases,
  inspectSqliteHealth,
} from "./default-store.js";
import { SqliteEventStore } from "./sqlite-event-store.js";

test("DefaultObservabilityStore 默认 retentionDays=30，重启自动清理 35 天前事件并保留 5 天前事件", async () => {
  const dir = mkdtempSync(join(tmpdir(), "obs-retention-"));
  const dbPath = join(dir, "events.sqlite");
  try {
    const now = Date.now();
    const day35Ago = new Date(now - 35 * 86_400_000).toISOString();
    const day5Ago = new Date(now - 5 * 86_400_000).toISOString();

    // 先写入两条跨越 30 天阈值的历史记录
    const raw = new SqliteEventStore(dbPath);
    raw.emit(createAgentEvent({ eventId: "old-35d", kind: "tool.call", at: day35Ago, payload: { body: "expired" } }));
    raw.emit(createAgentEvent({ eventId: "recent-5d", kind: "tool.call", at: day5Ago, payload: { body: "keep" } }));
    raw.close();

    // 默认配置构造（不传 retentionDays → 默认 30 天）
    const store = new DefaultObservabilityStore({ dbPath });
    assert.equal(store.retentionDays, DEFAULT_OBSERVABILITY_RETENTION_DAYS);
    assert.equal(store.retentionDays, 30);

    const remaining = await store.query({});
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]!.eventId, "recent-5d");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DefaultObservabilityStore 支持显式覆写 retentionDays 与传 null 禁用清理", async () => {
  const dir = mkdtempSync(join(tmpdir(), "obs-retention-override-"));
  const dbPath = join(dir, "events.sqlite");
  try {
    const now = Date.now();
    const day45Ago = new Date(now - 45 * 86_400_000).toISOString();
    const day10Ago = new Date(now - 10 * 86_400_000).toISOString();

    const raw = new SqliteEventStore(dbPath);
    raw.emit(createAgentEvent({ eventId: "old-45d", kind: "log.entry", at: day45Ago, payload: {} }));
    raw.emit(createAgentEvent({ eventId: "mid-10d", kind: "log.entry", at: day10Ago, payload: {} }));
    raw.close();

    // retentionDays: null 禁用自动清理
    const sKeep = new DefaultObservabilityStore({ dbPath, retentionDays: null });
    assert.equal(sKeep.retentionDays, null);
    assert.equal((await sKeep.query({})).length, 2);
    sKeep.close();

    // retentionDays: 7 清理两条都超过 7 天的记录
    const s7 = new DefaultObservabilityStore({ dbPath, retentionDays: 7 });
    assert.equal(s7.retentionDays, 7);
    assert.equal((await s7.query({})).length, 0);
    s7.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspectSqliteHealth 只读检查返回 quickCheckOk、文件体积与表行数，且绝不泄露业务行正文", async () => {
  const dir = mkdtempSync(join(tmpdir(), "obs-health-"));
  const dbPath = join(dir, "events.sqlite");
  const missingPath = join(dir, "missing.sqlite");
  const corruptPath = join(dir, "corrupt.sqlite");
  try {
    const store = new DefaultObservabilityStore({ dbPath });
    await store.emit(
      createAgentEvent({
        eventId: "e-secret-body",
        kind: "log.entry",
        payload: { secretBodyMarker: "SHOULD_NEVER_APPEAR_IN_HEALTH_REPORT" },
      }),
    );

    // 活跃 WAL 模式下仍可只读体检
    const report = store.inspectHealth("events-db");
    assert.equal(report.label, "events-db");
    assert.equal(report.exists, true);
    assert.equal(report.quickCheckOk, true);
    assert.ok(report.dbSizeBytes > 0);
    assert.ok(report.tables.some((t) => t.name === "events" && t.rowCount === 1));
    assert.ok(!JSON.stringify(report).includes("SHOULD_NEVER_APPEAR_IN_HEALTH_REPORT"));
    store.close();

    // 缺失文件与损坏文件优雅降级不抛异常
    writeFileSync(corruptPath, "not-a-valid-sqlite-database-file");
    const reports = inspectSqliteDatabases([
      { label: "missing", dbPath: missingPath },
      { label: "corrupt", dbPath: corruptPath },
    ]);
    assert.equal(reports[0]!.exists, false);
    assert.equal(reports[0]!.quickCheckOk, true);
    assert.equal(reports[1]!.exists, true);
    assert.equal(reports[1]!.quickCheckOk, false);
    assert.ok(reports[1]!.error && reports[1]!.error.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
