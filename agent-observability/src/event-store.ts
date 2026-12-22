/**
 * 内部 EventStore 接口 — 存储后端收口位（design 决策 1）。
 *
 * DefaultObservabilityStore 组装在此接口之上；换后端（如未来 Electron 侧
 * node:sqlite 不可用时的文件后端）为纯增量。
 */

import type { AgentEvent, EventQuery } from "./index.js";

export interface EventStore {
  /** 写入单条事件（同步落盘；eventId 冲突 fail-fast 报错） */
  emit(event: AgentEvent): void;
  /** 查询（kinds IN / correlation AND / since/until 含边界 / limit / at 降序） */
  query(query: EventQuery): AgentEvent[];
  /** 逐行流式写出 JSONL 文件，返回文件路径 */
  export(query: EventQuery, filePath: string): void;
  /** 清理 at 早于 cutoff（ISO）的事件，返回删除条数 */
  prune(cutoff: string): number;
  /** 关闭（checkpoint WAL 等） */
  close(): void;
}
