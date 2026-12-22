/**
 * models.yaml 配置面（agent-models-impl 决策 6）。
 *
 * 配置嵌套（models 挂在 provider 下，手写友好）、契约扁平（解析后打平为
 * ProviderDescriptor + ModelDescriptor[]，providerId 回填），registry 只认扁平注册。
 *
 * 安全红线：配置只接受 keyRef 引用，明文 apiKey 字段解析报错。
 */

import { parse } from "yaml";
import type { ModelCapability, ModelDescriptor, ProviderDescriptor } from "@zero/agent-models";

// ─────────────────────────────────────────────────────────────
// YAML 配置形状（嵌套）
// ─────────────────────────────────────────────────────────────

export interface ModelConfigEntry {
  modelId: string;
  displayName?: string;
  capabilities?: string[];
  contextWindowTokens: number;
  maxOutputTokens?: number;
  costPerMillion?: { input: number; output: number };
  /** 模型级密钥引用（覆盖 provider 级） */
  keyRef?: string;
}

export interface ProviderConfigEntry {
  providerId: string;
  /** 协议轨：anthropic | openai（ollama 用 openai） */
  kind: "anthropic" | "openai";
  displayName?: string;
  baseUrl?: string;
  /** agent-secrets store 引用（如 model.glm-plan.key） */
  keyRef?: string;
  authKind?: "api-key" | "oauth";
  modelAliases?: { sonnet?: string; opus?: string; haiku?: string };
  models?: ModelConfigEntry[];
}

export interface ModelsConfig {
  /** 用户默认模型，复合形式 "providerId/modelId" */
  defaultModel?: string;
  providers: ProviderConfigEntry[];
}

/** Ensure a shared catalog has unambiguous provider/model identity. */
export function validateUniqueModelIds(config: ModelsConfig): void {
  const providers = new Set<string>();
  for (const provider of config.providers) {
    if (provider.providerId.includes("/")) throw new Error("Provider ID must not contain / in a shared catalog");
    if (providers.has(provider.providerId)) throw new Error(`Duplicate provider ID: ${provider.providerId}`);
    providers.add(provider.providerId);
    const models = new Set<string>();
    for (const model of provider.models ?? []) {
      if (models.has(model.modelId)) throw new Error(`Duplicate model ID under ${provider.providerId}`);
      models.add(model.modelId);
    }
  }
}

// ─────────────────────────────────────────────────────────────
// 解析产物（扁平）
// ─────────────────────────────────────────────────────────────

export interface ParsedModelsConfig {
  providers: ProviderDescriptor[];
  models: ModelDescriptor[];
  /** defaultModel 复合形式解析结果；未声明时 null */
  active: { providerId: string; modelId: string } | null;
}

const VALID_CAPABILITIES: ReadonlySet<string> = new Set([
  "text", "vision", "audio-input", "audio-output", "image-generation",
  "video-generation", "tool-calling", "streaming", "reasoning", "embedding",
]);

/** 明文 apiKey 拒绝（递归检查任意层级） */
function rejectPlaintextApiKey(obj: unknown, path: string): void {
  if (obj === null || typeof obj !== "object") return;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (k === "apiKey") {
      throw new Error(
        `models.yaml: 明文 apiKey 不被接受（${path}.${k}）；请改用 keyRef 引用 agent-secrets store（如 model.<provider>.key）`,
      );
    }
    rejectPlaintextApiKey(v, `${path}.${k}`);
  }
}

/**
 * 解析 models.yaml 原文 → 扁平 descriptor 集合。
 * - 嵌套 models 打平，providerId 回填
 * - defaultModel 复合形式 "providerId/modelId" 解析为 { providerId, modelId }
 * - 明文 apiKey 字段报错（只接受 keyRef）
 */
export function parseModelsConfig(raw: string): ParsedModelsConfig {
  const config = parse(raw) as ModelsConfig;
  if (!config || typeof config !== "object" || !Array.isArray(config.providers)) {
    throw new Error("models.yaml: 缺少 providers 数组");
  }
  rejectPlaintextApiKey(config, "models");

  const providers: ProviderDescriptor[] = [];
  const models: ModelDescriptor[] = [];

  for (const p of config.providers) {
    if (!p.providerId || typeof p.providerId !== "string") {
      throw new Error("models.yaml: provider 缺少 providerId");
    }
    if (p.kind !== "anthropic" && p.kind !== "openai") {
      throw new Error(`models.yaml: provider '${p.providerId}' kind 必须为 anthropic | openai（协议轨语义；ollama 用 openai）`);
    }
    providers.push({
      providerId: p.providerId,
      kind: p.kind,
      ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
      ...(p.keyRef ? { keyRef: p.keyRef } : {}),
      ...(p.authKind ? { authKind: p.authKind } : {}),
      ...(p.displayName ? { displayName: p.displayName } : {}),
      ...(p.modelAliases ? { modelAliases: p.modelAliases } : {}),
    });

    for (const m of p.models ?? []) {
      if (!m.modelId || typeof m.modelId !== "string") {
        throw new Error(`models.yaml: provider '${p.providerId}' 下某模型缺少 modelId`);
      }
      if (!Number.isSafeInteger(m.contextWindowTokens) || m.contextWindowTokens <= 0) {
        throw new Error(`models.yaml: 模型 '${p.providerId}/${m.modelId}' 缺少有效的 contextWindowTokens`);
      }
      if (m.maxOutputTokens !== undefined && (!Number.isSafeInteger(m.maxOutputTokens) || m.maxOutputTokens <= 0 || m.maxOutputTokens >= m.contextWindowTokens)) {
        throw new Error(`models.yaml: 模型 '${p.providerId}/${m.modelId}' 的 maxOutputTokens 必须为小于上下文窗口的正整数`);
      }
      if (m.capabilities !== undefined && !Array.isArray(m.capabilities)) {
        throw new Error(`models.yaml: 模型 '${p.providerId}/${m.modelId}' 的 capabilities 必须为数组`);
      }
      const capabilities = (m.capabilities ?? ["text"]).filter((c) => {
        if (!VALID_CAPABILITIES.has(c)) {
          throw new Error(`models.yaml: 模型 '${p.providerId}/${m.modelId}' 含未知能力 '${c}'`);
        }
        return true;
      }) as ModelCapability[];
      models.push({
        modelId: m.modelId,
        providerId: p.providerId,
        displayName: m.displayName ?? m.modelId,
        capabilities,
        contextWindowTokens: m.contextWindowTokens,
        ...(m.maxOutputTokens !== undefined ? { maxOutputTokens: m.maxOutputTokens } : {}),
        ...(m.costPerMillion ? { costPerMillion: m.costPerMillion } : {}),
        ...(m.keyRef ? { keyRef: m.keyRef } : {}),
      });
    }
  }

  let active: ParsedModelsConfig["active"] = null;
  if (config.defaultModel) {
    const slash = config.defaultModel.indexOf("/");
    if (slash <= 0 || slash === config.defaultModel.length - 1) {
      throw new Error(`models.yaml: defaultModel 须为 "providerId/modelId" 复合形式，得到 '${config.defaultModel}'`);
    }
    active = {
      providerId: config.defaultModel.slice(0, slash),
      modelId: config.defaultModel.slice(slash + 1),
    };
  }

  return { providers, models, active };
}
