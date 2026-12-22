/**
 * Knowledge base contracts — 文档知识库公共契约（仅接口，无实现）。
 *
 * 与 agent-memory 的区别：知识库是“用户提供的事实”，需要来源、版本、
 * 引用与权限；Agent 记忆是“系统积累的经验”，需要置信度与可修正性。
 */

export type KnowledgeSourceKind = "file" | "url" | "connector" | "manual";

export interface KnowledgeSource {
  readonly sourceId: string;
  readonly kind: KnowledgeSourceKind;
  /** 文件路径 / URL / 连接器资源标识 */
  readonly origin: string;
  /** 内容版本（hash 或更新时间） */
  readonly version: string;
  readonly title?: string;
  readonly addedAt: string;
}

export interface KnowledgeChunk {
  readonly chunkId: string;
  readonly sourceId: string;
  readonly text: string;
  /** 在原文中的位置，用于引用跳转 */
  readonly location: { startOffset: number; endOffset: number };
  readonly embedding?: number[];
}

export interface KnowledgeSearchInput {
  readonly text: string;
  readonly sourceIds?: string[];
  readonly limit?: number;
  /** hybrid = keyword + vector */
  readonly mode?: "keyword" | "vector" | "hybrid";
  /** 分数阈值过滤：低于阈值的结果不返回（未指定时返回 top-K） */
  readonly minScore?: number;
}

export interface KnowledgeCitation {
  readonly sourceId: string;
  readonly chunkId: string;
  readonly score: number;
  readonly snippet: string;
  /** 引用跳转：chunk 在原文中的位置（继承自 chunk.location） */
  readonly location?: { startOffset: number; endOffset: number };
}

export interface IngestionResult {
  readonly source: KnowledgeSource;
  readonly chunkCount: number;
  /** 内容未变化时跳过 */
  readonly skipped: boolean;
}

/**
 * 摄取选项（均可选；缺省用实现默认值）。
 * embedding: false = 纯 keyword 摄取（跳过 embedding 调用，离线可用）。
 */
export interface IngestionOptions {
  /** 单 chunk 最大字符数 */
  readonly maxChunkSize?: number;
  /** 单 chunk 最小字符数（低于则并入相邻块） */
  readonly minChunkSize?: number;
  /** 相邻 chunk 重叠字符数 */
  readonly overlap?: number;
  /** 是否生成 embedding（默认 true；false = 纯 keyword 摄取） */
  readonly embedding?: boolean;
}

/**
 * EmbeddingProvider — 文本向量化抽象。
 *
 * 三层分工（与 AgentRunner 先例同构）：
 * - ModelRegistry（2.7）回答「用哪个模型」（选型/健康/成本）
 * - EmbeddingProvider 回答「怎么调」（HTTP 协议/batch/重试/维度）
 * - KnowledgeBase 回答「为什么用」（chunk → vector → index → citation）
 *
 * 2.5 memory 可用结构化类型复用（interface TextEmbedder { embed }），零包依赖。
 */
export interface EmbeddingProvider {
  /** 批量向量化：返回与输入等长的向量数组 */
  embed(texts: string[]): Promise<number[][]>;
  /** 向量维度（实现声明；用于入库记录与维度校验） */
  readonly dimensions?: number;
  /** 模型标识（入库记录；换模型时用于检测向量失效） */
  readonly modelId?: string;
}

/**
 * KnowledgeBase — 文档知识库统一入口。
 * 实现必须支持：来源版本化、增量摄取（同 version 跳过、内容变化 replace）、
 * 引用返回（含 location）、按来源删除、引用展开（getChunk）。
 */
export interface KnowledgeBase {
  ingest(source: KnowledgeSource, content: string, options?: IngestionOptions): Promise<IngestionResult>;
  search(input: KnowledgeSearchInput): Promise<KnowledgeCitation[]>;
  removeSource(sourceId: string): Promise<boolean>;
  listSources(): Promise<KnowledgeSource[]>;
  /** 引用展开：按 chunkId 取完整 chunk（含原文文本与位置）；不存在返回 null */
  getChunk(chunkId: string): Promise<KnowledgeChunk | null>;
}
