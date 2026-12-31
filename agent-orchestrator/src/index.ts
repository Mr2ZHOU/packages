/**
 * @zero/agent-orchestrator -- provider-agnostic multi-agent orchestration core.
 */
export { Orchestrator, type OrchestratorOpts } from "./orchestrator.js";
export { TeamLog, TeamLogEntry, NoopTeamLog } from "./team-log.js";
export { type AgentRegistry } from "./agent-registry.js";
export { checkChain, checkDelegate, checkHandoff, DEFAULT_MAX_DEPTH } from "./call-chain.js";
export { type AgentRuntime, assembleRuntime, ORCHESTRATION_TOOL_NAMES } from "./runtime.js";
export { buildSystemPrompt, type BuildSystemPromptOptions } from "./system-prompt.js";
export { platformToolRoutingHint } from "./platform-tool-routing.js";
export { buildOrchestrationTools } from "./orchestration-tools.js";
export { makeParallelTool } from "./tools/parallel.js";
export { checkTokenBudget, type TokenBudgetCheck, type BudgetAdvisory } from "./token-budget.js";
export { ScopedTodoStore } from "./todo-scope.js";
export {
  SwarmLlmGate,
  DEFAULT_SWARM_MAX_CONCURRENT_LLM,
  DEFAULT_SWARM_BASE_BACKOFF_MS,
  DEFAULT_SWARM_MAX_BACKOFF_MS,
  isSwarmRateLimitError,
  extractRetryAfterMs,
  type SwarmLlmGateOptions,
  type SwarmLlmGateStats,
  type SwarmLlmGateBackoffEvent,
} from "./swarm-llm-gate.js";
export {
  SwarmBudgetLedger,
  SwarmBudgetExceededError,
  DEFAULT_SWARM_WARN_RATIO,
  DEFAULT_SWARM_DOWNGRADE_RATIO,
  DEFAULT_SWARM_HARD_CAP_RATIO,
  type SwarmBudgetTier,
  type SwarmBudgetRoleKind,
  type SwarmBudgetSnapshot,
  type SwarmBudgetTierEvent,
  type SwarmBudgetLedgerOptions,
  type RecordUsageMeta,
} from "./swarm-budget-ledger.js";
export {
  runReadOnlySwarm,
  type SwarmWorkspaceMode,
  type SwarmWorkerStatus,
  type SwarmWorkerTask,
  type SwarmWorkerContext,
  type SwarmWorkerOutput,
  type SwarmWorkerResult,
  type SwarmWorkerEvent,
  type RunReadOnlySwarmOptions,
  type SwarmRunResult,
} from "./readonly-swarm.js";
export type {
  OrchestrationCtx,
  OrchestratorLike,
  RunRoleParams,
  RunRoleResult,
  OrchestrationEventNoDepth,
  RunBudgetPolicy,
  BudgetExtensionEvent,
  LoopBreakerKind,
  LoopBreakerAction,
  LoopBreakerEvent,
  LoopBreakerConfig,
  CompactionRecord,
  ForceSynthesisSignal,
} from "./types.js";
export type { OrchestratorRole, OrchestratorRule, OrchestratorSkill, OrchestratorCommand } from "./role-contract.js";
// Phase 4: HITL refinement
// @deprecated 安全判定收敛至 @zero/agent-security PolicyEngine（agent-security-impl）；
// 置信度/自主性待 agent-memory（2.5）后另行立项。下个清理窗口删除。
/** @deprecated 安全判定收敛至 @zero/agent-security PolicyEngine（agent-security-impl） */
export { ConfidenceEvaluator } from "./confidence-evaluator.js";
/** @deprecated 安全判定收敛至 @zero/agent-security PolicyEngine（agent-security-impl） */
export { RiskClassifier } from "./risk-classifier.js";
/** @deprecated 非安全职责，待 agent-memory（2.5）后另行立项 */
export { ProgressiveAutonomy } from "./progressive-autonomy.js";
/** @deprecated 安全判定收敛至 @zero/agent-security PolicyEngine（agent-security-impl） */
export { HitlGate } from "./hitl-gate.js";
// Phase 4: Cross-session handoff — SessionHandoffManager 已删除（agent-memory-impl）：
// 跨会话交接语义由 @zero/agent-memory 写入/检索模式 + agent-runtime TaskCheckpoint 承载。