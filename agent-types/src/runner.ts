/**
 * Runner 抽象：所有「LLM 内核」必须实现的统一接口（provider-agnostic）。
 *
 * 设计要点：
 * - 类型名与原 `src/agent-core/types.ts` 保持一致（RunnerResult 而非 RunResult、
 *   RunnerMessage 而非 ChatMessage），让 src/ 业务代码可以零修改通过薄壳 re-export 兼容。
 * - `RunnerTool` 与业务层 `Tool` 同形态，但只暴露 runner 需要的 4 字段；
 * - `RunnerCallbacks` 承载 token / tool_call / tool_result / thinking / orchestration_event 5 类回调；
 * - PR-1 兼容期：保留索引签名 `[k: string]: unknown` 让调用方挂的 `__delegateStart` 等旧 hook
 *   仍可类型通过；下一个 change 删除（见 design.md Decision 3）。
 */
import type { RunnerMessage } from "./chat-message.js";
import type { RecordedToolCall } from "./chat-message.js";
import type { ToolResult } from "./tool.js";
import type { OrchestrationEvent } from "./orchestration-event.js";
import type { CompactStrategy, CompactEvent } from "./compact.js";
import type { PolicyDomain, PolicyEngine, WorkspaceScope } from "@zero/agent-security";

export type RunnerUsageSource = "provider" | "estimated";

export interface RunnerUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  usageSource: RunnerUsageSource;
}

export interface RunnerProviderCapabilities {
  /**
   * 是否支持 OpenAI `stream_options: { include_usage: true }`。
   * - `true` 或省略：默认启用（遇到不兼容代理 HTTP 400 时自动降级重试并按 endpoint 缓存）。
   * - `false`：显式禁用，不发送 `stream_options`。
   */
  supportsStreamIncludeUsage?: boolean;
}

export interface RunnerRoundEndInfo {
  round: number;
  messages: RunnerMessage[];
  /** 本轮真实或估算 Token / Cache 用量 */
  usage?: RunnerUsage;
}

export interface RunnerTool {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties?: boolean;
  };
  execute: (params: Record<string, unknown>) => Promise<ToolResult>;
}

export interface RunnerCallbacks {
  onToken: (token: string) => void;
  onToolCall: (name: string, params: unknown, toolCallId?: string) => void;
  onToolResult: (name: string, result: unknown, toolCallId?: string) => void;
  onThinking?: (content: string) => void;
  onReasoningComplete?: (content:string) => void;
  onAgentStatus?: (event: { agentRunId: string; parentAgentRunId?: string; roleId: string; status: "running" | "completed" | "failed" | "cancelled" }) => void;
  onToolLifecycle?: (event: { agentRunId: string; parentAgentRunId?: string; toolCallId: string; name: string; phase: "started" | "finished"; success?: boolean }) => void;
  /**
   * 显式编排事件回调。orchestrator 会在 delegate / handoff / ask_agent / pipeline 触发时调用。
   * 调用方通常实现为：`(ev) => sseWrite(ev.type, ev)` 或 `webview.postMessage(ev)`。
   */
  onOrchestrationEvent?: (event: OrchestrationEvent) => void;
  /**
   * 上下文压缩事件回调。压缩触发时调用（start / done / skipped）。
   * 调用方通常实现为：`(ev) => sseWrite("context_compacted", ev)`。
   */
  onCompact?: (event: CompactEvent) => void;
  onBudget?: (event: {windowTokens:number;inputTokens:number;outputReserveTokens:number;safetyMarginTokens:number;totalTokens:number;unknownImageCount:number;source:string;calibrationFactor:number}) => void;
  /**
   * 兼容期：允许调用方挂带 `__` 前缀的旧 hook（如 `__delegateStart`）。
   * 下一个 change 删除；现阶段仅用于保持零回归。
   */
  [key: string]: unknown;
}

/**
 * 待办项状态（与 apps/server todo-tools 对齐，runner 层只关心 pending/in_progress）。
 */
