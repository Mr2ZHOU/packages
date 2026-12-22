/**
 * ./stats — token/cost 聚合子路径。
 *
 * getCostSummary(store, query)：数据源为 model.response 事件的 payload.cost
 * （形状约定见 README）；costUsd 缺省按 0 计（订阅优先，models-impl 同款）。
 * costUsd 由宿主 emit 时按当时价格计算——store 只做聚合，定价无关化。
 */

import type { EventQuery, ObservabilityStore } from "./index.js";

export interface CostRecordLike {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  model: string;
  provider: string;
  costUsd?: number;
}

export interface CostGroup {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface CostSummary {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  byModel: Record<string, CostGroup>;
  byProvider: Record<string, CostGroup>;
}

function emptyGroup(): CostGroup {
  return { inputTokens: 0, outputTokens: 0, costUsd: 0 };
}

function addGroup(map: Record<string, CostGroup>, key: string, rec: CostRecordLike): void {
  const g = (map[key] ??= emptyGroup());
  g.inputTokens += rec.inputTokens ?? 0;
  g.outputTokens += rec.outputTokens ?? 0;
  g.costUsd += rec.costUsd ?? 0;
}

export async function getCostSummary(
  store: ObservabilityStore,
  query: EventQuery = {},
): Promise<CostSummary> {
  const events = await store.query({ ...query, kinds: ["model.response"] });
  const summary: CostSummary = {
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCostUsd: 0,
    byModel: {},
    byProvider: {},
  };
  for (const ev of events) {
    const payload = ev.payload as { cost?: CostRecordLike } | null;
    const cost = payload?.cost;
    if (!cost) continue;
    addGroup(summary.byModel, cost.model, cost);
    addGroup(summary.byProvider, cost.provider, cost);
    summary.totalInputTokens += cost.inputTokens ?? 0;
    summary.totalOutputTokens += cost.outputTokens ?? 0;
    summary.totalCostUsd += cost.costUsd ?? 0;
  }
  return summary;
}
