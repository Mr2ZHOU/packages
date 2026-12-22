/**
 * SkillAuthEntry 最小结构（与 agent-config / zero/config 的定义对齐）。
 *
 * 独立声明而非跨包 import：agent-secrets 保持零 runtime 依赖（依赖方向：
 * 消费方依赖 agent-secrets，反向不成立）。结构由本包测试保证兼容。
 */

export interface SkillAuthEntry {
  key: string;
  /** @deprecated 明文值落盘（secret: true 时）将在 secrets 收敛后移除；新配置用 secretRef */
  value: string;
  secret: boolean;
  /** agent-secrets store 引用（secret: true 时推荐；优先于 value） */
  secretRef?: string;
}
