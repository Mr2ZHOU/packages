/**
 * KnowledgeStore — 存储层内部接口（design 决策 1 收口位）。
 *
 * 所有 sqlite 访问收口到此接口：未来换后端（JSON fallback / Electron 侧
 * 其他实现）是纯增量，KnowledgeBase 编排层不动。
 *
 * 职责边界：store 只做持久化原语（CRUD + 事务 + FTS 同步）；
 * 向量归一化、chunking、检索融合在编排层。
 */

import type { KnowledgeSource } from "./index.js";

/** 存储层 chunk 记录（向量以原始 f32 存储，归一化由摄取层负责） */
export interface StoredChunk {
  readonly chunkId: string;
  readonly sourceId: string;
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
  /** 原始 f32 小端字节（未归一化；无向量为 null） */
  readonly vec: Buffer | null;
  readonly dim: number | null;
  readonly model: string | null;
}

/** keyword 检索命中（bm25 排序由 store 提供） */
export interface KeywordHit {
  readonly chunkId: string;
  readonly sourceId: string;
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly bm25: number;
}

/** 向量检索命中（点积由编排层计算，store 提供流式迭代） */
export interface VectorRow {
  readonly chunkId: string;
  readonly sourceId: string;
  readonly vec: Buffer;
  readonly dim: number;
}

export interface KnowledgeStore {
  // ── sources ──
  getSource(sourceId: string): Promise<KnowledgeSource | null>;
  putSource(source: KnowledgeSource): Promise<void>;
  deleteSource(sourceId: string): Promise<void>;
  listSources(): Promise<KnowledgeSource[]>;

  // ── chunks ──
  getChunk(chunkId: string): Promise<StoredChunk | null>;
  /** 事务内 replace：删该 source 全部 chunk（含 FTS）后插入新 chunks */
  replaceChunks(sourceId: string, chunks: StoredChunk[]): Promise<void>;
  countChunks(sourceId: string): Promise<number>;

  // ── keyword 检索（FTS5 trigram；bm25 排序）──
  searchKeyword(query: string, sourceIds: string[] | undefined, limit: number): Promise<KeywordHit[]>;
  /** LIKE 兜底（<3 字符短查询；同分并列，rowid 序） */
  searchLike(query: string, sourceIds: string[] | undefined, limit: number): Promise<KeywordHit[]>;

  // ── vector 检索（流式迭代，编排层算点积）──
  iterateVectors(sourceIds: string[] | undefined): AsyncIterable<VectorRow>;

  /** 库内向量维度/模型元信息（无向量时返回 null） */
  vectorMeta(): Promise<{ dim: number; model: string } | null>;

  close(): Promise<void>;
}
