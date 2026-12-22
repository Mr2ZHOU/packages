/**
 * Memory engine contracts — Agent 记忆引擎公共契约。
 *
 * 与旧 agent-types/memory.ts（MemoryManager/EpisodicMemory，已收敛删除）不同，
 * 本契约采用扁平记录模型：MemoryRecord.content 为正文（结构化编码由实现包
 * ./content 子路径定义 episodic/entity 约定），引擎负责存储、检索、置信度、
 * 冲突与遗忘。实现后端：FileMemoryEngine（本包，单 JSON 文件）；
 * SQLite 后端留接口位（随 2.13 Electron 侧 node:sqlite spike 后再议）。
 */

export interface MemoryRecord {
  readonly id: string;
  /** 记忆正文（结构化编码约定见实现包 ./content 子路径） */
  readonly content: string;
  readonly tags: string[];
  /** 0-1，随时间和反证衰减 */
  readonly confidence: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** 项目/会话隔离键；命名规范：project:<id> / session:<id> / global（缺省 global） */
  readonly scopeKey: string;
}

export interface MemoryQueryInput {
  readonly text: string;
  readonly tags?: string[];
  readonly scopeKey?: string;
  readonly limit?: number;
  /** 最低置信度过滤 */
  readonly minConfidence?: number;
}

export interface ScoredMemory {
  readonly record: MemoryRecord;
  /** 0-1 相关度 */
  readonly score: number;
  /** 命中原因（keyword / vector / recency / custom 等） */
  readonly matchReason: string;
}

export interface MemoryWriteOptions {
  /** 相同主体新记忆覆盖旧记忆而非并存（旧记录不再被 search 返回） */
  readonly supersedeId?: string;
  readonly tags?: string[];
  readonly confidence?: number;
  /** 项目/会话隔离键；缺省 "global"。命名规范：project:<id> / session:<id> / global */
  readonly scopeKey?: string;
}

/**
 * MemoryEngine — 记忆引擎统一入口。
 * 实现必须支持：scope 隔离、置信度衰减、用户删除与修正。
 */
export interface MemoryEngine {
  /**
   * 写入记忆。scopeKey 经 options 提供（缺省 "global"）。
   * options.supersedeId 指定的旧记录标记 supersededBy，不再被 search 返回。
   */
  write(content: string, options?: MemoryWriteOptions): Promise<MemoryRecord>;
  search(query: MemoryQueryInput): Promise<ScoredMemory[]>;
  get(id: string): Promise<MemoryRecord | null>;
  /** 列出记录；无条件时列全量（跨 scope），受 limit 约束。供记忆管理 UI 与调试。 */
  list(options?: { scopeKey?: string; limit?: number }): Promise<MemoryRecord[]>;
  /**
   * 用户修正：写入新更正记录（supersedeId = 旧 id，继承旧记录 scopeKey），
   * 旧记录 confidence ×0.5，返回新记录。
   */
  correct(id: string, correction: string): Promise<MemoryRecord>;
  forget(id: string): Promise<boolean>;
  /** 周期性衰减；由宿主调度调用。返回受影响记录数。 */
  decay(factor: number): Promise<number>;
  /** 格式化为可注入 system prompt 的文本块 */
  formatForPrompt(results: ScoredMemory[], section: "experience" | "entity" | "insights"): string;
}
