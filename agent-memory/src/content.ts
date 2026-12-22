/**
 * content — episodic/entity 编码约定（agent-memory-impl design 决策 5）。
 *
 * 旧 agent-types 三层模型（EpisodicMemory/EntityMemory 独立接口）与新扁平契约
 * （content: string）之间的桥：结构化记忆以 JSON 编码存入 content，带 type
 * 判别字段；裸文本同样合法（按 insights 降级渲染）。
 *
 * entity merge 语义（旧 updateEntityAttributes）退化为：
 *   read → merge attributes → write(supersedeId = 旧 id)
 */

import type { MemoryRecord } from "./engine-contract.js";

/** episodic 编码：经验记忆（旧 EpisodicMemory 的收敛形态） */
export interface EpisodicContent {
  type: "episodic";
  taskType: string;
  outcome: "success" | "failure" | "partial";
  taskDescription: string;
  executionPath?: string[];
  lessons: string[];
  reusability?: "high" | "medium" | "low";
  artifacts?: string[];
}

/** entity 编码：实体记忆（旧 EntityMemory 的收敛形态） */
export interface EntityContent {
  type: "entity";
  entityType: "user-preference" | "project-context" | "role-capability" | string;
  entityName: string;
  attributes: Record<string, string>;
}

export type MemoryContent = EpisodicContent | EntityContent;

/** 解析 content 编码；非法 JSON 或缺 type 字段返回 null（按裸文本处理） */
export function parseMemoryContent(record: Pick<MemoryRecord, "content">): MemoryContent | null {
  let v: unknown;
  try {
    v = JSON.parse(record.content);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (o.type === "episodic" && typeof o.taskType === "string" && typeof o.taskDescription === "string" && Array.isArray(o.lessons)) {
    return v as EpisodicContent;
  }
  if (o.type === "entity" && typeof o.entityName === "string" && typeof o.attributes === "object" && o.attributes !== null) {
    return v as EntityContent;
  }
  return null;
}

/** 构造 episodic 编码 content */
export function encodeEpisodic(c: EpisodicContent): string {
  return JSON.stringify({ ...c, type: "episodic" });
}

/** 构造 entity 编码 content */
export function encodeEntity(c: Omit<EntityContent, "type">): string {
  return JSON.stringify({ ...c, type: "entity" });
}

/**
 * entity merge：旧 attributes 为底、新 attributes 覆盖，返回合并后的编码 content。
 * 配合 write(supersedeId=旧id) 实现 merge 语义。
 */
export function mergeEntity(oldContent: string, patch: Record<string, string>): string {
  const parsed = parseMemoryContent({ content: oldContent });
  const base: Record<string, string> = parsed?.type === "entity" ? { ...parsed.attributes } : {};
  const entityType = parsed?.type === "entity" ? parsed.entityType : "project-context";
  const entityName = parsed?.type === "entity" ? parsed.entityName : "unknown";
  return encodeEntity({ entityType, entityName, attributes: { ...base, ...patch } });
}
