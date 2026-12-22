/**
 * AgentRole —— 一个 agent 的所有可序列化属性（frontmatter + persona）。
 *
 * 与 `src/agents/types.ts` 内的定义保持字段一致；本包是「真源」，src/ 通过薄壳 re-export。
 */
export interface AgentRole {
  /** 唯一标识，如 "ceo" / "researcher" */
  name: string;
  /** 展示名 */
  displayName: string;
  /** 一句话职责（用于 CEO 决策派给谁） */
  description: string;
  /** 人设正文（AGENT.md 的 body） */
  persona: string;
  /** 工具白名单（工具 name 列表，不含 mcp__ 前缀） */
  tools: string[];
  /** 引用的 skill 名（按需 read_reference） */
  skills: string[];
  /** 引用的 rule 名 */
  rules: string[];
  /** 可调用的 command 名 */
  commands: string[];
  /** 是否拥有 delegate / ask_agent 工具（典型仅 CEO=true） */
  canDelegate: boolean;
  /** 是否允许被 delegate / handoff 派活；CEO 缺省 false，其他缺省 true */
  canBeDelegated: boolean;
  /** 允许 handoff 的目标角色 name 列表；空 / 未声明 → 没有 handoff 工具 */
  canHandoff: string[];
  /**
   * 是否允许该角色向用户发起 AskUserQuestion（弹结构化选项卡片）。
   * 默认 true（与未升级前行为一致）。显式 false 表示该角色禁止打扰用户——
   * 例如 daily / scheduler 等无人值守场景。
   *
   * 实现位置：runner 启动时若为 false，则不挂 supportedDialogKinds（SDK 轨）
   * 或不注入 ask_user_question 工具（OpenAI 轨）。
   */
  canAskUser: boolean;
  /** 前端 tab 排序 */
  order: number;
  /** 内置（不可删）/ 自定义 */
  builtin: boolean;
  /** 来源目录（绝对路径） */
  source?: string;
  /** 运行该角色的内核：anthropic | openai；缺省 → 继承 session.provider */
  provider?: "anthropic" | "openai";
  /** 单 agent 最大循环轮数；缺省 → config.maxRounds */
  maxRounds?: number;
  /** 单 agent 超时 ms；缺省 → 不限 */
  timeoutMs?: number;
}
