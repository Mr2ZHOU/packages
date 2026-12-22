/**
 * models.yaml 解析单元测试（agent-models-impl tasks 4.3）。
 * 覆盖：嵌套打平全字段回填、defaultModel 复合解析、明文拒绝、缺字段容错。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { parseModelsConfig } from "./models-config.js";

const VALID_YAML = `
defaultModel: glm-plan/zhipu/glm-5.3

providers:
  - providerId: glm-plan
    kind: anthropic
    displayName: GLM Coding Plan
    baseUrl: https://ai-kas.example/codeplan/anthropic
    keyRef: model.glm-plan.key
    authKind: api-key
    modelAliases:
      sonnet: zhipu/glm-5.3
      haiku: zhipu/glm-4.7
    models:
      - modelId: zhipu/glm-5.3
        displayName: GLM-5.3
        capabilities: [text, tool-calling, streaming, reasoning]
        contextWindowTokens: 200000
      - modelId: zhipu/glm-4.7
        capabilities: [text, tool-calling]
        contextWindowTokens: 131072
        maxOutputTokens: 8192

  - providerId: local-ollama
    kind: openai
    baseUrl: http://127.0.0.1:11434/v1
    models:
      - modelId: qwen3:32b
        capabilities: [text, tool-calling]
        contextWindowTokens: 131072
        costPerMillion: { input: 0, output: 0 }
`;

test("嵌套配置解析打平：providerId 回填", () => {
  const parsed = parseModelsConfig(VALID_YAML);
  assert.equal(parsed.providers.length, 2);
  assert.equal(parsed.models.length, 3);

  const plan = parsed.providers.find((p) => p.providerId === "glm-plan");
  assert.ok(plan);
  assert.equal(plan.kind, "anthropic");
  assert.equal(plan.baseUrl, "https://ai-kas.example/codeplan/anthropic");
  assert.equal(plan.keyRef, "model.glm-plan.key");
  assert.equal(plan.authKind, "api-key");
  assert.equal(plan.modelAliases?.sonnet, "zhipu/glm-5.3");

  const glm = parsed.models.find((m) => m.providerId === "glm-plan" && m.modelId === "zhipu/glm-5.3");
  assert.ok(glm);
  assert.equal(glm.displayName, "GLM-5.3");
  assert.deepEqual([...glm.capabilities].sort(), ["reasoning", "streaming", "text", "tool-calling"]);
  assert.equal(glm.contextWindowTokens, 200000);

  const glm47 = parsed.models.find((m) => m.modelId === "zhipu/glm-4.7");
  assert.ok(glm47);
  assert.equal(glm47.providerId, "glm-plan"); // providerId 回填
  assert.equal(glm47.maxOutputTokens, 8192);
  assert.equal(glm47.displayName, "zhipu/glm-4.7"); // 缺省取 modelId

  const qwen = parsed.models.find((m) => m.modelId === "qwen3:32b");
  assert.ok(qwen);
  assert.equal(qwen.providerId, "local-ollama");
  assert.deepEqual(qwen.costPerMillion, { input: 0, output: 0 });
});

test("defaultModel 复合形式解析", () => {
  const parsed = parseModelsConfig(VALID_YAML);
  assert.deepEqual(parsed.active, { providerId: "glm-plan", modelId: "zhipu/glm-5.3" });
});

test("无 defaultModel 时 active 为 null", () => {
  const parsed = parseModelsConfig("providers:\n  - providerId: p\n    kind: openai\n");
  assert.equal(parsed.active, null);
  assert.equal(parsed.models.length, 0);
});

test("明文 apiKey 拒绝（provider 级与 model 级）", () => {
  assert.throws(
    () => parseModelsConfig("providers:\n  - providerId: p\n    kind: openai\n    apiKey: sk-xxx\n"),
    /apiKey/,
  );
  assert.throws(
    () =>
      parseModelsConfig(
        "providers:\n  - providerId: p\n    kind: openai\n    models:\n      - modelId: m\n        contextWindowTokens: 1000\n        apiKey: sk-yyy\n",
      ),
    /apiKey/,
  );
});

test("缺字段容错：缺 providerId / 非法 kind / 缺 contextWindowTokens / 未知能力", () => {
  assert.throws(() => parseModelsConfig("providers:\n  - kind: openai\n"), /providerId/);
  assert.throws(
    () => parseModelsConfig("providers:\n  - providerId: p\n    kind: ollama\n"),
    /anthropic \| openai/,
  );
  assert.throws(
    () => parseModelsConfig("providers:\n  - providerId: p\n    kind: openai\n    models:\n      - modelId: m\n"),
    /contextWindowTokens/,
  );
  assert.throws(
    () =>
      parseModelsConfig(
        "providers:\n  - providerId: p\n    kind: openai\n    models:\n      - modelId: m\n        contextWindowTokens: 1000\n        capabilities: [telepathy]\n",
      ),
    /telepathy/,
  );
});

test("defaultModel 非法复合形式报错", () => {
  assert.throws(() => parseModelsConfig("defaultModel: no-slash\nproviders: []\n"), /providerId\/modelId/);
  assert.throws(() => parseModelsConfig("defaultModel: /model\nproviders: []\n"), /providerId\/modelId/);
});

test("模型窗口、输出上限和视觉能力分别校验", () => {
  const model = (window: string, output = "", capabilities = "") => `providers:\n  - providerId: p\n    kind: openai\n    models:\n      - modelId: m\n        contextWindowTokens: ${window}\n${output}${capabilities}`;
  for (const size of ["128000", "1000000", "170001"]) assert.equal(parseModelsConfig(model(size)).models[0]?.contextWindowTokens, Number(size));
  assert.deepEqual(parseModelsConfig(model("128000")).models[0]?.capabilities, ["text"]);
  assert.ok(parseModelsConfig(model("1000000", "", "        capabilities: [text, vision]\n")).models[0]?.capabilities.includes("vision"));
  for (const value of ["0", "-1", "1.5", "128000", "128001"]) assert.throws(() => parseModelsConfig(model("128000", `        maxOutputTokens: ${value}\n`)), /maxOutputTokens/);
  assert.throws(() => parseModelsConfig(model("128000", "", "        capabilities: vision\n")), /capabilities/);
});
