import type {
  KnowledgeBase,
  KnowledgeCitation,
  EmbeddingProvider,
  IngestionOptions,
} from "./index.js";
import { HashEmbedder } from "./embedders.js";

// 契约形状类型位：编译期验证新契约字段与方法存在
const kb: KnowledgeBase = {
  ingest: async (_source, _content, _options?: IngestionOptions) => ({
    source: { sourceId: "s", kind: "file", origin: "/tmp/a.md", version: "1", addedAt: new Date().toISOString() },
    chunkCount: 1,
    skipped: false,
  }),
  search: async () => [] as KnowledgeCitation[],
  removeSource: async () => true,
  listSources: async () => [],
  getChunk: async () => null,
};
void kb;

// EmbeddingProvider 类型位
const provider: EmbeddingProvider = new HashEmbedder({ dimensions: 64 });
void provider;

// minScore 类型位
const input = { text: "测试", mode: "hybrid" as const, minScore: 0.5, limit: 5 };
void input;
