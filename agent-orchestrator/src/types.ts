import type { OrchestratorRole } from "./role-contract.js";
import type { AskUserBridge, RunnerCallbacks, OrchestrationEvent, RunnerTodoItem } from "@zero/agent-types";
import type { AgentRegistry } from "./agent-registry.js";
import type { BuildSystemPromptOptions } from "./system-prompt.js";
import type { TeamLog } from "./team-log.js";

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
   * 读取当前 todo 清单的访问器（由 server 侧注入）。delegate 工具在子任务
   * 返回后调用它，读到的 currentTodos 是子任务结束时的最终状态（进程级
   * 全局），据此判断子任务是否提前放弃，并在 summary 追加警告。
   */
  getPendingTodos?: () => RunnerTodoItem[];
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
   * 读取当前 todo 清单的访问器（由 server 侧注入，引用 apps/server/todo-tools
   * 的模块级 currentTodos）。runner 在「模型自主结束」退出前调用它，若有
   * pending/in_progress 项则判定为「模型放弃」，追加提醒到 finalText。
   *
   * 委派（delegate）子任务时不透传：子任务有自己的 todo 上下文，且
   * currentTodos 是进程级全局，子任务运行期间会被子任务自己的 todo_write
   * 覆盖。所以只有顶层 chat-service 调 runRole 时注入。
   */
  getPendingTodos?: () => RunnerTodoItem[];
  /** 外部 UI 或远程 Proxy 提供的 Ask User resolver。 */
  askUser?: AskUserBridge;
  contextControl?: import("@zero/agent-types").RunOptions["contextControl"];
  contextControlForAgent?: (agentRunId:string) => NonNullable<import("@zero/agent-types").RunOptions["contextControl"]>;
  /** 可选的顶层工具批次持久化边界。 */
  toolBatch?: import("@zero/agent-types").RunOptions["toolBatch"];
  toolBatchForAgent?: (agentRunId: string) => NonNullable<import("@zero/agent-types").RunOptions["toolBatch"]>;
}

export interface RunRoleResult {
  finalText: string;
  toolCalls: import("@zero/agent-types").RecordedToolCall[];
  finishReason?: import("@zero/agent-types").RunnerResult["finishReason"];
  artifacts: string[];
  durationMs: number;
}
