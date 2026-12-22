/**
 * 包导出：契约 + 实现。
 */

// 契约
export type {
  KnowledgeSourceKind,
  KnowledgeSource,
  KnowledgeChunk,
  KnowledgeSearchInput,
  KnowledgeCitation,
  IngestionResult,
  IngestionOptions,
  EmbeddingProvider,
  KnowledgeBase,
} from "./index.js";

// 实现
export { SqliteKnowledgeBase, type SqliteKnowledgeBaseOptions } from "./sqlite-kb.js";
export { SqliteKnowledgeStore, type SqliteKnowledgeStoreOptions } from "./sqlite-store.js";
export type {
  KnowledgeStore,
  StoredChunk,
  KeywordHit,
  VectorRow,
} from "./store.js";
export { chunkText, type ChunkerOptions, type TextChunk } from "./chunker.js";
export {
  OpenAiCompatibleEmbedder,
  HashEmbedder,
  type OpenAiCompatibleEmbedderOptions,
  type HashEmbedderOptions,
  type SecretGetter,
} from "./embedders.js";
export {
  vecToBuffer,
  bufferToVec,
  normalize,
  dot,
  TopKHeap,
  rrfFuse,
  type ScoredId,
} from "./vector.js";
