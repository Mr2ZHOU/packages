/**
 * 上下文压缩（Context Compaction）类型定义。
 *
 * 设计要点（见 openspec/changes/add-context-compaction/design.md）：
 * - CompactStrategy 是可插拔策略接口（Layer 2），定义何时触发、保留哪些消息、如何构建摘要 prompt；
 * - Compactor 是压缩算法接口（Layer 1），完全自主决定压缩流程；
 * - CompactContext / CompactSegment / CompactResult 描述压缩流程的输入输出；
 * - CompactEvent 用于 onCompact 回调通知（→ SSE → 前端）。
 *
 * 这些类型在 @zero/agent-types 定义，让 agent-runner（默认实现）和 apps/server（路由层调用）
 * 都能引用，而不产生循环依赖。
 */
import type { RunnerMessage } from "./chat-message.js";

/**
 * 摘要 LLM 客户端抽象。
 *
 * 压缩层不直接依赖 OpenAI/Anthropic SDK（避免与 config 耦合），
 * 由调用方（路由层）注入具体实现。
 *
 * 单次非流式 completion 调用，返回纯文本。
 *
 * 注意：此接口原定义在 agent-runner/src/compact/types.ts，提升到 agent-types
 * 以便 CompactorFactoryCtx 引用（agent-types 不能依赖 agent-runner）。
 */
export interface SummaryLlmClient {
  /**
   * 单次 completion 调用。
   * @param system system prompt
   * @param user user prompt
   * @param signal 可选中止信号
   * @returns LLM 生成的纯文本
   */
  complete(system: string, user: string, signal?: AbortSignal): Promise<string>;
}

/**
 * 压缩配置参数（由调用方从 config 注入，策略实现读取）。
 */
export interface CompactParams {
  /** 触发压缩的 token 阈值（超过则触发） */
  threshold: number;
  /** 分段大小：每 N 轮压成一条摘要 */
  segmentSize: number;
  /** working window：最近 N 轮消息原样保留 */
  workingWindow: number;
  /** 当前会话的 maxContextTokens（用于计算默认阈值） */
  maxContextTokens: number;
  /** 压缩模式：'replace' = 替换原始消息（默认，现有行为），'append' = 保留原始消息，摘要追加到末尾 */
  compactMode?: 'replace' | 'append';
  /** 用户目标、约束、待办和活动工具状态等必须保留的内容规则。 */
  preservation?: CompactPreservationRules;
}

export interface CompactPreservationRules {
  preserveUserGoal: boolean;
  preserveUserConstraints: boolean;
  preservePendingTodos: boolean;
  preserveActiveToolState: boolean;
  preserveReferences: boolean;
}

/**
 * 单个压缩段：一组连续的历史消息 + 段在原消息列表中的起止索引。
 */
export interface CompactSegment {
  /** 段索引（0-based） */
  index: number;
  /** 段内消息（working window 之外的历史消息子集） */
  messages: RunnerMessage[];
  /** 在原消息列表中的起始索引 */
  startIdx: number;
  /** 在原消息列表中的结束索引（exclusive） */
  endIdx: number;
  /** 前一段最后一条消息的摘要（用于衔接，首段为 undefined） */
  prevSegmentTail?: string;
}

/**
 * 单段摘要结果。
 */
export interface SegmentSummary {
  /** 对应的段索引 */
  segmentIndex: number;
  /** LLM 生成的摘要文本（不含前缀） */
  summary: string;
  /** 构建为 RunnerMessage（role: user, content: `[context_summary] ...`） */
  message: RunnerMessage;
}

/**
 * 锚点标记：标识哪些消息应原样保留（不参与压缩）。
 */
export interface AnchorMark {
  /** 保留的消息索引列表（在原消息列表中） */
  preservedIndices: number[];
  /** system prompt 消息索引（永远保留） */
  systemIndex?: number;
  /** working window 起始索引 */
  workingWindowStart: number;
  /** pinned 消息索引（含 visual_context 等） */
  pinnedIndices: number[];
}

/**
 * 压缩流程的完整结果。
 */
export interface CompactResult {
  /** 压缩后的完整消息列表（system + summaries + working window + pinned） */
  messages: RunnerMessage[];
  /** 各段摘要 */
  summaries: SegmentSummary[];
  /** 被压缩的原始消息索引（已替换为摘要） */
  compactedIndices: number[];
  /** 压缩前 token 估算 */
  beforeTokens: number;
  /** 压缩后 token 估算 */
  afterTokens: number;
  /** 压缩的段数 */
  segmentsCompacted: number;
  /** 可观测的压缩元数据；旧实现可不提供。 */
  metadata?: CompactMetadata;
}

