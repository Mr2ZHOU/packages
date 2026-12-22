/**
 * SqliteKnowledgeBase — KnowledgeBase 契约完整实现（design 决策 1/2/3/4/6）。
 *
 * 编排层：chunker → embedding（可关）→ store 事务 replace；
 * 检索：FTS5 trigram + 预归一化向量点积 → RRF 融合 + 降级矩阵。
 */

import { createHash, randomUUID } from "node:crypto";
import type {
  KnowledgeBase,
  KnowledgeSource,
  KnowledgeChunk,
  KnowledgeCitation,
  IngestionResult,
  IngestionOptions,
  KnowledgeSearchInput,
  EmbeddingProvider,
} from "./index.js";
import type { KnowledgeStore, StoredChunk } from "./store.js";
import { SqliteKnowledgeStore } from "./sqlite-store.js";
import { chunkText, type ChunkerOptions } from "./chunker.js";
import { normalize, bufferToVec, dot, TopKHeap, rrfFuse } from "./vector.js";

export interface SqliteKnowledgeBaseOptions {
  /** 数据库文件路径；默认 ~/.zero/knowledge/kb.sqlite */
  dbPath?: string;
  /** 向量化 provider；不传则仅支持 keyword 摄取/检索 */
  embedder?: EmbeddingProvider;
  /** chunker 默认参数（可被每次 ingest 的 IngestionOptions 覆盖） */
  chunkerDefaults?: ChunkerOptions;
  /** 检索默认 limit（默认 10） */
  defaultLimit?: number;
}

const RRF_K = 60;

export class SqliteKnowledgeBase implements KnowledgeBase {
  private readonly store: KnowledgeStore;
  private readonly embedder?: EmbeddingProvider;
  private readonly chunkerDefaults: ChunkerOptions;
  private readonly defaultLimit: number;

  constructor(options: SqliteKnowledgeBaseOptions = {}) {
    this.store = new SqliteKnowledgeStore({ dbPath: options.dbPath });
    this.embedder = options.embedder;
    this.chunkerDefaults = options.chunkerDefaults ?? {};
    this.defaultLimit = options.defaultLimit ?? 10;
  }

  // ── ingest ──

  async ingest(source: KnowledgeSource, content: string, options?: IngestionOptions): Promise<IngestionResult> {
    // version 幂等：同 sourceId 同 version → skipped（零写入）
    const version = source.version || sha256(content);
    const existing = await this.store.getSource(source.sourceId);
    if (existing && existing.version === version) {
      return { source: existing, chunkCount: 0, skipped: true };
    }

    // chunking
    const chunks = chunkText(content, {
      ...this.chunkerDefaults,
      ...(options?.maxChunkSize !== undefined ? { maxChunkSize: options.maxChunkSize } : {}),
      ...(options?.minChunkSize !== undefined ? { minChunkSize: options.minChunkSize } : {}),
      ...(options?.overlap !== undefined ? { overlap: options.overlap } : {}),
    });

    // embedding（可关；失败抛错 → 事务未开始，无残留）
    const useEmbedding = options?.embedding !== false && this.embedder !== undefined;
    let vectors: Float32Array[] = [];
    if (useEmbedding) {
      const raw = await this.embedder!.embed(chunks.map((c) => c.text));
      if (raw.length !== chunks.length) {
        throw new Error(`ingest: embedder 返回数量不匹配：期望 ${chunks.length}，实际 ${raw.length}`);
      }
      vectors = raw.map((v) => normalize(v));
    }

    // 组装存储记录
    const stored: StoredChunk[] = chunks.map((c, i) => ({
      chunkId: randomUUID(),
      sourceId: source.sourceId,
      text: c.text,
      startOffset: c.startOffset,
      endOffset: c.endOffset,
      vec: useEmbedding ? f32ToBuffer(vectors[i]!) : null,
      dim: useEmbedding ? vectors[i]!.length : null,
      model: useEmbedding ? (this.embedder!.modelId ?? "unknown") : null,
    }));

    // 先写 source（FK 父表），再事务 replace chunks
    const storedSource: KnowledgeSource = { ...source, version };
    await this.store.putSource(storedSource);
    await this.store.replaceChunks(source.sourceId, stored);

    return { source: storedSource, chunkCount: stored.length, skipped: false };
  }

  // ── search ──

