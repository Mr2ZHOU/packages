import type { Tool, RunnerCallbacks, RunnerMessage, RecordedToolCall, AgentRunner, OrchestrationEvent, RunOptions, RunnerUsage } from "@zero/agent-types";
import { randomUUID } from "node:crypto";
import type { PolicyEngine } from "@zero/agent-security";
import type { OrchestratorRole } from "./role-contract.js";
import type { AgentRegistry } from "./agent-registry.js";
import type { TeamLog, TeamLogEntry } from "./team-log.js";
import type {
  OrchestrationCtx,
  OrchestratorLike,
  RunRoleParams,
  RunRoleResult,
  OrchestrationEventNoDepth,
  RunBudgetPolicy,
  LoopBreakerConfig,
  CompactionRecord,
  LoopBreakerEvent,
} from "./types.js";
import { assembleRuntime, type AgentRuntime } from "./runtime.js";
import { buildSystemPrompt } from "./system-prompt.js";
import { fireHook, inheritHooks } from "./hook-utils.js";
import { buildOrchestrationTools } from "./orchestration-tools.js";
import { checkTokenBudget, type BudgetAdvisory } from "./token-budget.js";

/**
 * Orchestrator — multi-agent dispatch kernel (provider-agnostic).
 *
 * Upstream business (chat routes) only talk to this class; they never see SdkRunner / OpenAiRunner.
 * All dispatch behaviour (delegate / handoff / ask_agent / inspect_agents / pipeline) is
 * injected into the runtime as orchestration tools. Runners stay pure: "single agent, one loop".
 *
 * This package has zero dependency on vault / config / process.env:
 *   - business tool maps are injected via `buildToolMap` callback;
 *   - Runner is injected via `runnerFactory`;
 *   - Team log is injected via TeamLog interface;
 *   - maxContextTokens is caller-provided (no default).
 */

export interface OrchestratorOpts {
  registry: AgentRegistry;
  teamLog: TeamLog;
  /** Max dispatch chain depth (default 3) */
  maxDepth?: number;
  /** Global maxRounds fallback when role hasn't declared it */
  defaultMaxRounds: number;
  /** Runner context token limit (passed to runner.run) */
  maxContextTokens?: number | (() => number | undefined);
  /**
   * Runner factory: decides runner instance based on role.provider。
   * 可返回 Promise（agent-models-impl：宿主在工厂内 await registry.select + createRunner）；
   * 同步返回值行为不变（await 对非 Promise 是 no-op，零破坏）。
   */
  runnerFactory: (role: OrchestratorRole) => AgentRunner | Promise<AgentRunner>;
  /**
   * 统一安全策略引擎（platform-integration-gaps 决策 1）：进程级资源，与
   * maxContextTokens 同级——透传给每次 runner.run 的 RunOptions.policy，
   * 使 anthropic canUseTool / openai dispatch / MCP toMcpTool 三卡点在
   * 多角色调度主路径生效。per-role 差异由 PolicyRequest.role 字段承载
   * （引擎侧按角色分规则），不按角色分裂策略面。未注入时零行为变化。
   */
  policy?: PolicyEngine;
  /** 提供用户审批通道；未注入时 runner 继续按 fail-closed 拒绝。 */
  policyBridge?: RunOptions["policyBridge"];
  /** 默认工作区作用域，透传给 `runner.run` / `policy.evaluate`。 */
  workspaceScope?: RunOptions["workspaceScope"];
  /** 默认工具策略域解析器，透传给 `runner.run` / `policy.evaluate`。 */
  resolveToolDomain?: RunOptions["resolveToolDomain"];
  /** 默认 provider 能力开关，透传给 `runner.run`。 */
  providerCapabilities?: RunOptions["providerCapabilities"];
  /** 非系统预算告警信号回调（与 trailing user advisory 并行发出）。 */
  onBudgetAdvisory?: (advisory: BudgetAdvisory) => void;
  /** 默认软/硬轮次、工具调用与压缩预算策略（可在单次 runRole 中覆盖）。 */
  defaultBudgetPolicy?: RunBudgetPolicy;
  /** 默认通用滑动窗口循环断路器配置（可在单次 runRole 中覆盖）。 */
  defaultLoopBreaker?: LoopBreakerConfig;
  /**
   * Business tool map builder: given a role, return its business tool map (vault/comfy/cli etc).
   * Orchestrator appends orchestration tools (delegate / handoff / ...) on top.
   */
  buildToolMap: (role: OrchestratorRole) => Map<string, Tool>;
  /**
   * Optional: strategy to extract artifact paths from toolCalls.
   *
   * Default: file_write / file_edit path param.
   */
  extractArtifacts?: (toolCalls: RecordedToolCall[]) => string[];
  /**
   * Optional: explicit orchestration event subscriber. Fired on delegate/handoff/ask/pipeline.
   * depth is filled in by this class based on current nesting level.
   */
  onOrchestrationEvent?: (ev: OrchestrationEvent) => void;
  /**
   * Optional: dynamically resolve a per-role system suffix once per runRole invocation
   * (covers top-level runs as well as delegate/handoff/ask_agent sub-roles; frozen for
   * all rounds within the same runRole to preserve Prompt Prefix Caching).
   */
  resolveRoleSystemSuffix?: (ctx: {
    role: OrchestratorRole;
    prompt: string;
    depth: number;
    kind?: "delegate" | "handoff" | "ask";
  }) => Promise<string | undefined>;
}