export interface CompactMetadata {
  strategy: string;
  removedMessageIds: string[];
  preservedMessageIds: string[];
  reclaimedTokens: number;
  stablePrefix?: string;
}

/**
 * onCompact 回调事件。
 */
export interface CompactEvent {
  /** 事件类型：start（压缩开始）/ done（压缩完成）/ skipped（检测后跳过） */
  type: "start" | "done" | "skipped";
  /** 压缩前 token 估算（done 时有值） */
  beforeTokens?: number;
  /** 压缩后 token 估算（done 时有值） */
  afterTokens?: number;
  /** 压缩的段数（done 时有值） */
  segmentsCompacted?: number;
  /** 跳过原因（skipped 时有值） */
  reason?: string;
}

/**
 * 可插拔压缩策略接口。
 *
 * 调用方（路由层）通过 RunOptions.compactStrategy 注入；
 * 未注入时使用 DefaultCompactStrategy（agent-runner 提供）。
 */
export interface CompactStrategy {
  /**
   * 判断是否应触发压缩。
   * @param messages 当前消息列表
   * @param tokenEstimate 当前 token 估算
   * @param params 压缩参数
   */
  shouldCompact(
    messages: RunnerMessage[],
    tokenEstimate: number,
    params: CompactParams,
  ): boolean;

  /**
   * 标记保留消息（system + working window + pinned）。
   * @param messages 当前消息列表
   * @param params 压缩参数
   */
  preserveAnchors(messages: RunnerMessage[], params: CompactParams): AnchorMark;

  /**
   * 将可压缩的历史消息规划为多个段。
   * @param messages 当前消息列表
   * @param anchors 保留锚点
   * @param params 压缩参数
   */
  planSegments(
    messages: RunnerMessage[],
    anchors: AnchorMark,
    params: CompactParams,
  ): CompactSegment[];

  /**
   * 为单个段构建摘要 prompt。
   * @param segment 压缩段
   * @param params 压缩参数
   * @returns 发送给摘要 LLM 的 system + user prompt
   */
  buildSummaryPrompt(
    segment: CompactSegment,
    params: CompactParams,
  ): { system: string; user: string };
}

// ─────────────────────────────────────────────────────────────────────────────
// Layer 1: Compactor 算法接口（本变更新增）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Compactor 工厂上下文：由路由层构造，传入 compactor 工厂。
 *
 * compactor 工厂接收此上下文，构造具体的 Compactor 实例。
 * compactor 实例内部缓存这些依赖，compact() 只需 messages。
 */
export interface CompactorFactoryCtx {
  /** 摘要 LLM 客户端（由路由层注入） */
  llmClient: SummaryLlmClient;
  /** 压缩参数 */
  params: CompactParams;
  /** 可选中止信号 */
  signal?: AbortSignal;
  /** 可选压缩事件回调 */
  onCompact?: (event: CompactEvent) => void;
  /** 可选：strategy 实例（由 CompactorRegistry.resolve 解析后传入） */
  strategy?: CompactStrategy;
}

/**
 * 压缩算法接口（Layer 1）。
 *
 * compactor 完全自主决定压缩流程：是否触发、如何分段、是否用 strategy、
 * 如何组装结果。调用方只传入 messages，不传入 strategy 或其他流程控制。
 *
 * 不同 compactor 可以有完全不同的流程：
 * - SegmentCompactor：分段摘要（使用 CompactStrategy）
 * - MapReduceCompactor：map-reduce 式压缩（可能不用 strategy）
 * - SlidingWindowCompactor：滑动窗口压缩
 *
 * 依赖在工厂构造时注入（CompactorFactory），compact() 只接收消息。
 */
export interface Compactor {
  /**
   * 执行压缩。
   *
   * @param messages 当前消息列表
   * @returns 压缩结果；未触发压缩时返回 null
   */
  compact(messages: RunnerMessage[]): Promise<CompactResult | null>;
}

/**
 * Compactor 工厂：由插件注册到 CompactorRegistry，路由层调用。
 *
 * 工厂接收运行时依赖（CompactorFactoryCtx），构造具体的 Compactor 实例。
 */
export type CompactorFactory = (ctx: CompactorFactoryCtx) => Compactor;