  async search(input: KnowledgeSearchInput): Promise<KnowledgeCitation[]> {
    const mode = input.mode ?? "hybrid";
    const limit = input.limit ?? this.defaultLimit;
    const query = input.text;

    // 降级矩阵（design 决策 3）：
    //   hybrid + <3 字符 → vector-only；keyword + <3 字符 → LIKE 兜底
    if (mode === "keyword") {
      const hits = query.length >= 3
        ? await this.store.searchKeyword(query, input.sourceIds, limit)
        : await this.store.searchLike(query, input.sourceIds, limit);
      return hits.map((h) => ({
        sourceId: h.sourceId,
        chunkId: h.chunkId,
        score: h.bm25,
        snippet: makeSnippet(h.text, query),
        location: { startOffset: h.startOffset, endOffset: h.endOffset },
      }));
    }

    // vector / hybrid 都需要查询向量；embedder 失败时 hybrid 降级 keyword-only（spec：Embedding API unavailability degradation）
    let queryVec: Float32Array | null = null;
    if (this.embedder) {
      try {
        const [qv] = await this.embedder.embed([query]);
        queryVec = qv ? normalize(qv) : null;
      } catch (err: unknown) {
        if (mode === "vector") throw err; // vector 模式无降级：显式失败
        queryVec = null; // hybrid：降级 keyword-only
      }
    }

    if (mode === "vector" || (mode === "hybrid" && query.length < 3)) {
      if (!queryVec) {
        if (mode === "vector") {
          throw new Error("search(vector): 无可用 embedder");
        }
        // hybrid 短查询但无 embedder → 退 LIKE
        return this.search({ ...input, mode: "keyword" });
      }
      return this.vectorSearch(queryVec, input, limit);
    }

    // hybrid（≥3 字符）：keyword 路 + vector 路 → RRF
    let keywordRanking: string[] = [];
    try {
      const kwHits = await this.store.searchKeyword(query, input.sourceIds, limit);
      keywordRanking = kwHits.map((h) => h.chunkId);
    } catch {
      // FTS 查询语法错误等 → keyword 路静默退出
    }

    let vectorRanking: string[] = [];
    if (queryVec) {
      const vecHits = await this.vectorSearch(queryVec, input, limit);
      vectorRanking = vecHits.map((c) => c.chunkId);
    }

    const fused = rrfFuse([keywordRanking, vectorRanking], RRF_K);
    const filtered = input.minScore !== undefined ? fused.filter((f) => f.score >= input.minScore!) : fused;
    const top = filtered.slice(0, limit);
    return this.hydrateCitations(top, query);
  }

  /** 向量路：流式点积扫描 + top-K 堆；维度不匹配 fail-closed */
  private async vectorSearch(
    queryVec: Float32Array,
    input: KnowledgeSearchInput,
    limit: number,
  ): Promise<KnowledgeCitation[]> {
    const meta = await this.store.vectorMeta();
    if (meta && meta.dim !== queryVec.length) {
      throw new Error(
        `search: 向量维度不匹配（库内 ${meta.dim} 维 / 查询 ${queryVec.length} 维，模型 ${meta.model}）。` +
          `请换用与入库一致的 embedding 模型，或逐 source 重新 ingest 重建索引`,
      );
    }

    const heap = new TopKHeap(limit);
    for await (const row of this.store.iterateVectors(input.sourceIds)) {
      if (row.dim !== queryVec.length) continue; // 混维度行跳过（meta 已 fail-closed，此处防御）
      const score = dot(queryVec, bufferToVec(row.vec));
      heap.push(row.chunkId, score);
    }

    const filtered = input.minScore !== undefined
      ? heap.toArray().filter((x) => x.score >= input.minScore!)
      : heap.toArray();
    return this.hydrateCitations(filtered, input.text);
  }

  /** chunkId → 完整 citation（snippet + location） */
  private async hydrateCitations(
    scored: Array<{ chunkId: string; score: number }>,
    query: string,
  ): Promise<KnowledgeCitation[]> {
    const out: KnowledgeCitation[] = [];
    for (const { chunkId, score } of scored) {
      const chunk = await this.store.getChunk(chunkId);
      if (!chunk) continue;
      out.push({
        sourceId: chunk.sourceId,
        chunkId,
        score,
        snippet: makeSnippet(chunk.text, query),
        location: { startOffset: chunk.startOffset, endOffset: chunk.endOffset },
      });
    }
    return out;
  }

  // ── 其余契约 ──

  async removeSource(sourceId: string): Promise<boolean> {
    const existing = await this.store.getSource(sourceId);
    if (!existing) return false;
    await this.store.deleteSource(sourceId);
    return true;
  }

  async listSources(): Promise<KnowledgeSource[]> {
    return this.store.listSources();
  }

  async getChunk(chunkId: string): Promise<KnowledgeChunk | null> {
    const chunk = await this.store.getChunk(chunkId);
    if (!chunk) return null;
    return {
      chunkId: chunk.chunkId,
      sourceId: chunk.sourceId,
      text: chunk.text,
      location: { startOffset: chunk.startOffset, endOffset: chunk.endOffset },
    };
  }

  async close(): Promise<void> {
    await this.store.close();
  }
}

// ── helpers ──

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** f32 小端 Buffer（与 vector.ts 的 vecToBuffer 一致，此处避免循环导入） */
function f32ToBuffer(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

/** 生成 snippet：包含查询词的窗口（最多 120 字符），否则开头截断 */
function makeSnippet(text: string, query: string, maxLen = 120): string {
  if (text.length <= maxLen) return text;
  if (query.length >= 2) {
    const idx = text.indexOf(query);
    if (idx >= 0) {
      const start = Math.max(0, idx - 30);
      return (start > 0 ? "…" : "") + text.slice(start, start + maxLen) + (start + maxLen < text.length ? "…" : "");
    }
  }
  return text.slice(0, maxLen) + "…";
}
