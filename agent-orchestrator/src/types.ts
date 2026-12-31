import type { OrchestratorRole } from "./role-contract.js";
import type { AskUserBridge, RunnerCallbacks, OrchestrationEvent, RunnerTodoItem, RunOptions, RunnerUsage } from "@zero/agent-types";
import type { AgentRegistry } from "./agent-registry.js";
import type { BuildSystemPromptOptions } from "./system-prompt.js";
import type { TeamLog } from "./team-log.js";
import type { BudgetAdvisory } from "./token-budget.js";

export interface RunBudgetPolicy {
  readonly softToolCalls?: number;
  readonly hardToolCalls?: number;
  readonly softRounds?: number;
  readonly hardRounds?: number;
  readonly maxCompactions?: number;
  readonly forceSynthesisOnHardLimit?: boolean;
  readonly maxLiveRefills?: number;
  readonly refillRounds?: number;
  readonly refillToolCalls?: number;
  readonly autoExtendToolCalls?: number;
  readonly autoExtendRounds?: number;
  readonly maxToolCallsCeiling?: number;
  readonly maxRoundsCeiling?: number;
  readonly maxAutoExtensions?: number;
  readonly maxCompactionsCeiling?: number;
}

export interface BudgetExtensionEvent {
  readonly timestamp: string;
  readonly atToolIndex: number;
  readonly extensionCount: number;
  readonly maxExtensions: number;
  readonly previousHardToolCalls?: number;
  readonly nextHardToolCalls?: number;
  readonly nextSoftToolCalls?: number;
  readonly maxToolCallsCeiling?: number;
  readonly previousHardRounds: number;
  readonly nextHardRounds: number;
  readonly reason: string;
}

export type LoopBreakerKind =
  | "canonical_duplicate"
  | "post_compact_reread"
  | "shared_prefix_thrashing"
  | "low_unique_target_ratio"
  | "consecutive_error_loop";

export type LoopBreakerAction =
  | "dedup_stub"
  | "steer_warning"
  | "force_final_synthesis";

export interface LoopBreakerEvent {
  readonly timestamp: string;
  readonly atToolIndex: number;
  readonly kind: LoopBreakerKind;
  readonly action: LoopBreakerAction;
  readonly detail: string;
}

export interface LoopBreakerConfig {
  readonly windowSize?: number;
  readonly dupWindowSize?: number;
  readonly dupBreakThreshold?: number;
  readonly postCompactBreakThreshold?: number;
  readonly prefixMinChars?: number;
  readonly prefixWindowSize?: number;
  readonly prefixWarnThreshold?: number;
  readonly prefixBreakThreshold?: number;
  readonly minCallsForTargetRatio?: number;
  readonly minUniqueTargetRatio?: number;
  readonly activeDupBreakCount?: number;
  readonly sameErrorWarnThreshold?: number;
  readonly sameErrorBreakThreshold?: number;
  readonly consecutiveErrorWarnThreshold?: number;
  readonly consecutiveErrorBreakThreshold?: number;
}

export interface CompactionRecord {
  readonly timestamp: string;
  readonly atToolIndex: number;
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly segmentsCompacted: number;
  readonly reason?: string;
}

export interface ForceSynthesisSignal {
  readonly requested: boolean;
  readonly reason?: string;
  readonly version?: number;
}

/** OrchestrationEvent 去掉 depth 后的形态：tools 内部只关心业务字段，depth 由 orchestrator 注入。 */
export type OrchestrationEventNoDepth = OrchestrationEvent extends infer E
  ? E extends { depth: number }
    ? Omit<E, "depth">
    : E
  : never;

/**
 * 编排工具构造期的上下文。
 *
 * 由 Orchestrator 在 runRole 时构造一次，并传给本批次的 delegate / handoff /
 * ask_agent / pipeline / inspect_agents 工具闭包。
 */
export interface OrchestrationCtx {
  orchestrator: OrchestratorLike;
  parentRole: OrchestratorRole;
  /** chain + parentRole.name，子调度复用 */
  parentChain: string[];
  /** 当前角色的 depth；子调度 depth = parent.depth + 1 */
  depth: number;
  /** 给子 runner 的 callbacks（外层 SSE 用，已带 parent.depth；sub-agent 在此基础上 +1 由 orchestration-tools 自行处理） */
  bubble: RunnerCallbacks;
  signal?: AbortSignal;
  agentRunId?: string;
  toolBatchForAgent?: (agentRunId: string) => NonNullable<import("@zero/agent-types").RunOptions["toolBatch"]>;
  askUser?: AskUserBridge;
  contextControlForAgent?: (agentRunId:string) => NonNullable<import("@zero/agent-types").RunOptions["contextControl"]>;
  /** 显式事件发射：替代 `__hook` 反射；可选，便于灰度迁移。depth 由 orchestrator 注入。 */
  emitEvent?: (event: OrchestrationEventNoDepth) => void;
  /**
   * 按执行上下文/Worker（agentRunId）隔离读取待办清单的访问器。
   * 并发 Worker / Swarm 场景优先使用此接口，避免进程级全局 todo 串扰。
   */
  getPendingTodosForAgent?: (agentRunId: string) => RunnerTodoItem[];
  /**
   * 单 Agent 向后兼容的待办清单访问器。
   * 当 `getPendingTodosForAgent` 未提供时回退到此函数。
   */
  getPendingTodos?: () => RunnerTodoItem[];
  /** 可选透传给子代理的安全上下文与 provider 能力。 */
  workspaceScope?: RunOptions["workspaceScope"];
  resolveToolDomain?: RunOptions["resolveToolDomain"];
  providerCapabilities?: RunOptions["providerCapabilities"];
}