export type RunnerTodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface RunnerTodoItem {
  id: string;
  content: string;
  status: RunnerTodoStatus;
}

export interface AskUserQuestionItem {
  question: string;
  header: string;
  options: Array<{ label: string; description: string; preview?: string }>;
  multiSelect?: boolean;
}

export interface AskUserBridge {
  ask(
    questions: AskUserQuestionItem[],
    options?: { toolUseId?: string; signal?: AbortSignal },
  ): Promise<
    | { status: "answered"; answers: string[][] }
    | { status: "cancelled"; reason: string }
  >;
}

/** Task-scoped steering. The host serializes reserve, acknowledge, release and
 * close against submissions; the runner never receives another task's input. */
export interface RunnerLiveMessages {
  /** Reserve pending messages in submission order at a safe model boundary. */
  reserve(): Promise<ReadonlyArray<{ id: string; text: string }>>;
  /** Confirm messages have been included in the next model request. */
  acknowledge(ids: readonly string[]): Promise<void>;
  /** Distinguish a request that never started from an uncertain wire outcome. */
  release(ids: readonly string[], outcome: "not_sent" | "unknown"): Promise<void>;
  /** Atomically close only if no messages are pending or reserved. */
  closeIfIdle(): Promise<boolean>;
}

export interface RunOptions {
  system: string;
  messages: RunnerMessage[];
  tools: RunnerTool[];
  callbacks: RunnerCallbacks;
  maxRounds: number;
  maxContextTokens: number;
  signal?: AbortSignal;
  /** Optional top-level run input; omitted runs retain their existing behavior. */
  liveMessages?: RunnerLiveMessages;
  /**
   * 读取当前 todo 清单的 pending/in_progress 项（由路由层注入，runner 在「模型
   * 自主结束」退出前校验：若有未完成项且本轮未委派，注入提醒强制再跑一轮，
   * 防止模型在工具失败后主动放弃导致任务半途而废）。
   *
   * 未注入时（测试 / 无 todo 角色场景）跳过校验，零回归。
   */
  getPendingTodos?: () => RunnerTodoItem[];
  /**
   * Round 边界挂起点（agent-runtime 检查点机制）。
   *
   * - OpenAI 轨：每轮循环结束时调用（round 从 0 计），messages 为当前完整
   *   对话状态（working 数组）。
   * - Anthropic 轨：长驻会话模式下每个 result 边界调用；单轮模式不调用。
   *
   * runner 会 await 该回调——宿主可在此保存检查点，或通过挂起该 Promise
   * 实现「当前轮结束后暂停」。未注入时零行为变化。
   */
  onRoundEnd?: (info: RunnerRoundEndInfo) => Promise<void>;
  /** 可选的工具批次持久化边界；start 必须在任何工具执行前成功。 */
  toolBatch?: {
    start(info: { round: number; toolCallIds: string[] }): Promise<void>;
    complete(info: { round: number; toolCallIds: string[]; results: RecordedToolCall[]; wireMessages: unknown[] }): Promise<void>;
  };
  /**
   * 可插拔压缩策略。未注入时使用 DefaultCompactStrategy（agent-runner 提供）。
   * 压缩在路由层执行（runner 调用前），runner 内部不执行压缩。
   */
  compactStrategy?: CompactStrategy;
  /**
   * 压缩触发阈值（token 数）。未设置时不触发压缩（零回归）。
   */
  compactThreshold?: number;
  /** 已构造好的压缩器；runner 只替换消息区，不改写 system/tools 前缀。 */
  compactor?: import("./compact.js").Compactor;
  /**
   * 是否允许该次运行向用户发起 AskUserQuestion 对话。
   *
   * - true / undefined（默认）：runner 挂上 SDK supportedDialogKinds（anthropic 轨）
   *   或注入 ask_user_question 工具（openai 轨，预留）。
   * - false：runner 不挂、不注入；模型即使尝试 AskUserQuestion 也得不到能力。
   *
   * 由 orchestrator 根据 `role.canAskUser` 透传。
   */
  supportAskUser?: boolean;
  /** 外部 UI / Proxy 注入的 Ask User 服务；未注入时使用兼容 fallback。 */
  askUser?: AskUserBridge;
  /** Enable per-run confirmed compaction with an atomic working-view commit. */
  contextControl?: { threshold?: number; maxCompactions?: number; commit(messages: RunnerMessage[]): Promise<void> };
  /**
   * 统一安全策略引擎（agent-security-impl）：门控卡点上移到调度层。
   *
   * - anthropic 轨：canUseTool 回调内前置判定（deny 直接拒绝、prompt 经
   *   ApprovalBridge、allow 落回原有 AskUserQuestion 拦截逻辑）。
   * - openai 轨：dispatch 循环工具执行前判定（deny/prompt/allow 三分支）。
   * - MCP 轨：toMcpTool 包装层判定。
   *
   * 未注入时三卡点直接放行，行为与注入前完全一致（零回归）。
   * 注入后工具内旧门控参数（ctx.sandbox 等，已 deprecated）被忽略——
   * 两套同时注入会双重门控。
   */
  policy?: PolicyEngine;
  /**
   * 传递给 `policy.evaluate()` 的角色名（principal）。
   * 缺省回退为 `"agent"`，保持旧单 Agent 调用方完全向后兼容。
   */
  roleName?: string;
  /**
   * 传递给 `policy.evaluate()` 的工作区作用域（授权根路径、拒绝路径、允许域名）。
   * 缺省回退为空作用域 `{ roots: [], deniedPaths: [], allowedHosts: [] }`。
   */
  workspaceScope?: WorkspaceScope;
  /**
   * 将工具名（及可选入参）映射为 `PolicyDomain` 的解析器。
   * 缺省回退为 `"command"`。
   */
  resolveToolDomain?: (toolName: string, input?: Record<string, unknown>) => PolicyDomain;
  /**
   * Provider 能力开关（例如是否支持流式 `stream_options.include_usage`）。
   */
  providerCapabilities?: RunnerProviderCapabilities;
  /**
   * policy prompt 决策的审批执行通道（platform-integration-gaps 决策 2/3）。
   *
   * policy 返回 prompt 时：有 policyBridge → await 征询（allow 放行执行 /
   * deny 拒绝）；无 policyBridge → fail-closed deny（现行为不变）。
   * Bridge 抛异常按 deny 处理（fail-closed 贯穿）。
   *
   * 函数注入而非 ApprovalBridge 实例：runner 不依赖 agent-ask-user 包，
   * 宿主可自由接 ApprovalBridge / AskUserResolver / 远程审批 UI。
   * 参数含 operation/risk/reason/toolName/input 供审批 UI 展示上下文。
   * Bridge 实现必须落审计（approval.requested/decided 事件由宿主 emit）。
   *
   * correlation 可选（host-app-platform-impl）：三轨统一关联面——tool 轨的
   * toolName 本身即关联键，correlation.id 可为本次 run 的调用点标识；
   * windowId 供多窗口宿主路由审批弹窗到发起窗口。缺省由桥生成临时 id。
   */
  policyBridge?: (p: {
    operation: string;
    risk: string;
    reason: string;
    toolName: string;
    input: Record<string, unknown>;
    correlation?: {
      track: "tool" | "task" | "workflow";
      id: string;
      windowId?: string;
    };
  }) => Promise<"allow" | "deny">;
}

export interface RunnerResult {
  finalText: string;
  toolCalls: RecordedToolCall[];
  finishReason?: "completed" | "round_limit" | "output_limit" | "cancelled";
  /** 本次运行累计的真实或估算 Token / Cache 用量 */
  usage?: RunnerUsage;
}

/** 别名：与 SDK 文档常用命名对齐 */
export type RunResult = RunnerResult;

export interface AgentRunner {
  /** 内核标识（"anthropic" | "openai" | ...） */
  readonly name: string;
  run(opts: RunOptions): Promise<RunnerResult>;
}
