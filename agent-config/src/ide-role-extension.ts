/**
 * IDE 角色扩展 frontmatter 字段。
 * 叠加在现有 AgentRole 之上，不影响主产品角色。
 *
 * 注意：`AgentLoader.parseAgentFile()` 与 `parseAgentFromRaw()` 均会浅拷贝透传
 * frontmatter 中的未知字段（见各解析函数），因此本扩展字段在「解析产物」上会以
 * 附加属性的形式出现（类型上需通过 `IdeAgentRole` 交叉类型访问）。它们不会被
 * 丢弃，主产品角色（无这些字段）则得到空扩展，无副作用。
 */
import type { AgentRole } from "./agent-role.js";

export interface IdeRoleExtension {
  /** 该角色支持的语言 ID 列表（如 ["typescript", "go", "python"]） */
  languageIds?: string[];
  /** 是否需要代码库索引上下文 */
  codebaseContext?: boolean;
  /** 是否需要 LSP 诊断上下文 */
  lspIntegration?: boolean;
  /** 是否允许直接修改工作区文件（false = 只建议 diff，需用户确认） */
  directFileEdit?: boolean;
  /** 代码生成温度（0-1，覆盖全局设置） */
  codeTemperature?: number;
  /** 最大补全 token 数 */
  maxCompletionTokens?: number;
  /** 工具超时（ms，覆盖角色级 timeoutMs） */
  toolTimeoutMs?: number;
}

/**
 * IDE AgentRole = AgentRole + IdeRoleExtension
 */
export type IdeAgentRole = AgentRole & IdeRoleExtension;
