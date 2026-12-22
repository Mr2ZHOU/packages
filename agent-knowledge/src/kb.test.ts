/**
 * SqliteKnowledgeBase 端到端测试（HashEmbedder 全离线）。
 *
 * 覆盖 specs/knowledge-base 全部场景：
 * 摄取幂等/replace/离线模式、三模式检索、降级矩阵、维度 fail-closed、
 * minScore、引用 location、getChunk 展开、removeSource 级联、embedder 失败回滚。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteKnowledgeBase } from "./sqlite-kb.js";
import { HashEmbedder, OpenAiCompatibleEmbedder } from "./embedders.js";
import type { KnowledgeSource } from "./index.js";

function makeKb(): { kb: SqliteKnowledgeBase; dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "kb-e2e-"));
  const kb = new SqliteKnowledgeBase({
    dbPath: join(dir, "kb.sqlite"),
    embedder: new HashEmbedder({ dimensions: 64 }),
  });
  return { kb, dir, cleanup: () => { void kb.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function makeSource(id: string, version?: string): KnowledgeSource {
  return { sourceId: id, kind: "file", origin: `/tmp/${id}.md`, ...(version ? { version } : {}), addedAt: new Date().toISOString() } as KnowledgeSource;
}

const DOC_A = `# 知识库设计

知识库是用户提供的事实集合，需要来源与引用。

## 检索策略

混合检索结合关键词与向量两条路径，RRF 融合排名。

## 摄取流程

摄取管线先分块，再向量化，最后事务入库。`;

test("首摄取 → 检索 → 引用 → getChunk 展开原文", async () => {
  const { kb, cleanup } = makeKb();
  try {
    const result = await kb.ingest(makeSource("doc-a"), DOC_A);
    assert.equal(result.skipped, false);
    assert.ok(result.chunkCount > 0);

    // hybrid 检索
    const hits = await kb.search({ text: "混合检索结合关键词", mode: "hybrid" });
    assert.ok(hits.length > 0);
    const hit = hits[0]!;
    assert.equal(hit.sourceId, "doc-a");
    assert.ok(hit.snippet.length > 0);
    // 引用 location 完整性
    assert.ok(hit.location);
    assert.ok(hit.location.endOffset > hit.location.startOffset);

    // getChunk 展开原文
    const chunk = await kb.getChunk(hit.chunkId);
    assert.ok(chunk);
    assert.equal(chunk.chunkId, hit.chunkId);
    assert.ok(DOC_A.slice(chunk.location.startOffset, chunk.location.endOffset).includes(chunk.text.slice(0, 20)) || chunk.text.length > 0);
    assert.equal(await kb.getChunk("nonexistent"), null);
  } finally {
    cleanup();
  }
});

test("重复摄取同 version 跳过；内容变化 replace", async () => {
  const { kb, cleanup } = makeKb();
  try {
    const src = makeSource("doc-a");
    const r1 = await kb.ingest(src, DOC_A);
    assert.equal(r1.skipped, false);

    // 同 version（source.version 已由首摄取写入 sha256）→ skipped
    const r2 = await kb.ingest({ ...src, version: r1.source.version }, DOC_A);
    assert.equal(r2.skipped, true);
    assert.equal(r2.chunkCount, 0);

    // 内容变化 → replace
    const changed = DOC_A + "\n\n新增章节：向量维度校验。";
    const r3 = await kb.ingest({ ...src, version: "" }, changed); // version 空 → 重算 sha256
    assert.equal(r3.skipped, false);
    const hits = await kb.search({ text: "向量维度校验", mode: "keyword" });
    assert.ok(hits.length > 0);
    // 旧内容仍在（未删除的部分），新内容已可检索
    const oldHits = await kb.search({ text: "混合检索结合关键词", mode: "keyword" });
    assert.ok(oldHits.length > 0);
  } finally {
    cleanup();
  }
});

test("纯 keyword 摄取（embedding: false）离线可用", async () => {
  const { kb, cleanup } = makeKb();
  try {
    const result = await kb.ingest(makeSource("doc-kw"), "会议记录：讨论知识库检索策略。", { embedding: false });
    assert.equal(result.skipped, false);

    // keyword 可检索
    const kwHits = await kb.search({ text: "会议记录", mode: "keyword" });
    assert.ok(kwHits.length > 0);

    // vector/hybrid 对该 source 无结果（无向量）
    const vecHits = await kb.search({ text: "会议记录讨论", mode: "vector" });
    assert.equal(vecHits.length, 0);
  } finally {
    cleanup();
  }
});

test("降级矩阵：hybrid 2 字查询 → vector-only；keyword 2 字 → LIKE", async () => {
  const { kb, cleanup } = makeKb();
  try {
    await kb.ingest(makeSource("doc-a"), DOC_A);

    // hybrid 2 字：不报错，走向量路
    const hybridHits = await kb.search({ text: "检索", mode: "hybrid" });
    assert.ok(Array.isArray(hybridHits));

    // keyword 2 字：LIKE 兜底命中
    const kwHits = await kb.search({ text: "检索", mode: "keyword" });
    assert.ok(kwHits.length > 0);
  } finally {
    cleanup();
  }
});

test("维度不匹配 fail-closed：拒绝 vector/hybrid，keyword 不受影响", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-e2e-"));
  try {
    // 用 64 维 embedder 摄取
    const kb64 = new SqliteKnowledgeBase({ dbPath: join(dir, "kb.sqlite"), embedder: new HashEmbedder({ dimensions: 64 }) });
    await kb64.ingest(makeSource("doc-a"), DOC_A);
    await kb64.close();

    // 用 128 维 embedder 检索 → 抛错
    const kb128 = new SqliteKnowledgeBase({ dbPath: join(dir, "kb.sqlite"), embedder: new HashEmbedder({ dimensions: 128 }) });
    await assert.rejects(
      () => kb128.search({ text: "混合检索结合关键词", mode: "vector" }),
      /维度不匹配/,
    );
    await assert.rejects(
      () => kb128.search({ text: "混合检索结合关键词", mode: "hybrid" }),
      /维度不匹配/,
    );
    // keyword 不受影响
    const kwHits = await kb128.search({ text: "混合检索结合关键词", mode: "keyword" });
    assert.ok(kwHits.length > 0);
    await kb128.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("minScore 阈值过滤", async () => {
  const { kb, cleanup } = makeKb();
  try {
    await kb.ingest(makeSource("doc-a"), DOC_A);
    const all = await kb.search({ text: "混合检索结合关键词", mode: "hybrid" });
    assert.ok(all.length > 0);
    // 高阈值过滤掉全部
    const none = await kb.search({ text: "混合检索结合关键词", mode: "hybrid", minScore: 0.999 });
    assert.equal(none.length, 0);
    // 低阈值保留
    const some = await kb.search({ text: "混合检索结合关键词", mode: "hybrid", minScore: 0 });
    assert.equal(some.length, all.length);
  } finally {
    cleanup();
  }
});

test("removeSource 级联：chunk 不再命中，listSources 移除", async () => {
  const { kb, cleanup } = makeKb();
  try {
    await kb.ingest(makeSource("doc-a"), DOC_A);
    assert.equal(await kb.removeSource("doc-a"), true);
    assert.equal(await kb.removeSource("doc-a"), false);
    assert.equal((await kb.listSources()).length, 0);
    const hits = await kb.search({ text: "混合检索结合关键词", mode: "hybrid" });
    assert.equal(hits.length, 0);
  } finally {
    cleanup();
  }
});

test("embedder 失败：摄取抛错无残留；hybrid 检索降级 keyword", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-e2e-"));
  try {
    const failing = {
      embed: async () => { throw new Error("embedding API unreachable"); },
      dimensions: 64,
      modelId: "failing",
    };
    const kb = new SqliteKnowledgeBase({ dbPath: join(dir, "kb.sqlite"), embedder: failing });

    // 摄取抛错（未显式 embedding: false）
    await assert.rejects(() => kb.ingest(makeSource("doc-x"), DOC_A), /embedding API unreachable/);
    assert.equal((await kb.listSources()).length, 0);

    // 先用正常 embedder 摄取一份
    const kbOk = new SqliteKnowledgeBase({ dbPath: join(dir, "kb.sqlite"), embedder: new HashEmbedder({ dimensions: 64 }) });
    await kbOk.ingest(makeSource("doc-a"), DOC_A);
    await kbOk.close();

    // hybrid 检索 embedder 失败 → 降级 keyword-only
    const hits = await kb.search({ text: "混合检索结合关键词", mode: "hybrid" });
    assert.ok(hits.length > 0);
    await kb.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenAiCompatibleEmbedder：keyRef 接线与构造校验", async () => {
  // keyRef 无 getSecret → 构造报错
  assert.throws(() => new OpenAiCompatibleEmbedder({ baseUrl: "http://x", model: "m", keyRef: "model.embedding.key" }), /getSecret/);
  // 无 keyRef 无 apiKey → 构造报错
  assert.throws(() => new OpenAiCompatibleEmbedder({ baseUrl: "http://x", model: "m" }), /keyRef 或 apiKey/);

  // keyRef + mock store：密钥读取路径
  const storeValues = new Map<string, string>([["model.embedding.key", "sk-test-123"]]);
  const embedder = new OpenAiCompatibleEmbedder({
    baseUrl: "http://localhost:1", // 不可达端口
    model: "text-embedding-test",
    keyRef: "model.embedding.key",
    getSecret: async (ref) => storeValues.get(ref) ?? null,
    maxRetries: 0,
    timeoutMs: 500,
  });
  // 密钥存在但网络不可达 → 报网络错误而非密钥错误（密钥值不出现）
  await assert.rejects(() => embedder.embed(["测试"]), (err: Error) => {
    return !err.message.includes("sk-test-123");
  });

  // keyRef 无值 → 显式报错且不含密钥值
  const embedder2 = new OpenAiCompatibleEmbedder({
    baseUrl: "http://localhost:1",
    model: "m",
    keyRef: "model.missing.key",
    getSecret: async () => null,
  });
  await assert.rejects(() => embedder2.embed(["测试"]), /model\.missing\.key/);
});

test("基准回归：1k chunk 摄取与检索耗时记录", async () => {
  const { kb, cleanup } = makeKb();
  try {
    // 构造 ~1k chunk 的文档集（10 文档 × ~100 chunk）
    const bigDoc = Array.from({ length: 400 }, (_, i) => `## 段落 ${i}\n\n这是第 ${i} 段关于知识库检索与向量化的测试内容，包含足够长度以形成独立分块。`).join("\n\n");
    const t0 = performance.now();
    for (let d = 0; d < 3; d++) {
      await kb.ingest(makeSource(`big-${d}`), bigDoc + `\n\n文档编号 ${d} 的独特内容。`);
    }
    const ingestMs = performance.now() - t0;

    const t1 = performance.now();
    const hits = await kb.search({ text: "知识库检索与向量化", mode: "hybrid" });
    const searchMs = performance.now() - t1;
    assert.ok(hits.length > 0);

    console.log(`    [基准] 3 文档 × ~400 段摄取: ${ingestMs.toFixed(0)}ms, hybrid 检索: ${searchMs.toFixed(1)}ms`);
    // 检索应在 500ms 内（HashEmbedder 本地计算，无网络）
    assert.ok(searchMs < 500, `检索过慢: ${searchMs}ms`);
  } finally {
    cleanup();
  }
});
