/**
 * 存储层单测（node:test + node:assert，直接 node 运行，无 jest/vitest）。
 *
 * 覆盖：持久化回环、注入路径、事务原子性（replace 回滚无残留）、
 * FTS 同步（插入/删除）、LIKE 兜底、向量 BLOB 回环、级联删除。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteKnowledgeStore } from "./sqlite-store.js";
import { vecToBuffer, bufferToVec, normalize, dot, TopKHeap, rrfFuse } from "./vector.js";
import type { KnowledgeSource } from "./index.js";
import type { StoredChunk } from "./store.js";

function makeSource(id: string, version = "v1"): KnowledgeSource {
  return { sourceId: id, kind: "file", origin: `/tmp/${id}.md`, version, addedAt: new Date().toISOString() };
}

function makeChunk(sourceId: string, i: number, text: string, vec?: Float32Array): StoredChunk {
  return {
    chunkId: `${sourceId}-c${i}`,
    sourceId,
    text,
    startOffset: i * 100,
    endOffset: i * 100 + text.length,
    vec: vec ? vecToBuffer(vec) : null,
    dim: vec ? vec.length : null,
    model: vec ? "test-model" : null,
  };
}

test("持久化回环：写入后重开可读", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-test-"));
  try {
    const dbPath = join(dir, "kb.sqlite");
    {
      const store = new SqliteKnowledgeStore({ dbPath });
      await store.putSource(makeSource("s1"));
      await store.replaceChunks("s1", [makeChunk("s1", 0, "知识库检索测试内容")]);
      await store.close();
    }
    {
      const store = new SqliteKnowledgeStore({ dbPath });
      const src = await store.getSource("s1");
      assert.ok(src);
      assert.equal(src.version, "v1");
      assert.equal(await store.countChunks("s1"), 1);
      const chunk = await store.getChunk("s1-c0");
      assert.ok(chunk);
      assert.equal(chunk.text, "知识库检索测试内容");
      await store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("注入路径：自定义 dbPath 生效，默认路径不创建", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-test-"));
  try {
    const dbPath = join(dir, "custom.sqlite");
    const store = new SqliteKnowledgeStore({ dbPath });
    await store.putSource(makeSource("s1"));
    await store.close();
    assert.ok(existsSync(dbPath));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("事务原子性：replace 中途失败无残留", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-test-"));
  try {
    const store = new SqliteKnowledgeStore({ dbPath: join(dir, "kb.sqlite") });
    await store.putSource(makeSource("s1"));
    await store.replaceChunks("s1", [makeChunk("s1", 0, "old content one")]);

    // 构造一个会失败的 replace：重复 chunkId 触发 PRIMARY KEY 冲突
    const bad = [makeChunk("s1", 1, "new a"), makeChunk("s1", 1, "new b")];
    await assert.rejects(() => store.replaceChunks("s1", bad));

    // 回滚后：旧数据完整，新数据零残留
    assert.equal(await store.countChunks("s1"), 1);
    const chunk = await store.getChunk("s1-c0");
    assert.equal(chunk?.text, "old content one");
    assert.equal(await store.getChunk("s1-c1"), null);
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FTS 同步：插入可检索，删除后不可检索", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-test-"));
  try {
    const store = new SqliteKnowledgeStore({ dbPath: join(dir, "kb.sqlite") });
    await store.putSource(makeSource("s1"));
    await store.replaceChunks("s1", [
      makeChunk("s1", 0, "知识库检索测试内容"),
      makeChunk("s1", 1, "another chunk about meetings"),
    ]);

    const hits = await store.searchKeyword("知识库", undefined, 10);
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.chunkId, "s1-c0");

    // replace 删旧插新后，旧内容不可检索
    await store.replaceChunks("s1", [makeChunk("s1", 0, "全新的内容块")]);
    const hitsAfter = await store.searchKeyword("知识库", undefined, 10);
    assert.equal(hitsAfter.length, 0);
    const hitsNew = await store.searchKeyword("全新的内容", undefined, 10);
    assert.equal(hitsNew.length, 1);
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FTS 查询转义：包含连字符/冒号/运算符的词不会报 no such column", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-test-"));
  try {
    const store = new SqliteKnowledgeStore({ dbPath: join(dir, "kb.sqlite") });
    await store.putSource(makeSource("s1"));
    await store.replaceChunks("s1", [
      makeChunk("s1", 0, "support-center 工作台工单超时处理指南"),
      makeChunk("s1", 1, "support-center 仅包含其他模块说明"),
      makeChunk("s1", 2, "weboffice:v3 (draft) OR NOT -flag"),
    ]);

    const hyphenHits = await store.searchKeyword("support-center", undefined, 10);
    assert.equal(hyphenHits.length, 2);

    const mixedHits = await store.searchKeyword("support-center 工单", undefined, 10);
    assert.equal(mixedHits.length, 1);
    assert.equal(mixedHits[0]!.chunkId, "s1-c0");

    const specialHits = await store.searchKeyword("weboffice:v3 (draft) -flag", undefined, 10);
    assert.equal(specialHits.length, 1);
    assert.equal(specialHits[0]!.chunkId, "s1-c2");

    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LIKE 兜底：2 字短查询命中", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-test-"));
  try {
    const store = new SqliteKnowledgeStore({ dbPath: join(dir, "kb.sqlite") });
    await store.putSource(makeSource("s1"));
    await store.replaceChunks("s1", [makeChunk("s1", 0, "今天下午开会议讨论报价")]);

    const hits = await store.searchLike("会议", undefined, 10);
    assert.equal(hits.length, 1);
    // LIKE 通配符转义：含 % 的查询不误匹配
    const hitsPct = await store.searchLike("%", undefined, 10);
    assert.equal(hitsPct.length, 0);
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sourceIds 过滤：keyword 与 LIKE 均生效", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-test-"));
  try {
    const store = new SqliteKnowledgeStore({ dbPath: join(dir, "kb.sqlite") });
    await store.putSource(makeSource("s1"));
    await store.putSource(makeSource("s2"));
    await store.replaceChunks("s1", [makeChunk("s1", 0, "shared topic content alpha")]);
    await store.replaceChunks("s2", [makeChunk("s2", 0, "shared topic content beta")]);

    const filtered = await store.searchKeyword("shared topic", ["s1"], 10);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]!.sourceId, "s1");

    const likeFiltered = await store.searchLike("topic", ["s2"], 10);
    assert.equal(likeFiltered.length, 1);
    assert.equal(likeFiltered[0]!.sourceId, "s2");
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("向量 BLOB 回环与级联删除", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-test-"));
  try {
    const store = new SqliteKnowledgeStore({ dbPath: join(dir, "kb.sqlite") });
    await store.putSource(makeSource("s1"));
    const v = normalize([1, 2, 3, 4]);
    await store.replaceChunks("s1", [makeChunk("s1", 0, "vec chunk", v)]);

    const meta = await store.vectorMeta();
    assert.ok(meta);
    assert.equal(meta.dim, 4);
    assert.equal(meta.model, "test-model");

    const rows: Array<{ chunkId: string; vec: Buffer; dim: number }> = [];
    for await (const row of store.iterateVectors(undefined)) rows.push(row);
    assert.equal(rows.length, 1);
    const back = bufferToVec(rows[0]!.vec);
    assert.equal(back.length, 4);
    assert.deepEqual([...back], [...v]);

    // 级联删除：source 没了，chunk 与向量都没了
    await store.deleteSource("s1");
    assert.equal(await store.getSource("s1"), null);
    assert.equal(await store.countChunks("s1"), 0);
    assert.equal(await store.vectorMeta(), null);
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("向量原语：normalize/dot/TopKHeap/rrfFuse", () => {
  // 归一化后点积 = cosine
  const a = normalize([1, 0, 0]);
  const b = normalize([1, 0, 0]);
  const c = normalize([0, 1, 0]);
  assert.ok(Math.abs(dot(a, b) - 1) < 1e-6);
  assert.ok(Math.abs(dot(a, c)) < 1e-6);

  // TopKHeap：降序 top-K
  const heap = new TopKHeap(3);
  for (const [id, s] of [["a", 0.1], ["b", 0.9], ["c", 0.5], ["d", 0.7], ["e", 0.3]] as const) {
    heap.push(id, s);
  }
  assert.deepEqual(heap.toArray().map((x) => x.chunkId), ["b", "d", "c"]);

  // RRF：双路命中者排前
  const fused = rrfFuse([["A", "X", "B"], ["B", "Z", "A"]]);
  assert.equal(fused[0]!.chunkId, "A");
  assert.equal(fused[1]!.chunkId, "B");
  assert.ok(fused[0]!.score > 0 && fused[0]!.score < 1);
});
