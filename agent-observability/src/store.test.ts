/**
 * SqliteEventStore 单元测试（node:test）。
 * 覆盖：落盘回环、重启恢复、索引命中、eventId 冲突 fail-fast、
 * at 字典序时间比较、correlation AND 语义、时间边界、kinds 过滤、limit、导出逐行可解析。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteEventStore, removeSqliteFiles } from "./sqlite-event-store.js";
import type { AgentEvent } from "./index.js";

function tmpDb(): string {
  return join(mkdtempSync(join(tmpdir(), "obs-test-")), "events.sqlite");
}

function ev(partial: Partial<AgentEvent> & { eventId: string }): AgentEvent {
  return {
    kind: "tool.call",
    at: "2026-09-06T00:00:00.000Z",
    correlation: {},
    payload: {},
    ...partial,
  };
}

test("emit + query 落盘回环", () => {
  const db = tmpDb();
  const store = new SqliteEventStore(db);
  store.emit(ev({ eventId: "e1", kind: "log.entry", correlation: { taskId: "t1" }, payload: { level: "warn" } }));
  const out = store.query({ correlation: { taskId: "t1" } });
  assert.equal(out.length, 1);
  assert.equal(out[0].eventId, "e1");
  assert.equal(out[0].kind, "log.entry");
  assert.deepEqual(out[0].payload, { level: "warn" });
  store.close();
  removeSqliteFiles(db);
  rmSync(join(db, ".."), { recursive: true, force: true });
});

test("重启恢复（同路径重建实例）", () => {
  const db = tmpDb();
  const s1 = new SqliteEventStore(db);
  s1.emit(ev({ eventId: "e1", correlation: { sessionId: "s1" } }));
  s1.close();
  const s2 = new SqliteEventStore(db);
  assert.equal(s2.query({ correlation: { sessionId: "s1" } }).length, 1);
  s2.close();
  removeSqliteFiles(db);
  rmSync(join(db, ".."), { recursive: true, force: true });
});

test("eventId 冲突 fail-fast 报错", () => {
  const db = tmpDb();
  const store = new SqliteEventStore(db);
  store.emit(ev({ eventId: "dup" }));
  assert.throws(() => store.emit(ev({ eventId: "dup" })), /eventId conflict/);
  assert.equal(store.query({}).length, 1); // 保留第一条
  store.close();
  removeSqliteFiles(db);
  rmSync(join(db, ".."), { recursive: true, force: true });
});

test("correlation AND 语义（提列键 + JSON 键统一匹配）", () => {
  const db = tmpDb();
  const store = new SqliteEventStore(db);
  store.emit(ev({ eventId: "a", correlation: { taskId: "t1", role: "coder" } }));
  store.emit(ev({ eventId: "b", correlation: { taskId: "t1" } }));
  store.emit(ev({ eventId: "c", correlation: { taskId: "t2", role: "coder" } }));
  // 提列键 + JSON 键 AND
  assert.equal(store.query({ correlation: { taskId: "t1", role: "coder" } }).length, 1);
  // 仅提列键
  assert.equal(store.query({ correlation: { taskId: "t1" } }).length, 2);
  // 仅 JSON 键
  assert.equal(store.query({ correlation: { role: "coder" } }).length, 2);
  store.close();
  removeSqliteFiles(db);
  rmSync(join(db, ".."), { recursive: true, force: true });
});

test("时间范围含边界 + at 降序", () => {
  const db = tmpDb();
  const store = new SqliteEventStore(db);
  store.emit(ev({ eventId: "t1", at: "2026-09-06T00:00:00.000Z" }));
  store.emit(ev({ eventId: "t2", at: "2026-09-06T12:00:00.000Z" }));
  store.emit(ev({ eventId: "t3", at: "2026-09-07T00:00:00.000Z" }));
  // 含边界
  assert.equal(store.query({ since: "2026-09-06T00:00:00.000Z", until: "2026-09-07T00:00:00.000Z" }).length, 3);
  assert.equal(store.query({ since: "2026-09-06T00:00:01.000Z" }).length, 2);
  // 降序
  const desc = store.query({});
  assert.equal(desc[0].eventId, "t3");
  assert.equal(desc[2].eventId, "t1");
  store.close();
  removeSqliteFiles(db);
  rmSync(join(db, ".."), { recursive: true, force: true });
});

test("kinds 过滤 + limit", () => {
  const db = tmpDb();
  const store = new SqliteEventStore(db);
  for (let i = 0; i < 5; i++) {
    store.emit(ev({ eventId: `w${i}`, kind: "log.entry", at: `2026-09-06T00:00:0${i}.000Z` }));
    store.emit(ev({ eventId: `c${i}`, kind: "tool.call", at: `2026-09-06T00:00:0${i}.000Z` }));
  }
  assert.equal(store.query({ kinds: ["log.entry"] }).length, 5);
  assert.equal(store.query({ kinds: ["log.entry", "tool.call"] }).length, 10);
  assert.equal(store.query({ limit: 3 }).length, 3);
  store.close();
  removeSqliteFiles(db);
  rmSync(join(db, ".."), { recursive: true, force: true });
});

test("export 逐行可解析 JSONL", () => {
  const db = tmpDb();
  const store = new SqliteEventStore(db);
  store.emit(ev({ eventId: "e1", correlation: { taskId: "t1" }, payload: { a: 1 } }));
  store.emit(ev({ eventId: "e2", correlation: { taskId: "t1" }, payload: { b: 2 } }));
  const file = join(db, "..", "audit.jsonl");
  store.export({ correlation: { taskId: "t1" } }, file);
  const lines = readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
  for (const line of lines) {
    const parsed = JSON.parse(line) as AgentEvent;
    assert.ok(parsed.eventId && parsed.kind && parsed.at);
  }
  store.close();
  removeSqliteFiles(db);
  rmSync(join(db, ".."), { recursive: true, force: true });
});

test("prune 删除超期事件并返回条数", () => {
  const db = tmpDb();
  const store = new SqliteEventStore(db);
  store.emit(ev({ eventId: "old", at: "2026-01-01T00:00:00.000Z" }));
  store.emit(ev({ eventId: "new", at: "2026-09-06T00:00:00.000Z" }));
  assert.equal(store.prune("2026-06-01T00:00:00.000Z"), 1);
  assert.equal(store.query({}).length, 1);
  assert.equal(store.query({})[0].eventId, "new");
  store.close();
  removeSqliteFiles(db);
  rmSync(join(db, ".."), { recursive: true, force: true });
});
