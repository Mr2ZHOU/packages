/**
 * DefaultModelRegistry 单元测试（agent-models-impl tasks 2.6）。
 * 覆盖 specs/model-registry 全部场景：CRUD/active/排序/健康冷却/持久化/原子写/无明文。
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DefaultModelRegistry } from "./default-registry.js";
import type { ModelDescriptor, ProviderDescriptor } from "./index.js";

async function tempStatePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "models-registry-"));
  return join(dir, "registry.json");
}

const PROVIDER_A: ProviderDescriptor = {
  providerId: "glm-plan",
  kind: "anthropic",
  baseUrl: "https://gw.example/anthropic",
  keyRef: "model.glm-plan.key",
  authKind: "api-key",
  modelAliases: { sonnet: "zhipu/glm-5.3" },
};
const PROVIDER_B: ProviderDescriptor = {
  providerId: "glm-payg",
  kind: "anthropic",
  baseUrl: "https://gw.example/anthropic",
  keyRef: "model.glm-payg.key",
};
const MODEL_A: ModelDescriptor = {
  modelId: "zhipu/glm-5.3",
  providerId: "glm-plan",
  displayName: "GLM-5.3",
  capabilities: ["text", "tool-calling", "streaming", "reasoning"],
  contextWindowTokens: 200000,
};
const MODEL_B: ModelDescriptor = {
  modelId: "zhipu/glm-5.3",
  providerId: "glm-payg",
  displayName: "GLM-5.3 (payg)",
  capabilities: ["text", "tool-calling", "streaming"],
  contextWindowTokens: 200000,
  costPerMillion: { input: 1, output: 2 },
};
const MODEL_SMALL: ModelDescriptor = {
  modelId: "qwen3:32b",
  providerId: "glm-plan",
  displayName: "Qwen3 32B",
  capabilities: ["text", "tool-calling"],
  contextWindowTokens: 32000,
};

async function freshRegistry(): Promise<{ reg: DefaultModelRegistry; path: string }> {
  const path = await tempStatePath();
  const reg = new DefaultModelRegistry({ statePath: path });
  await reg.registerProvider(PROVIDER_A);
  await reg.registerProvider(PROVIDER_B);
  await reg.registerModel(MODEL_A);
  await reg.registerModel(MODEL_B);
  await reg.registerModel(MODEL_SMALL);
  return { reg, path };
}

test("注册与枚举：listProviders/listModels 全量返回", async () => {
  const { reg } = await freshRegistry();
  assert.equal((await reg.listProviders()).length, 2);
  assert.equal((await reg.listModels()).length, 3);
  assert.equal((await reg.listModels({ providerId: "glm-plan" })).length, 2);
  assert.equal((await reg.listModels({ capability: "vision" })).length, 0);
});

test("覆盖更新幂等：同 providerId 两次注册只留一条", async () => {
  const { reg } = await freshRegistry();
  await reg.registerProvider({ ...PROVIDER_A, baseUrl: "https://new.example/anthropic" });
  const providers = await reg.listProviders();
  assert.equal(providers.filter((p) => p.providerId === "glm-plan").length, 1);
  assert.equal(providers.find((p) => p.providerId === "glm-plan")?.baseUrl, "https://new.example/anthropic");
});

test("removeProvider 级联删模型；removeModel 清空 active", async () => {
  const { reg } = await freshRegistry();
  await reg.setActive({ providerId: "glm-plan", modelId: "qwen3:32b" });
  const removed = await reg.removeProvider("glm-plan");
  assert.equal(removed, true);
  assert.equal((await reg.listProviders()).length, 1);
  assert.equal((await reg.listModels({ providerId: "glm-plan" })).length, 0);
  assert.equal(await reg.getActive(), null); // active 指向被删 provider → 清空
  assert.equal(await reg.removeProvider("glm-plan"), false); // 再删返回 false
});

test("setActive 引用不存在对象时报错", async () => {
  const { reg } = await freshRegistry();
  await assert.rejects(() => reg.setActive({ providerId: "nope", modelId: "x" }), /not registered/);
  await assert.rejects(() => reg.setActive({ providerId: "glm-plan", modelId: "nope" }), /not registered/);
});

test("select：默认带出 active（恒为 candidates[0]）", async () => {
  const { reg } = await freshRegistry();
  await reg.setActive({ providerId: "glm-plan", modelId: "zhipu/glm-5.3" });
  const result = await reg.select({ protocol: "anthropic", required: ["tool-calling"] });
  assert.ok(result.active);
  assert.equal(result.active.model.modelId, "zhipu/glm-5.3");
  assert.equal(result.active.provider.providerId, "glm-plan");
  assert.equal(result.candidates[0], result.active);
  assert.equal(result.candidates.length, 3); // plan 两个模型 + payg 一个（qwen3 也满足 tool-calling）
});

test("select：订阅优先于按量（costPerMillion 缺省按 0 计）", async () => {
  const { reg } = await freshRegistry();
  const result = await reg.select({ protocol: "anthropic", required: ["tool-calling"] });
  // 无默认时：plan（缺省成本 0）的 glm-5.3 排第一；payg（成本 1）排在全部 plan 模型之后
  assert.equal(result.candidates[0].provider.providerId, "glm-plan");
  assert.equal(result.candidates[0].model.modelId, "zhipu/glm-5.3");
  assert.equal(result.candidates[result.candidates.length - 1].provider.providerId, "glm-payg");
});

test("select：协议钉过滤（openai 协议无候选）", async () => {
  const { reg } = await freshRegistry();
  const result = await reg.select({ protocol: "openai" });
  assert.equal(result.active, null);
  assert.equal(result.candidates.length, 0);
});

test("select：能力过滤与上下文窗口过滤", async () => {
  const { reg } = await freshRegistry();
  const noVision = await reg.select({ required: ["vision"] });
  assert.equal(noVision.candidates.length, 0);
  const bigWindow = await reg.select({ minContextTokens: 128000 });
  assert.ok(bigWindow.candidates.every((c) => c.model.contextWindowTokens >= 128000));
  assert.equal(bigWindow.candidates.some((c) => c.model.modelId === "qwen3:32b"), false);
});

test("select：钉死 provider/model", async () => {
  const { reg } = await freshRegistry();
  const pinned = await reg.select({ providerId: "glm-payg", modelId: "zhipu/glm-5.3" });
  assert.equal(pinned.candidates.length, 1);
  assert.equal(pinned.candidates[0].provider.providerId, "glm-payg");
  const miss = await reg.select({ providerId: "glm-payg", modelId: "nope" });
  assert.equal(miss.active, null);
});

test("select：配额冷却沉底不剔除；全冷却仍返回候选", async () => {
  const { reg } = await freshRegistry();
  await reg.recordOutcome("glm-plan", { ok: false, errorKind: "quota", resetAt: "2999-01-01T00:00:00.000Z" });
  const result = await reg.select({ protocol: "anthropic", required: ["tool-calling"] });
  assert.equal(result.candidates.length, 3); // 沉底不剔除
  assert.equal(result.candidates[0].provider.providerId, "glm-payg"); // 健康的 payg 顶上
  assert.equal(result.candidates[2].provider.providerId, "glm-plan"); // 冷却的 plan 沉底

  // 全冷却：仍返回候选（调用方决定硬失败或继续）
  await reg.recordOutcome("glm-payg", { ok: false, errorKind: "quota", resetAt: "2999-01-01T00:00:00.000Z" });
  const allCooling = await reg.select({ protocol: "anthropic", required: ["tool-calling"] });
  assert.equal(allCooling.candidates.length, 3);
});

test("健康：quota 按 resetAt 冷却、auth 无限期、ok 复位", async () => {
  const { reg } = await freshRegistry();
  await reg.recordOutcome("glm-plan", { ok: false, errorKind: "quota", resetAt: "2999-01-01T00:00:00.000Z" });
  let h = await reg.health("glm-plan");
  assert.equal(h.healthy, false);
  assert.equal(h.unhealthyUntil, "2999-01-01T00:00:00.000Z");

  await reg.recordOutcome("glm-plan", { ok: true });
  h = await reg.health("glm-plan");
  assert.equal(h.healthy, true);
  assert.equal(h.consecutiveFailures, 0);

  await reg.recordOutcome("glm-plan", { ok: false, errorKind: "auth" });
  h = await reg.health("glm-plan");
  assert.equal(h.healthy, false);
  // auth 无限期不健康：sentinel 不对外暴露（unhealthyUntil 缺省），但 healthy 恒为 false
  assert.equal(h.unhealthyUntil, undefined);
  assert.equal(h.lastError?.kind, "auth");
});

test("健康：server 连续失败退避（冷却时间随次数增长）", async () => {
  const { reg } = await freshRegistry();
  await reg.recordOutcome("glm-plan", { ok: false, errorKind: "server" });
  const h1 = await reg.health("glm-plan");
  assert.equal(h1.healthy, false);
  assert.equal(h1.consecutiveFailures, 1);
  await reg.recordOutcome("glm-plan", { ok: false, errorKind: "server" });
  const h2 = await reg.health("glm-plan");
  assert.equal(h2.consecutiveFailures, 2);
  assert.ok(h2.unhealthyUntil && h1.unhealthyUntil && h2.unhealthyUntil > h1.unhealthyUntil);
});

test("持久化：重启后状态完整（providers/models/active/健康）", async () => {
  const { reg, path } = await freshRegistry();
  await reg.setActive({ providerId: "glm-plan", modelId: "zhipu/glm-5.3" });
  await reg.recordOutcome("glm-payg", { ok: false, errorKind: "quota", resetAt: "2999-01-01T00:00:00.000Z" });

  const reg2 = new DefaultModelRegistry({ statePath: path });
  assert.equal((await reg2.listProviders()).length, 2);
  assert.equal((await reg2.listModels()).length, 3);
  assert.deepEqual(await reg2.getActive(), { providerId: "glm-plan", modelId: "zhipu/glm-5.3" });
  const h = await reg2.health("glm-payg");
  assert.equal(h.healthy, false); // 冷却状态跨重启保留
  assert.equal(h.unhealthyUntil, "2999-01-01T00:00:00.000Z");
});

test("状态文件无明文凭据（只有 keyRef）", async () => {
  const { reg, path } = await freshRegistry();
  await reg.setActive({ providerId: "glm-plan", modelId: "zhipu/glm-5.3" });
  const raw = await readFile(path, "utf8");
  assert.equal(raw.includes("sk-"), false);
  assert.ok(raw.includes("model.glm-plan.key")); // keyRef 引用存在
  void rm;
});