export class Orchestrator implements OrchestratorLike {
  readonly registry: AgentRegistry;
  readonly teamLog: TeamLog;
  readonly maxDepth: number;
  private readonly defaultMaxRounds: number;
  private readonly maxContextTokens?: number | (() => number | undefined);
  private readonly runnerFactory: (role: OrchestratorRole) => AgentRunner | Promise<AgentRunner>;
  private readonly policy?: PolicyEngine;
  private readonly policyBridge?: RunOptions["policyBridge"];
  private readonly workspaceScope?: RunOptions["workspaceScope"];
  private readonly resolveToolDomain?: RunOptions["resolveToolDomain"];
  private readonly providerCapabilities?: RunOptions["providerCapabilities"];
  private readonly onBudgetAdvisory?: (advisory: BudgetAdvisory) => void;
  private readonly defaultBudgetPolicy?: RunBudgetPolicy;
  private readonly defaultLoopBreaker?: LoopBreakerConfig;
  private readonly buildToolMap: (role: OrchestratorRole) => Map<string, Tool>;
  private readonly extractArtifacts: (toolCalls: RecordedToolCall[]) => string[];
  private readonly onOrchestrationEvent?: (ev: OrchestrationEvent) => void;
  private readonly resolveRoleSystemSuffix?: OrchestratorOpts["resolveRoleSystemSuffix"];

  constructor(opts: OrchestratorOpts) {
    this.registry = opts.registry;
    this.teamLog = opts.teamLog;
    this.maxDepth = opts.maxDepth ?? 3;
    this.defaultMaxRounds = opts.defaultMaxRounds;
    this.maxContextTokens = opts.maxContextTokens;
    this.runnerFactory = opts.runnerFactory;
    this.policy = opts.policy;
    this.policyBridge = opts.policyBridge;
    this.workspaceScope = opts.workspaceScope;
    this.resolveToolDomain = opts.resolveToolDomain;
    this.providerCapabilities = opts.providerCapabilities;
    this.onBudgetAdvisory = opts.onBudgetAdvisory;
    this.defaultBudgetPolicy = opts.defaultBudgetPolicy;
    this.defaultLoopBreaker = opts.defaultLoopBreaker;
    this.buildToolMap = opts.buildToolMap;
    this.extractArtifacts = opts.extractArtifacts ?? defaultExtractArtifacts;
    this.onOrchestrationEvent = opts.onOrchestrationEvent;
    this.resolveRoleSystemSuffix = opts.resolveRoleSystemSuffix;
  }

  /** Lookup a role by name */
  getRole(name: string): OrchestratorRole | undefined {
    return this.registry.getAgent(name);
  }

