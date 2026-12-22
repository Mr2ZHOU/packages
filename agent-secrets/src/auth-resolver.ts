/**
 * resolveSkillAuthValue — SkillAuthEntry 消费方取值辅助（任务 5.3）。
 *
 * secretRef 优先：经 store.get 取值注入；明文 value 路径保留但打 deprecation 警告。
 * 供未来 skill 执行方（orchestrator / 宿主）统一使用，明文不出现在配置之外。
 */

import type { SecretRef, SecretStore } from "./index.js";
import type { SkillAuthEntry } from "./auth-types.js";

export interface ResolvedSkillAuth {
  key: string;
  value: string;
  /** 取值来源：store（secretRef）或 plaintext（deprecated） */
  source: "store" | "plaintext";
}

/**
 * 解析单条 auth 条目：
 * - 有 secretRef → store.get({ key: secretRef, scope: "global" })；store 无此条目时抛错（fail-closed）
 * - 无 secretRef 且 secret:true → 使用明文 value 并打 deprecation 警告
 * - 非 secret 条目 → 直接返回 value
 */
export async function resolveSkillAuthValue(
  entry: SkillAuthEntry,
  store?: SecretStore,
  warn: (msg: string) => void = (m) => console.warn(`[deprecation] ${m}`),
): Promise<ResolvedSkillAuth> {
  if (entry.secretRef) {
    if (!store) throw new Error(`[agent-secrets] auth 条目 "${entry.key}" 配置了 secretRef 但未提供 SecretStore`);
    const ref: SecretRef = { key: entry.secretRef, scope: "global" };
    const record = await store.get(ref);
    if (!record) {
      throw new Error(`[agent-secrets] secretRef "${entry.secretRef}" 在 store 中不存在（先运行 secrets-import 或手工录入）`);
    }
    return { key: entry.key, value: record.value, source: "store" };
  }

  if (entry.secret) {
    warn(`auth 条目 "${entry.key}" 使用明文 value（deprecated）；请迁移到 secretRef 引用 agent-secrets store`);
  }
  return { key: entry.key, value: entry.value, source: "plaintext" };
}

/** 批量解析：逐条 resolve，任一 fail-closed 错误即抛出 */
export async function resolveSkillAuthValues(
  entries: SkillAuthEntry[],
  store?: SecretStore,
  warn?: (msg: string) => void,
): Promise<ResolvedSkillAuth[]> {
  const out: ResolvedSkillAuth[] = [];
  for (const entry of entries) {
    out.push(await resolveSkillAuthValue(entry, store, warn));
  }
  return out;
}
