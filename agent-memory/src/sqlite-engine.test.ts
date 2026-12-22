import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { SqliteMemoryEngine, type AsyncMemoryRetriever } from "./sqlite-engine.js";
import { encodeEntity, encodeEpisodic } from "./content.js";

test("model proposals are versioned and audited across database instances", async () => {
  const root = mkdtempSync(join(tmpdir(), "zero-memory-"));
  const path = join(root, "memory.sqlite");
  const a = new SqliteMemoryEngine(path);
  const b = new SqliteMemoryEngine(path);
  try {
    const first = a.propose({ content: "偏好中文", sessionId: "s1", runId: "r1" });
    const second = b.propose({
      content: "偏好简体中文",
      sessionId: "s2",
      runId: "r2",
      recordId: first.id,
      expectedVersion: first.version,
    });
    assert.throws(
      () =>
        a.propose({
          content: "stale",
          sessionId: "s3",
          runId: "r3",
          recordId: first.id,
          expectedVersion: first.version,
        }),
      /已经更新|版本/,
    );
    assert.throws(() => a.propose({ content: "bad", sessionId: "", runId: "r" }), /来源/);
    assert.equal((await a.search({ text: "简体", scopeKey: "global" }))[0]?.record.id, second.id);
    assert.equal((await a.search({ text: "偏好中文", scopeKey: "global" })).length, 0);
    assert.deepEqual(
      a.audit().map((item) => [item.sessionId, item.runId]),
      [
        ["s1", "r1"],
        ["s2", "r2"],
      ],
    );
    assert.equal((await a.list({ scopeKey: "global" })).length, 2);
  } finally {
    a.close();
    b.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("migration preserves existing records once and separates scopes", async () => {
  const engine = new SqliteMemoryEngine(":memory:");
  try {
    const record = {
      id: "old",
      content: "history",
      tags: [],
      confidence: 1,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      scopeKey: "project:p",
    };
    engine.migrate([record]);
    engine.migrate([{ ...record, id: "duplicate" }]);
    assert.equal((await engine.list({ scopeKey: "project:p" })).length, 1);
    assert.equal((await engine.list({ scopeKey: "global" })).length, 0);
  } finally {
    engine.close();
  }
});

test("legacy 3-table sqlite upgrades idempotently with columns, indexes, schema_version and 0700/0600 permissions", async () => {
  const root = mkdtempSync(join(tmpdir(), "zero-legacy-mem-"));
  const dir = join(root, "memory");
  const dbPath = join(dir, "memory.sqlite");
  // Simulate legacy 3-table schema before opening SqliteMemoryEngine
  const legacyDirDb = new SqliteMemoryEngine(dbPath);
  legacyDirDb.close();

  const rawRoot = mkdtempSync(join(tmpdir(), "zero-legacy-raw-"));
  const rawPath = join(rawRoot, "memory.sqlite");
  const rawDb = new DatabaseSync(rawPath);
  rawDb.exec(`
    CREATE TABLE memories(id TEXT PRIMARY KEY,content TEXT NOT NULL,tags TEXT NOT NULL,confidence REAL NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,scope_key TEXT NOT NULL,version INTEGER NOT NULL,superseded_by TEXT);
    CREATE TABLE memory_audit(id TEXT PRIMARY KEY,record_id TEXT NOT NULL,previous_id TEXT,source_session TEXT,source_run TEXT,kind TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE memory_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    INSERT INTO memories VALUES('m-legacy','旧偏好记录','["style"]',0.9,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','global',1,NULL);
  `);
  rawDb.close();

  const upgraded = new SqliteMemoryEngine(rawPath);
  try {
    const rec = await upgraded.get("m-legacy");
    assert.ok(rec);
    assert.equal(rec.origin, "legacy");
    assert.equal(rec.locked, false);
    assert.deepEqual(rec.meta, {});

    // Verify indexes & schema_version exist
    const verifyDb = new DatabaseSync(rawPath);
    try {
      const idxNames = (
        verifyDb.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>
      ).map((r) => r.name);
      assert.ok(idxNames.includes("idx_memories_scope_active"));
      assert.ok(idxNames.includes("idx_memories_expires"));
      const schemaRow = verifyDb
        .prepare("SELECT value FROM memory_meta WHERE key='schema_version'")
        .get() as { value: string };
      assert.equal(schemaRow.value, "2");
    } finally {
      verifyDb.close();
    }

    if (process.platform !== "win32") {
      assert.equal(statSync(rawRoot).mode & 0o777, 0o700);
      assert.equal(statSync(rawPath).mode & 0o777, 0o600);
    }

    // Pending proposals are physically isolated from list/search
    const pending = upgraded.createPendingProposal({
      scopeKey: "global",
      content: "待审批的新偏好",
      tags: ["style"],
      confidence: 0.85,
      sourceKind: "digital_twin_feedback",
    });
    assert.equal((await upgraded.list({ scopeKey: "global" })).length, 1);
    assert.equal((await upgraded.search({ text: "待审批", scopeKey: "global" })).length, 0);
    assert.equal(upgraded.listPendingProposals().length, 1);

    const approved = upgraded.approvePendingProposal(pending.proposalId);
    assert.equal(approved.origin, "user");
    assert.equal(approved.locked, true);
    assert.equal(upgraded.listPendingProposals().length, 0);
    assert.equal((await upgraded.search({ text: "待审批", scopeKey: "global" })).length, 1);
  } finally {
    upgraded.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(rawRoot, { recursive: true, force: true });
  }
});

test("hybrid scoring supports multi-term CN/EN queries, recency+confidence ranking, sync scorer, and async retriever with expiry filtering", async () => {
  const changedEvents: Array<{ id: string; action: string }> = [];
  let retrieverScores = new Map<string, number>();
  const retriever: AsyncMemoryRetriever = {
    async scoreBatch(_query, candidates) {
      const out = new Map<string, number>();
      for (const c of candidates) {
        const s = retrieverScores.get(c.id);
        if (s !== undefined) out.set(c.id, s);
      }
      return out;
    },
    onRecordChanged(record, action) {
      changedEvents.push({ id: record.id, action });
    },
  };

  const engine = new SqliteMemoryEngine(":memory:", {
    touchOnRead: false,
    scorer: (_q, rec) => (rec.tags.includes("boost") ? 0.95 : null),
    retriever,
  });
  try {
    const opsRec = await engine.write("部署 /data/provider 时需要先检查 docker-compose.yml 语法", {
      scopeKey: "global",
      tags: ["ops"],
    });
    const multiHit = await engine.search({ text: "provider 部署 docker 检查", scopeKey: "global" });
    assert.equal(multiHit.length, 1);
    assert.equal(multiHit[0].record.id, opsRec.id);
    assert.ok(multiHit[0].score > 0 && multiHit[0].score <= 1);

    // Recency + confidence ranking
    const highRec = await engine.write("发布规则统一检查", { scopeKey: "role:ops", confidence: 1.0 });
    const lowRec = await engine.write("发布规则旧版记录", { scopeKey: "role:ops", confidence: 0.4 });
    // Backdate lowRec by 60 days directly via internal db for realistic recency test
    const sixtyDaysAgo = new Date(Date.now() - 60 * 86_400_000).toISOString();
    (engine as unknown as { db: DatabaseSync }).db
      .prepare("UPDATE memories SET created_at=?, updated_at=? WHERE id=?")
      .run(sixtyDaysAgo, sixtyDaysAgo, lowRec.id);
    const ranked = await engine.search({ text: "发布规则", scopeKey: "role:ops" });
    assert.equal(ranked[0].record.id, highRec.id);
    assert.equal(ranked[1].record.id, lowRec.id);

    // Sync scorer fusion
    const boosted = await engine.write("完全不相关的文本", { scopeKey: "global", tags: ["boost"] });
    const scored = await engine.search({ text: "不存在的词", scopeKey: "global" });
    assert.equal(scored.length, 1);
    assert.equal(scored[0].record.id, boosted.id);
    assert.equal(scored[0].score, 0.95);
    assert.equal(scored[0].matchReason, "custom");

    // Async retriever fusion + expired record exclusion
    const validVec = await engine.write("语义候选记录", {
      scopeKey: "project:demo",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const expiredVec = await engine.write("已过期语义候选记录", {
      scopeKey: "project:demo",
      expiresAt: new Date(Date.now() - 3600_000).toISOString(),
    });
    retrieverScores = new Map([
      [validVec.id, 0.92],
      [expiredVec.id, 0.99],
    ]);
    const vecResults = await engine.search({ text: "无关查询", scopeKey: "project:demo" });
    assert.equal(vecResults.length, 1);
    assert.equal(vecResults[0].record.id, validVec.id);
    assert.equal(vecResults[0].score, 0.92);
    assert.equal(vecResults[0].matchReason, "custom");
    assert.ok(changedEvents.some((e) => e.id === validVec.id && e.action === "upsert"));
  } finally {
    engine.close();
  }
});

test("touchOnRead boosts confidence and hitCount without incrementing optimistic version", async () => {
  const engine = new SqliteMemoryEngine(":memory:");
  try {
    const rec = await engine.write("回复请使用要点列表", { scopeKey: "global", confidence: 0.8 });
    assert.equal(rec.version, 1);
    const hits = await engine.search({ text: "要点列表", scopeKey: "global" });
    assert.equal(hits.length, 1);
    const reloaded = await engine.get(rec.id);
    assert.ok(reloaded);
    assert.ok(Math.abs(reloaded.confidence - 0.85) < 1e-9);
    assert.equal(reloaded.version, 1);
    assert.equal(reloaded.meta.hitCount, 1);
  } finally {
    engine.close();
  }

  const pureRead = new SqliteMemoryEngine(":memory:", { touchOnRead: false });
  try {
    const rec = await pureRead.write("纯读测试记录", { scopeKey: "global", confidence: 0.7 });
    await pureRead.search({ text: "纯读测试", scopeKey: "global" });
    const reloaded = await pureRead.get(rec.id);
    assert.equal(reloaded?.confidence, 0.7);
    assert.equal(reloaded?.updatedAt, rec.updatedAt);
  } finally {
    pureRead.close();
  }
});

test("maybeDecay throttles across restarts, exempts locked/persistent/entity, and cleans expired/session/overflow", async () => {
  const root = mkdtempSync(join(tmpdir(), "zero-decay-"));
  const path = join(root, "memory.sqlite");
  const e1 = new SqliteMemoryEngine(path, { maxPerScope: 100 });
  try {
    const normal = await e1.write("普通经验", { scopeKey: "global", confidence: 0.8 });
    const locked = await e1.write("用户锁定经验", { scopeKey: "global", confidence: 0.8, origin: "user", locked: true });
    const persistent = await e1.write("持久化经验", { scopeKey: "role:ops", tags: ["persistent"], confidence: 0.8 });
    const expired = await e1.write("过期临时事实", {
      scopeKey: "global",
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
    });
    const oldSession = await e1.write("旧会话锚点", { scopeKey: "session:old" });

    // Backdate oldSession > 30 days
    const fortyDaysAgo = new Date(Date.now() - 40 * 86_400_000).toISOString();
    (e1 as unknown as { db: DatabaseSync }).db
      .prepare("UPDATE memories SET updated_at=? WHERE id=?")
      .run(fortyDaysAgo, oldSession.id);

    // Insert 105 non-persistent non-locked records in role:ops
    for (let i = 0; i < 105; i++) {
      await e1.write(`ops 经验条目 #${i}`, {
        scopeKey: "role:ops",
        confidence: 0.2 + (i / 200),
      });
    }

    const decayed = await e1.maybeDecay(0.9);
    assert.ok(decayed >= 1);
    assert.ok(Math.abs((await e1.get(normal.id))!.confidence - 0.72) < 1e-9);
    assert.equal((await e1.get(locked.id))!.confidence, 0.8);
    assert.equal((await e1.get(persistent.id))!.confidence, 0.8);
    assert.equal(await e1.get(expired.id), null);
    assert.equal(await e1.get(oldSession.id), null);

    const remainingOps = await e1.list({ scopeKey: "role:ops", includeSuperseded: false });
    // 100 evictable + 1 persistent = 101
    assert.equal(remainingOps.length, 101);
    assert.ok(remainingOps.some((r) => r.id === persistent.id));

    // Within throttle window -> 0
    assert.equal(await e1.maybeDecay(0.9), 0);
  } finally {
    e1.close();
  }

  // Re-open same file -> persisted last_decay_at still throttles
  const e2 = new SqliteMemoryEngine(path);
  try {
    assert.equal(await e2.maybeDecay(0.9), 0);
  } finally {
    e2.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("propose deduplicates, merges EntityContent, resolves topicKey conflicts, and enforces locked protection", async () => {
  const engine = new SqliteMemoryEngine(":memory:");
  try {
    // 1. Near-duplicate dedupe
    const first = engine.propose({
      content: "发布前必须执行完整单元测试并检查构建产物",
      scopeKey: "role:ops",
      sessionId: "s1",
      runId: "r1",
    });
    const dup = engine.propose({
      content: "发布前必须执行完整单元测试并检查构建产物！",
      scopeKey: "role:ops",
      sessionId: "s1",
      runId: "r2",
    });
    assert.equal(dup.id, first.id);
    assert.equal(dup.deduplicated, true);
    assert.equal((await engine.list({ scopeKey: "role:ops", includeSuperseded: false })).length, 1);

    // 2. EntityContent merge by (scopeKey, entityType, entityName)
    const ent1 = engine.propose({
      content: encodeEntity({
        entityType: "user-preference",
        entityName: "writing-style",
        attributes: { tone: "concise" },
      }),
      scopeKey: "global",
      sessionId: "s1",
      runId: "r3",
    });
    const ent2 = engine.propose({
      content: encodeEntity({
        entityType: "user-preference",
        entityName: "writing-style",
        attributes: { format: "bullets" },
      }),
      scopeKey: "global",
      sessionId: "s1",
      runId: "r4",
    });
    assert.notEqual(ent2.id, ent1.id);
    const activeEntities = await engine.list({ scopeKey: "global", includeSuperseded: false });
    assert.equal(activeEntities.length, 1);
    assert.match(activeEntities[0].content, /"tone":"concise"/);
    assert.match(activeEntities[0].content, /"format":"bullets"/);

    // 3. topicKey conflict resolution
    const t1 = engine.propose({
      content: "回复尽量简短",
      scopeKey: "global",
      meta: { topicKey: "reply-style" },
      sessionId: "s1",
      runId: "r5",
    });
    const t2 = engine.propose({
      content: "回复请分步骤详细展开",
      scopeKey: "global",
      meta: { topicKey: "reply-style" },
      sessionId: "s1",
      runId: "r6",
    });
    assert.notEqual(t2.id, t1.id);
    const activeReply = (await engine.list({ scopeKey: "global", includeSuperseded: false })).filter(
      (r) => r.meta.topicKey === "reply-style",
    );
    assert.equal(activeReply.length, 1);
    assert.equal(activeReply[0].content, "回复请分步骤详细展开");

    // 4. setLocked blocks silent model overwrite, unlocking restores write
    await engine.setLocked(t2.id, true);
    assert.throws(
      () =>
        engine.propose({
          content: "模型企图静默改写",
          scopeKey: "global",
          meta: { topicKey: "reply-style" },
          sessionId: "s1",
          runId: "r7",
        }),
      /锁定/,
    );
    await engine.setLocked(t2.id, false);
    const t3 = engine.propose({
      content: "解锁后允许更新",
      scopeKey: "global",
      meta: { topicKey: "reply-style" },
      sessionId: "s1",
      runId: "r8",
    });
    assert.equal(t3.content, "解锁后允许更新");
  } finally {
    engine.close();
  }
});

test("correct, invalidate, chain-head revert, clearScope, and structured formatForPrompt", async () => {
  const engine = new SqliteMemoryEngine(":memory:");
  try {
    const base = engine.propose({
      content: "初版规则",
      scopeKey: "global",
      confidence: 0.8,
      sessionId: "s1",
      runId: "r1",
    });
    const corrected = await engine.correct(base.id, "用户纠偏后的规则");
    assert.equal(corrected.origin, "user");
    assert.equal(corrected.locked, true);
    assert.equal(corrected.confidence, 1);
    const oldReloaded = await engine.get(base.id);
    assert.equal(oldReloaded?.supersededBy, corrected.id);
    assert.ok(Math.abs((oldReloaded?.confidence ?? 0) - 0.4) < 1e-9);
    assert.ok(engine.audit().some((a) => a.recordId === corrected.id && a.kind === "user_correct"));

    // Locked record cannot be silently invalidated
    await assert.rejects(() => engine.invalidate(corrected.id, corrected.version), /锁定/);

    // Non-locked record can be invalidated and reverted back
    const modelRec = engine.propose({
      content: "过时配置项",
      scopeKey: "role:ops",
      sessionId: "s1",
      runId: "r2",
    });
    await engine.invalidate(modelRec.id, modelRec.version, { sessionId: "s1", runId: "r3" });
    assert.equal((await engine.search({ text: "过时配置项", scopeKey: "role:ops" })).length, 0);
    assert.equal((await engine.list({ scopeKey: "role:ops", includeSuperseded: false })).length, 0);

    const restoredFromInvalidate = await engine.revert(modelRec.id);
    assert.equal(restoredFromInvalidate.restored?.id, modelRec.id);
    assert.equal((await engine.list({ scopeKey: "role:ops", includeSuperseded: false })).length, 1);

    // Chain-head revert: A -> B -> C
    const a = engine.propose({ content: "版本A", scopeKey: "project:x", sessionId: "s", runId: "1" });
    const b = engine.propose({
      content: "版本B",
      scopeKey: "project:x",
      recordId: a.id,
      expectedVersion: a.version,
      sessionId: "s",
      runId: "2",
    });
    const c = engine.propose({
      content: "版本C",
      scopeKey: "project:x",
      recordId: b.id,
      expectedVersion: b.version,
      sessionId: "s",
      runId: "3",
    });

    // Middle node B cannot be reverted
    await assert.rejects(() => engine.revert(b.id), /链头/);
    // Head C can be reverted -> restores B
    const reverted = await engine.revert(c.id);
    assert.equal(reverted.restored?.id, b.id);
    const activeX = await engine.list({ scopeKey: "project:x", includeSuperseded: false });
    assert.equal(activeX.length, 1);
    assert.equal(activeX[0].id, b.id);

    // clearScope removes active records & pending proposals
    engine.createPendingProposal({ scopeKey: "project:x", content: "待审", sourceKind: "auto_reflect" });
    const cleared = await engine.clearScope("project:x");
    assert.equal(cleared, 1);
    assert.equal((await engine.list({ scopeKey: "project:x" })).length, 0);
    assert.equal(engine.listPendingProposals({ scopeKey: "project:x" }).length, 0);

    // formatForPrompt structured rendering
    const entRec = await engine.write(
      encodeEntity({ entityType: "user-preference", entityName: "风格", attributes: { 语气: "直接" } }),
      { scopeKey: "global" },
    );
    const epiRec = await engine.write(
      encodeEpisodic({
        type: "episodic",
        taskType: "deploy",
        outcome: "success",
        taskDescription: "完成灰度发布",
        lessons: ["先备份配置再重启"],
      }),
      { scopeKey: "role:ops" },
    );
    const entMd = engine.formatForPrompt([{ record: entRec, score: 1, matchReason: "keyword" }], "entity");
    assert.match(entMd, /\*\*风格\*\*（user-preference）/);
    assert.match(entMd, /语气: 直接/);
    const epiMd = engine.formatForPrompt([{ record: epiRec, score: 1, matchReason: "keyword" }], "experience");
    assert.match(epiMd, /\[deploy\/success\] 完成灰度发布/);
    assert.match(epiMd, /教训: 先备份配置再重启/);
  } finally {
    engine.close();
  }
});
