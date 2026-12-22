/**
 * stats — 记忆统计聚合（agent-memory-impl design 决策 8）。
 *
 * 派生聚合不进契约（MemoryEngine 保持最小接口面）；对齐 agent-security
 * DefaultPolicyEngine 的 ./engine 子路径模式，走实现层子路径导出。
 * 字段照搬旧 agent-types MemorySummary（基于 episodic/entity 编码可算出）。
 */

import type { MemoryEngine, MemoryRecord } from "./engine-contract.js";
import { parseMemoryContent } from "./content.js";

export interface MemoryEngineStats {
  /** episodic 记忆总数 */
  episodicCount: number;
  /** entity 记忆总数 */
  entityCount: number;
  /** 各任务类型的经验数量 */
  byTaskType: Record<string, number>;
  /** 最近 7 天新增经验数量 */
  recentEpisodicCount: number;
  /** 成功率（按任务类型分组，0-1） */
  successRateByTaskType: Record<string, number>;
}

function classify(record: MemoryRecord): "episodic" | "entity" | "raw" {
  const parsed = parseMemoryContent(record);
  if (parsed?.type === "episodic") return "episodic";
  if (parsed?.type === "entity") return "entity";
  return "raw";
}

/** 从引擎拉全量并聚合统计。宿主持有具体 FileMemoryEngine 时也可直接传实例。 */
export async function getStats(engine: MemoryEngine): Promise<MemoryEngineStats> {
  const records = await engine.list();
  const now = Date.now();
  const byTaskType: Record<string, number> = {};
  const success: Record<string, { ok: number; total: number }> = {};
  let episodicCount = 0;
  let entityCount = 0;
  let recentEpisodicCount = 0;

  for (const r of records) {
    const kind = classify(r);
    if (kind === "entity") {
      entityCount++;
      continue;
    }
    if (kind !== "episodic") continue;
    episodicCount++;
    const c = parseMemoryContent(r);
    if (c?.type !== "episodic") continue;
    byTaskType[c.taskType] = (byTaskType[c.taskType] ?? 0) + 1;
    const bucket = (success[c.taskType] ??= { ok: 0, total: 0 });
    bucket.total++;
    if (c.outcome === "success") bucket.ok++;
    const ageMs = now - new Date(r.createdAt).getTime();
    if (ageMs <= 7 * 86_400_000) recentEpisodicCount++;
  }

  const successRateByTaskType: Record<string, number> = {};
  for (const [taskType, b] of Object.entries(success)) {
    successRateByTaskType[taskType] = b.total > 0 ? b.ok / b.total : 0;
  }

  return { episodicCount, entityCount, byTaskType, recentEpisodicCount, successRateByTaskType };
}
