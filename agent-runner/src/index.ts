/**
 * @zero/agent-runner —— LLM 内核（AgentRunner 接口）的具体实现。
 *
 * 设计要点（abstraction-and-modularity）：
 * - 接口（AgentRunner / RunOptions / RunnerResult）在 @zero/agent-types；
 * - 每个实现单独成文件（sdk-runner.ts / openai-runner.ts）；
 * - 工厂 createRunner()（model-factory.ts）按选型结果（ModelSelection）构造实例，
 *   选型本身由 @zero/agent-models 的 ModelRegistry 负责（agent-models-impl 收敛：
 *   旧 getRunner/RunnerProvider/GetRunnerOptions 已删除，零消费者无兼容期）。
 *
 * 注意：本包**不**读 `src/config.ts`。所有 provider 相关配置必须由调用方
 * 通过 CreateRunnerOptions / SdkRunnerOptions 传入。
 */
import type { AgentRunner } from "@zero/agent-types";
import { SdkRunner, type SdkRunnerOptions } from "./sdk-runner.js";
import {
  OpenAiRunner,
  READ_ONLY_INSPECTION_TOOLS,
  NON_MUTATING_META_TOOLS,
  buildToolErrorWirePayload,
  createForceSynthesisController,
  describeReadOnlyToolCall,
  formatShellToolResultForWire,
  formatToolResultForWire,
  isBuiltInReadOnlySkillScript,
  type BudgetExtensionEvent,
  type CompactionRecord,
  type ForceSynthesisController,
  type ForceSynthesisSignal,
  type MicroPruneConfig,
  type OpenAiRunOptions,
  type OpenAiRunnerResult,
  type ReadEvidenceEntry,
  type RunBudgetPolicy,
  type ToolAccessClass,
} from "./openai-runner.js";
export {
  classifyAndCanonicalizeShellCommand,
  extractShellCommandTarget,
  type ShellCommandClassification,
} from "./shell-read-classifier.js";
export {
  UniversalLoopBreaker,
  DEFAULT_LOOP_BREAKER_CONFIG,
  normalizeErrorSignature,
  type LoopBreakerAction,
  type LoopBreakerBatchDecision,
  type LoopBreakerCallInput,
  type LoopBreakerCallOutcome,
  type LoopBreakerConfig,
  type LoopBreakerEvent,
  type LoopBreakerKind,
  type LoopBreakerProgressHealth,
  type ResolvedLoopBreakerConfig,
} from "./loop-breaker.js";
export {
  selectCompactionBoundary,
  type CompactionBoundaryOptions,
} from "./compact/context-boundary.js";

export {
  SdkRunner,
  OpenAiRunner,
  READ_ONLY_INSPECTION_TOOLS,
  NON_MUTATING_META_TOOLS,
  buildToolErrorWirePayload,
  createForceSynthesisController,
  describeReadOnlyToolCall,
  formatShellToolResultForWire,
  formatToolResultForWire,
  isBuiltInReadOnlySkillScript,
};
export type {
  BudgetExtensionEvent,
  CompactionRecord,
  ForceSynthesisController,
  ForceSynthesisSignal,
  MicroPruneConfig,
  OpenAiRunOptions,
  OpenAiRunnerResult,
  ReadEvidenceEntry,
  RunBudgetPolicy,
  ToolAccessClass,
};
export type { SdkRunnerOptions } from "./sdk-runner.js";
export { estimateRequestBudget, type ObservedPromptUsage, type RequestBudget, type RequestBudgetInput } from "./request-budget.js";
export { buildSdkEnv, type SdkEnvOptions } from "./env.js";
export {
  createRunner,
  type CreateRunnerOptions,
  type RunnerCredentials,
} from "./model-factory.js";
export {
  ZERO_MCP_NAME,
  createZeroMcpServerFromRunnerTools,
  toAllowedToolNamesFromRunnerTools,
} from "./zero-mcp.js";
export {
  askUserQuestionManager,
  AskUserQuestionManagerImpl,
  ASK_USER_QUESTION_KIND,
  type AskQuestionOption,
  type AskQuestionItem,
  type AskUserQuestionEvent,
  type AskQuestionExpiredEvent,
  type AskUserListeners,
  type AskUserAnswers,
  type AskUserResolution,
  type AskOptions,
} from "./ask-user/manager.js";
export {
  SegmentCompactor,
  ContextCompactor,
  createSegmentCompactor,
  DefaultCompactStrategy,
  estimateTokens,
  countMessageTokens,
  countMessagesTokens,
  summarizeSegment,
  summarizeSegments,
  SUMMARY_PREFIX,
  defaultPreserveAnchors,
  defaultPlanSegments,
  detectRoundBoundaries,
  type SummaryLlmClient,
  type CompactorOptions,
} from "./compact/index.js";
export { LongLivedSdkRunner } from "./longlived-sdk-runner.js";
export type { LongLivedRunOptions } from "./longlived-sdk-runner.js";