/**
 * Orchestrator 的最小接口（供 orchestration tools 闭包回调用）。
 *
 * Tools 文件不直接 import Orchestrator class，避免循环依赖。
 */
export interface OrchestratorLike {
  readonly maxDepth: number;
  readonly registry: AgentRegistry;
  readonly teamLog: TeamLog;
  runRole(p: RunRoleParams): Promise<RunRoleResult>;
}

export interface RunRoleParams {
  role: OrchestratorRole;
  prompt: string;
  /** Optional structured current prompt, including image blocks. */
  promptContent?: import("@zero/agent-types").RunnerContentBlock[];
  context?: string;
  /** 历史消息，不含本次 prompt；runRole 始终在历史之后追加本次输入。 */
  history?: import("@zero/agent-types").RunnerMessage[];
  callbacks: RunnerCallbacks;
  depth: number;
  chain: string[];
  kind?: "delegate" | "handoff" | "ask";
  from?: string;
  signal?: AbortSignal;
  /** Task-scoped input; never forwarded implicitly to delegated agents. */
  liveMessages?: import("@zero/agent-types").RunnerLiveMessages;
  agentRunId?: string;
  parentAgentRunId?: string;
  maxRoundsOverride?: number;
  systemSuffix?: string;
  /** 覆盖默认 registry（如 active-pack roster 裁剪） */
  registryOverride?: AgentRegistry;
  buildSystemPromptOptions?: BuildSystemPromptOptions;
  /** Exclude orchestration tools from both the model prompt and runtime. */
  disableOrchestrationTools?: boolean;
  /**
   * 按执行上下文/Worker（agentRunId）隔离读取待办清单的访问器。
   * 优先于 `getPendingTodos` 使用，消除多 Worker 并发时的进程级全局串扰。
   */
  getPendingTodosForAgent?: (agentRunId: string) => RunnerTodoItem[];
  /**
   * 单 Agent 向后兼容的待办清单访问器。
   * 未提供 `getPendingTodosForAgent` 时使用；单 Agent 路径行为保持不变。
   */
  getPendingTodos?: () => RunnerTodoItem[];
  /** 外部 UI 或远程 Proxy 提供的 Ask User resolver。 */
  askUser?: AskUserBridge;
  contextControl?: import("@zero/agent-types").RunOptions["contextControl"];
  contextControlForAgent?: (agentRunId:string) => NonNullable<import("@zero/agent-types").RunOptions["contextControl"]>;
  /** 可选的顶层工具批次持久化边界。 */
  toolBatch?: import("@zero/agent-types").RunOptions["toolBatch"];
  toolBatchForAgent?: (agentRunId: string) => NonNullable<import("@zero/agent-types").RunOptions["toolBatch"]>;
  /** 覆盖透传给 `runner.run` / `policy.evaluate` 的角色名（默认取 `role.name`）。 */
  roleName?: string;
  /** 透传给 `runner.run` / `policy.evaluate` 的工作区作用域。 */
  workspaceScope?: RunOptions["workspaceScope"];
  /** 透传给 `runner.run` / `policy.evaluate` 的工具策略域解析器。 */
  resolveToolDomain?: RunOptions["resolveToolDomain"];
  /** 透传给 `runner.run` 的 provider 能力开关（如 `supportsStreamIncludeUsage`）。 */
  providerCapabilities?: RunOptions["providerCapabilities"];
  /** 透传给 `runner.run` 的每轮结束回调（含真实/估算 `usage`）。 */
  onRoundEnd?: RunOptions["onRoundEnd"];
  /** 非系统预算告警信号回调（与 trailing user advisory 并行发出，绝不修改 `system` 前缀）。 */
  onBudgetAdvisory?: (advisory: BudgetAdvisory) => void;
  /** 可配置软/硬轮次、工具调用与压缩预算（透传给 OpenAiRunner）。 */
  budgetPolicy?: RunBudgetPolicy;
  /** 通用滑动窗口循环断路器覆盖配置（透传给 OpenAiRunner）。 */
  loopBreaker?: LoopBreakerConfig;
  /** 运行态「立即汇总结论」强制收敛信号（透传给 OpenAiRunner）。 */
  forceSynthesisSignal?: ForceSynthesisSignal;
}

export interface RunRoleResult {
  finalText: string;
  toolCalls: import("@zero/agent-types").RecordedToolCall[];
  finishReason?: import("@zero/agent-types").RunnerResult["finishReason"];
  /** 本次运行累计的真实或估算 Token / Cache 用量（透传自 `RunnerResult.usage`）。 */
  usage?: RunnerUsage;
  /** 本次运行期间产生的上下文压缩遥测记录（透传自 OpenAiRunner）。 */
  compactions?: CompactionRecord[];
  /** 本次运行期间产生的循环断路器事件（透传自 OpenAiRunner）。 */
  loopBreakerEvents?: LoopBreakerEvent[];
  artifacts: string[];
  durationMs: number;
}
