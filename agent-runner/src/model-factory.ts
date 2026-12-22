/**
 * createRunner — 按选型结果构造 runner（agent-models-impl 决策 8）。
 *
 * 选型（ModelRegistry.select）与构造（本工厂）分离：
 * - registry 回答「用哪个模型」（active + 有序降级候选）
 * - 本工厂回答「怎么构造」（kind → SdkRunner / OpenAiRunner 的 switch 内聚在此）
 *
 * 凭据由宿主解析（provider.keyRef / model.keyRef → agent-secrets store.get），
 * 本工厂只接收明文 credentials，不依赖 agent-secrets。
 */

import type { AgentRunner } from "@zero/agent-types";
import type { ModelSelection } from "@zero/agent-models";
import { assertSdkEnabled } from "./sdk-disabled.js";
import { OpenAiRunner } from "./openai-runner.js";

/** 宿主解析好的凭据（明文只在内存，不落盘不进日志） */
export interface RunnerCredentials {
  /** API key / auth token（来自 store.get(provider.keyRef 或 model.keyRef)） */
  authToken: string;
}

export interface CreateRunnerOptions {
  /** registry.select 的产物（model + provider 配对） */
  selection: ModelSelection;
  credentials: RunnerCredentials;
  /** SdkRunner 透传参数（idle 超时等） */
  sdkTimeoutMs?: number;
  /** Enforce the input budget and let the provider choose its output limit. */
  providerManagedOutput?: boolean;
  allowUnknownImageTokens?: boolean;
  /**
   * observability sink（agent-observability-impl）：注入后 SDK 轨飞行记录
   * 异常出口改 emit run.exit 事件（进程级资源，非 per-run 语义，故在工厂参数）。
   * 未注入时保持 console.log dump（零回归）。
   */
  observability?: import("@zero/agent-observability").ObservabilityStore;
  /** Provider-specific image estimator; null means the image cannot safely be estimated. */
  estimateImageTokens?: (image: Readonly<Record<string, unknown>>) => number | null;
}

/** DeepSeek documents a maximum of 1024 image tokens for deepseek-flash. */
function isOfficialDeepSeek(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    return url.origin === "https://api.deepseek.com" && ["", "/", "/v1", "/v1/"].includes(url.pathname) && !url.search && !url.hash && !url.username && !url.password;
  } catch { return false; }
}
export function deepseekImageEstimator(baseUrl: string | undefined, modelId: string): CreateRunnerOptions["estimateImageTokens"] {
  if (modelId === "deepseek-flash" && isOfficialDeepSeek(baseUrl)) return () => 1024;
  // This gateway/model combination is explicitly configured to use the
  // official DeepSeek upper bound. Other gateways and aliases remain unknown.
  try {
    if (!baseUrl) return undefined;
    const url = new URL(baseUrl);
    if (url.origin === "https://ai-kas.kso.net" && ["/codeplan/v1", "/codeplan/v1/"].includes(url.pathname) && !url.search && !url.hash && !url.username && !url.password && modelId === "deepseek/deepseek-v4.1-flash") return () => 1024;
  } catch { /* Invalid provider URLs must not acquire an estimator. */ }
  return undefined;
}

/**
 * 按协议轨构造 runner：
 * - anthropic → 暂停使用，返回明确错误（SDK 实现和配置保留）
 * - openai    → OpenAiRunner（baseUrl/modelId/maxOutputTokens/credentials）
 */
export function createRunner(opts: CreateRunnerOptions): AgentRunner {
  const { selection, credentials } = opts;
  const { model, provider } = selection;

  if (provider.kind === "anthropic") {
    assertSdkEnabled();
    throw new Error("Anthropic SDK 执行轨暂不可用");
  }

  // openai 协议轨（含 ollama 等本地兼容服务）
  const imageEstimator = opts.estimateImageTokens ?? deepseekImageEstimator(provider.baseUrl, model.modelId);
  return new OpenAiRunner(
    provider.baseUrl ?? "",
    model.modelId,
    opts.providerManagedOutput ? undefined : model.maxOutputTokens,
    credentials.authToken,
    undefined,
    {
      providerId: provider.providerId,
      supportsVision: model.capabilities.includes("vision"),
      contextWindowTokens: model.contextWindowTokens,
      ...(opts.providerManagedOutput ? { providerManagedOutput: true } : {}),
      ...(opts.allowUnknownImageTokens ? { allowUnknownImageTokens: true } : {}),
      ...(imageEstimator ? { estimateImageTokens: imageEstimator } : {}),
      ...(isOfficialDeepSeek(provider.baseUrl) ? { preserveReasoning: true } : {}),
    },
  );
}
