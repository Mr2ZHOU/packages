import { DefaultModelRegistry } from "./index.js";
import type { ModelRegistry, ModelSelectionRequest } from "./index.js";

// 契约形状冒烟：新接口可被空实现满足（类型层验证）
const registry: ModelRegistry = {
  registerProvider: async () => {},
  registerModel: async () => {},
  listModels: async () => [],
  listProviders: async () => [],
  removeProvider: async () => false,
  removeModel: async () => false,
  getActive: async () => null,
  setActive: async () => {},
  select: async () => ({ active: null, candidates: [] }),
  recordOutcome: async () => {},
  health: async () => ({ healthy: true, consecutiveFailures: 0 }),
};
void registry;

// DefaultModelRegistry 行为冒烟：注册 → select → active 带出
const reg = new DefaultModelRegistry();
await reg.registerProvider({
  providerId: "glm-plan",
  kind: "anthropic",
  baseUrl: "https://example.invalid/anthropic",
  keyRef: "model.glm-plan.key",
  authKind: "api-key",
  modelAliases: { sonnet: "zhipu/glm-5.3" },
});
await reg.registerModel({
  modelId: "zhipu/glm-5.3",
  providerId: "glm-plan",
  displayName: "GLM-5.3",
  capabilities: ["text", "tool-calling", "streaming", "reasoning"],
  contextWindowTokens: 200000,
});
await reg.setActive({ providerId: "glm-plan", modelId: "zhipu/glm-5.3" });

const req: ModelSelectionRequest = { protocol: "anthropic", required: ["tool-calling"] };
const result = await reg.select(req);
if (!result.active) throw new Error("smoke: active should not be null");
if (result.active.model.modelId !== "zhipu/glm-5.3") throw new Error("smoke: wrong active model");
if (result.active.provider.providerId !== "glm-plan") throw new Error("smoke: wrong active provider");
if (result.candidates[0] !== result.active) throw new Error("smoke: active must be candidates[0]");

// 配额冷却：沉底不剔除
await reg.recordOutcome("glm-plan", { ok: false, errorKind: "quota", resetAt: "2999-01-01T00:00:00.000Z" });
const cooled = await reg.select(req);
if (cooled.candidates.length !== 1) throw new Error("smoke: cooling candidate must stay (sink, not drop)");
const h = await reg.health("glm-plan");
if (h.healthy !== false) throw new Error("smoke: provider should be cooling");

// ok 复位
await reg.recordOutcome("glm-plan", { ok: true });
const recovered = await reg.health("glm-plan");
if (recovered.healthy !== true) throw new Error("smoke: ok should reset health");

console.log("agent-models smoke OK");