  async runRole(p: RunRoleParams): Promise<RunRoleResult> {
    const start = Date.now();
    const maxContextTokens = typeof this.maxContextTokens === "function" ? this.maxContextTokens() : this.maxContextTokens;
    const agentRunId = p.agentRunId ?? randomUUID();
    const parent = p.parentAgentRunId ? { parentAgentRunId: p.parentAgentRunId } : {};
    const registry = p.registryOverride ?? this.registry;

    const workspaceScope = p.workspaceScope ?? this.workspaceScope;
    const resolveToolDomain = p.resolveToolDomain ?? this.resolveToolDomain;
    const providerCapabilities = p.providerCapabilities ?? this.providerCapabilities;

    const baseToolMap = this.buildToolMap(p.role);
    const orchToolMap = new Map<string, Tool>(baseToolMap);
    const bubble = this.makeBubble(p.callbacks, p.role.name);
    const orchCtx: OrchestrationCtx = {
      orchestrator: this,
      parentRole: p.role,
      parentChain: [...p.chain, p.role.name],
      depth: p.depth,
      bubble,
      signal: p.signal,
      agentRunId,
      toolBatchForAgent: p.toolBatchForAgent,
      askUser: p.askUser,
      contextControlForAgent: p.contextControlForAgent,
      emitEvent: this.onOrchestrationEvent
        ? (ev) => this.onOrchestrationEvent!({ ...ev, depth: p.depth } as OrchestrationEvent)
        : undefined,
      // 优先透传按 agentRunId 隔离的 todo 访问器；未提供时保留旧 getPendingTodos 兼容
      ...(p.getPendingTodosForAgent ? { getPendingTodosForAgent: p.getPendingTodosForAgent } : {}),
      ...(p.getPendingTodos ? { getPendingTodos: p.getPendingTodos } : {}),
      ...(workspaceScope ? { workspaceScope } : {}),
      ...(resolveToolDomain ? { resolveToolDomain } : {}),
      ...(providerCapabilities ? { providerCapabilities } : {}),
    };
    for (const t of p.disableOrchestrationTools ? [] : buildOrchestrationTools(orchCtx, p.role, registry)) {
      orchToolMap.set(t.definition.name, t);
    }
    const finalRuntime: AgentRuntime = assembleRuntime(p.role, orchToolMap);

    const baseSystem = buildSystemPrompt(p.role, finalRuntime.toolDescriptions, registry, {
      ...p.buildSystemPromptOptions,
    });
    let system = p.systemSuffix ? baseSystem + "\n\n" + p.systemSuffix : baseSystem;
    if (this.resolveRoleSystemSuffix) {
      try {
        const dynamicSuffix = await this.resolveRoleSystemSuffix({
          role: p.role,
          prompt: p.prompt,
          depth: p.depth,
          kind: p.kind,
        });
        if (dynamicSuffix && dynamicSuffix.trim()) {
          system = system + "\n\n" + dynamicSuffix.trim();
        }
      } catch (err) {
        console.warn("[orchestrator] resolveRoleSystemSuffix failed:", err);
      }
    }

    const messages: RunnerMessage[] = [];
    if (p.history) messages.push(...p.history);
    const content = p.context ? p.prompt + "\n\n## 上下文\n" + p.context : p.prompt;
    messages.push({ role: "user", content: p.promptContent ?? content });

    // Check token budget before calling the model.
    // Never mutate `system`: keep the system prompt prefix byte-for-byte frozen to
    // preserve Prompt Prefix Caching across turns and threshold crossings.
    // Deliver budget advisories via runtime control callback + trailing non-system user note.
    if (maxContextTokens && maxContextTokens < Number.MAX_SAFE_INTEGER) {
      const messagesText = messages.map(m => {
        const msgContent = typeof m.content === "string" ? m.content : "[multi-part]";
        return (m.role === "user" ? "User: " : "Assistant: ") + msgContent;
      }).join("\n\n");
      const budget = checkTokenBudget(system, messagesText, p.role, maxContextTokens);
      if (budget.advisory) {
        p.onBudgetAdvisory?.(budget.advisory);
        this.onBudgetAdvisory?.(budget.advisory);
        const advisoryBlock =
          `<budget_advisory level="${budget.advisory.level}">\n${budget.advisory.message}\n</budget_advisory>`;
        const lastIdx = messages.length - 1;
        const lastMsg = messages[lastIdx];
        if (lastMsg && lastMsg.role === "user") {
          if (typeof lastMsg.content === "string") {
            messages[lastIdx] = { role: "user", content: `${lastMsg.content}\n\n${advisoryBlock}` };
          } else {
            messages[lastIdx] = {
              role: "user",
              content: [...lastMsg.content, { type: "text", text: `\n\n${advisoryBlock}` }],
            };
          }
        } else {
          messages.push({ role: "user", content: advisoryBlock });
        }
      }
    }

    const runner = await this.runnerFactory(p.role);
    const maxRounds = p.maxRoundsOverride ?? p.role.maxRounds ?? this.defaultMaxRounds;
    const scopedGetPendingTodos = p.getPendingTodosForAgent
      ? () => p.getPendingTodosForAgent!(agentRunId)
      : p.getPendingTodos;

    let finalText = "";
    let toolCalls: RecordedToolCall[] = [];
    let finishReason: RunRoleResult["finishReason"];
    let usage: RunnerUsage | undefined;
    let compactions: CompactionRecord[] | undefined;
    let loopBreakerEvents: LoopBreakerEvent[] | undefined;
    let success = false;

    const effectiveBudgetPolicy = p.budgetPolicy ?? this.defaultBudgetPolicy;
    const effectiveLoopBreaker = p.loopBreaker ?? this.defaultLoopBreaker;

    // 周期性心跳：所有层级（含 depth=0 顶层直跑）每 30s 发送 __heartbeat 事件，
    // 即使 LLM API 无响应 / 长工具执行也能重置客户端 stall timer，防止 "流超时无数据" 误触发。
    // 子 agent 层级（depth > 0）额外保留 delegate_progress "(waiting)"（既有 UI 行为不变）。
    const heartbeatTimer: ReturnType<typeof setInterval> = setInterval(() => {
      fireHook(p.callbacks, "__heartbeat", p.role.name, p.depth);
      if (p.depth > 0) {
        fireHook(p.callbacks, "__delegateProgress", p.role.name, 0, "(waiting)");
      }
    }, 30_000);

    try {
      p.callbacks.onAgentStatus?.({ agentRunId, ...parent, roleId: p.role.name, status: "running" });
      const callbacks = this.wrapCallbacks(p.callbacks, p.depth);
      const result = await runner.run({
        system,
        messages,
        tools: finalRuntime.runnerTools,
        callbacks: {
          ...callbacks,
          onToolCall: (name, params, toolCallId) => {
            if (toolCallId) callbacks.onToolLifecycle?.({ agentRunId, ...parent, toolCallId, name, phase: "started" });
            callbacks.onToolCall(name, params, toolCallId);
          },
          onToolResult: (name, result, toolCallId) => {
            if (toolCallId) callbacks.onToolLifecycle?.({ agentRunId, ...parent, toolCallId, name, phase: "finished", success: typeof result === "object" && result !== null && "success" in result && result.success === true });
            callbacks.onToolResult(name, result, toolCallId);
          },
        },
        maxRounds,
        maxContextTokens: maxContextTokens ?? Number.MAX_SAFE_INTEGER,
        signal: p.signal,
        ...(p.liveMessages ? { liveMessages: p.liveMessages } : {}),
        supportAskUser: p.role.canAskUser !== false,
        ...(p.askUser ? { askUser: p.askUser } : {}),
        ...((p.contextControlForAgent || p.contextControl) ? { contextControl: p.contextControlForAgent?.(agentRunId) ?? p.contextControl } : {}),
        ...((p.toolBatchForAgent || p.toolBatch) ? { toolBatch: p.toolBatchForAgent?.(agentRunId) ?? p.toolBatch } : {}),
        // policy 透传（platform-integration-gaps）：与 askUser 对称的注入位。
        // 未注入时 runner.run 收到的 options 不含 policy 字段（零回归）。
        ...(this.policy ? { policy: this.policy } : {}),
        ...(this.policyBridge ? { policyBridge: this.policyBridge } : {}),
        roleName: p.roleName ?? p.role.name,
        ...(workspaceScope ? { workspaceScope } : {}),
        ...(resolveToolDomain ? { resolveToolDomain } : {}),
        ...(providerCapabilities ? { providerCapabilities } : {}),
        ...(p.onRoundEnd ? { onRoundEnd: p.onRoundEnd } : {}),
        // 优先使用按 agentRunId 隔离的 todo 访问器，消除多 Worker 并发串扰；
        // 未提供时保留单 Agent `getPendingTodos` 向后兼容。
        ...(scopedGetPendingTodos ? { getPendingTodos: scopedGetPendingTodos } : {}),
        ...(effectiveBudgetPolicy ? { budgetPolicy: effectiveBudgetPolicy } : {}),
        ...(effectiveLoopBreaker ? { loopBreaker: effectiveLoopBreaker } : {}),
        ...(p.forceSynthesisSignal ? { forceSynthesisSignal: p.forceSynthesisSignal } : {}),
      } as RunOptions);
      const extendedResult = result as typeof result & {
        compactions?: CompactionRecord[];
        loopBreakerEvents?: LoopBreakerEvent[];
      };
      finalText = result.finalText;
      finishReason = result.finishReason;
      toolCalls = result.toolCalls;
      usage = result.usage;
      compactions = extendedResult.compactions;
      loopBreakerEvents = extendedResult.loopBreakerEvents;
      success = true;
    } finally {
      p.callbacks.onAgentStatus?.({ agentRunId, ...parent, roleId: p.role.name, status: p.signal?.aborted ? "cancelled" : success ? "completed" : "failed" });
      clearInterval(heartbeatTimer);
      if (p.kind && p.from) {
        const artifacts = this.extractArtifacts(toolCalls);
        const entry: TeamLogEntry = {
          ts: new Date().toISOString(),
          kind: p.kind,
          from: p.from,
          to: p.role.name,
          task: p.prompt,
          summary: finalText,
          artifacts,
          toolCalls: toolCalls.length,
          durationMs: Date.now() - start,
          success,
          chain: p.chain,
        };
        this.teamLog.append(entry);
      }
    }

    return {
      finalText,
      toolCalls,
      ...(finishReason ? { finishReason } : {}),
      ...(usage ? { usage } : {}),
      ...(compactions && compactions.length > 0 ? { compactions } : {}),
      ...(loopBreakerEvents && loopBreakerEvents.length > 0 ? { loopBreakerEvents } : {}),
      artifacts: this.extractArtifacts(toolCalls),
      durationMs: Date.now() - start,
    };
  }

