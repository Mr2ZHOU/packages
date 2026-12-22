/**
 * Model registry contracts — 模型/Provider 注册公共契约与实现。
 *
 * 让产品按能力选择模型：补全、长对话、视觉、AIGC、Embedding。
 * Runner（agent-runner）继续负责协议执行；本包负责“有哪些模型、什么能力、
 * 健康状态、成本与降级”。
 *
 * 契约修订（agent-models-impl）：
 * - kind 收窄为协议语义（"anthropic" | "openai"）：ollama 说 OpenAI 协议，
 *   自建网关双协议各注册一个 provider；厂商身份由 providerId 承载。
 * - select 返回 { active, candidates } 配对（active === candidates[0] ?? null）。
 * - 健康从描述符摘出（可变状态不进 readonly 描述符），经 recordOutcome 被动
 *   记录 + health 查询；quota 类按 resetAt 精确冷却（LlmQuotaError 语义）。
 * - 降级不对称性：Anthropic 轨会话不可跨模型（transcript 绑定网关+模型），
 *   运行中 failover 物理不可行——降级只在选型时发生（candidates 有序即降级序）。
 */

export type ModelCapability =
  | "text"
  | "vision"
  | "audio-input"
  | "audio-output"
  | "image-generation"
  | "video-generation"
  | "tool-calling"
  | "streaming"
  | "reasoning"
  | "embedding";

export interface ModelDescriptor {
  readonly modelId: string;
  readonly providerId: string;
  readonly displayName: string;
  readonly capabilities: ModelCapability[];
  readonly contextWindowTokens: number;
  readonly maxOutputTokens?: number;
  /** 每百万 token 成本（输入/输出），用于成本策略。缺省按 0 计（订阅语义：边际成本为零）——按量 provider 必须标注 */
  readonly costPerMillion?: { input: number; output: number };
  /** 模型级密钥引用（覆盖 provider 级 keyRef）；遵循 agent-secrets 三族规范 model.<provider>.key */
  readonly keyRef?: string;
}

/** 协议轨（决定执行路径的唯一依据）：anthropic = SdkRunner，openai = OpenAiRunner */
export type ProviderKind = "anthropic" | "openai";

export interface ProviderDescriptor {
  readonly providerId: string;
  /** 协议轨（非厂商标签）：ollama 用 "openai"，双协议网关注册两个 provider */
  readonly kind: ProviderKind;
  readonly baseUrl?: string;
  /** agent-secrets store 引用（如 "model.glm-plan.key"）；明文密钥不进 registry */
  readonly keyRef?: string;
  /** 凭据形态；oauth 的刷新流程不在本契约范围（静态 keyRef 手动维护） */
  readonly authKind?: "api-key" | "oauth";
  readonly displayName?: string;
  /** SDK 别名映射 → buildSdkEnv 的 modelSonnet/Opus/Haiku（ANTHROPIC_DEFAULT_*_MODEL） */
  readonly modelAliases?: { sonnet?: string; opus?: string; haiku?: string };
}

export interface ModelSelectionRequest {
  /** 候选必须全部满足的能力 */
  readonly required?: ModelCapability[];
  /** 偏好能力（命中数加分） */
  readonly prefer?: ModelCapability[];
  readonly maxCostPerMillion?: number;
  /** 上下文窗口下限（compact 阈值依据） */
  readonly minContextTokens?: number;
  /** 协议钉（AgentRole.provider 的落点）：只在该协议轨内排序 */
  readonly protocol?: ProviderKind;
  /** 钉死某 provider（多账号场景） */
  readonly providerId?: string;
  /** 钉死某模型 */
  readonly modelId?: string;
}

/** 一次选择 = 模型 + 它的通道（构造 runner 需要两者） */
export interface ModelSelection {
  readonly model: ModelDescriptor;
  readonly provider: ProviderDescriptor;
}

export interface ModelSelectionResult {
  /** 正在使用的；恒 === candidates[0] ?? null */
  readonly active: ModelSelection | null;
  /** 有序降级候选（可跨 provider）；冷却中的沉底但不剔除 */
  readonly candidates: ModelSelection[];
}

/** 被动健康记录（宿主从 runner 错误接线：LlmQuotaError / LlmProviderError） */
export type ModelOutcome =
  | { ok: true }
  | {
      ok: false;
      errorKind: "quota" | "auth" | "server" | "network" | "unknown";
      /** quota 类冷却结束时间（来自 LlmQuotaError.resetAt，如 5h/7d 窗口） */
      resetAt?: string;
      status?: number;
    };

export interface ProviderHealth {
  readonly healthy: boolean;
  /** 配额冷却结束时间（quota 类）；冷却期内排序沉底 */
  readonly unhealthyUntil?: string;
  readonly lastError?: { kind: string; at: string };
  readonly consecutiveFailures: number;
}

/** 用户默认选择（持久化，至多一个） */
export interface ActiveModelRef {
  readonly providerId: string;
  readonly modelId: string;
}

/**
 * ModelRegistry — 模型注册与选择。
 * 实现必须支持：能力过滤、健康检查（被动记录 + 配额冷却）、降级候选排序、
 * 状态持久化（providers/models/active/健康记录；不含明文凭据）。
 */
export interface ModelRegistry {
  registerProvider(provider: ProviderDescriptor): Promise<void>;
  registerModel(model: ModelDescriptor): Promise<void>;
  listModels(filter?: { providerId?: string; capability?: ModelCapability }): Promise<ModelDescriptor[]>;
  listProviders(): Promise<ProviderDescriptor[]>;
  removeProvider(providerId: string): Promise<boolean>;
  removeModel(providerId: string, modelId: string): Promise<boolean>;

  /** 用户默认（持久化）；引用不存在对象时报错 */
  getActive(): Promise<ActiveModelRef | null>;
  setActive(active: ActiveModelRef): Promise<void>;

  select(request?: ModelSelectionRequest): Promise<ModelSelectionResult>;

  /** 被动记录调用结果（quota 冷却 / auth 无限期 / ok 复位）；modelId 预留模型粒度 */
  recordOutcome(providerId: string, outcome: ModelOutcome, modelId?: string): Promise<void>;
  health(providerId: string): Promise<ProviderHealth>;
  /** 主动探测（可选能力）；缺省实现 no-op（被动记录零成本且准确） */
  probe?(providerId: string): Promise<boolean>;
}

export { DefaultModelRegistry, type DefaultModelRegistryOptions } from "./default-registry.js";