  /** Top-level callbacks are passed through (chat layer already has depth=0). */
  private wrapCallbacks(outer: RunnerCallbacks, _depth: number): RunnerCallbacks {
    return outer;
  }

  /**
   * Build sub-agent callbacks (bubble).
   *
   * - token / tool_call / tool_result / thinking / loop-breaker / compaction: forwarded to outer.
   * - On onToolResult: accumulate sub-agent tool count; emit progress every
   *   3 tools or 5s via outer.__delegateProgress(role, toolsCompleted, currentTool).
   * - Loop detection & circuit breaking are handled uniformly inside OpenAiRunner
   *   (`UniversalLoopBreaker`) across both depth === 0 and all delegated sub-agents.
   */
  private makeBubble(outer: RunnerCallbacks, subRoleName: string): RunnerCallbacks {
    let toolsCompleted = 0;
    let lastEmit = 0;
    const PROGRESS_INTERVAL_MS = 5000;
    const PROGRESS_TOOL_STEP = 3;

    const emitProgress = (currentTool: string): void => {
      const now = Date.now();
      if (toolsCompleted % PROGRESS_TOOL_STEP === 0 || now - lastEmit >= PROGRESS_INTERVAL_MS) {
        lastEmit = now;
        const hook = (outer as RunnerCallbacks & {
          __delegateProgress?: (role: string, toolsCompleted: number, currentTool: string) => void;
        }).__delegateProgress;
        if (typeof hook === "function") {
          try {
            hook(subRoleName, toolsCompleted, currentTool);
          } catch {
            // hook failure is non-fatal
          }
        }
      }
    };

    const outerRec = outer as Record<string, unknown>;
    return {
      onToken: (t) => outer.onToken(t),
      onToolCall: (n, p, id) => {
        outer.onToolCall(n, p, id);
      },
      onToolResult: (n, r, id) => {
        toolsCompleted++;
        emitProgress(n);
        outer.onToolResult(n, r, id);
      },
      onThinking: outer.onThinking ? (c) => outer.onThinking!(c) : undefined,
      onAgentStatus: outer.onAgentStatus,
      onToolLifecycle: outer.onToolLifecycle,
      ...(typeof outerRec.onLoopBreaker === "function" ? { onLoopBreaker: outerRec.onLoopBreaker } : {}),
      ...(typeof outerRec.onCompactionRecord === "function" ? { onCompactionRecord: outerRec.onCompactionRecord } : {}),
      ...(typeof outerRec.onBudgetExtended === "function" ? { onBudgetExtended: outerRec.onBudgetExtended } : {}),
      ...inheritHooks(outer),
    } as RunnerCallbacks;
  }
}

function defaultExtractArtifacts(toolCalls: RecordedToolCall[]): string[] {
  const out: string[] = [];
  for (const tc of toolCalls) {
    // file_write（新建/覆盖）与 file_edit（修改）都算产出（zero-toc-productization D4）
    if (tc.name !== "file_write" && tc.name !== "file_edit") continue;
    const p = (tc.params as { path?: unknown }).path;
    if (typeof p === "string" && p.length > 0) out.push(p);
  }
  return out;
}
