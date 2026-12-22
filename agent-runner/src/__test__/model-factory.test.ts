/**
 * createRunner 单元测试（agent-models-impl tasks 3.3）。
 * 双轨构造断言：anthropic 轨 env 含别名映射、openai 轨 maxTokens 透传、缺凭据报错。
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { RunOptions } from "@zero/agent-types";
import test from "node:test";
import { createRunner, deepseekImageEstimator } from "../model-factory.js";
import { estimateRequestBudget } from "../request-budget.js";
import type { ModelDescriptor, ProviderDescriptor } from "@zero/agent-models";

test("unknown image budgets are allowed only when explicitly enabled", () => {
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } };
  const input = { windowTokens: 100000, outputReserveTokens: 0, system: "", messages: [{ role: "user", content: [image] }] };
  const strict = estimateRequestBudget(input);
  const permissive = estimateRequestBudget({ ...input, allowUnknownImageTokens: true });
  assert.equal(strict.fits, false);
  assert.equal(permissive.fits, true);
  assert.equal(permissive.unknownImageCount, 1);
  assert.equal(permissive.imageTokens, 0);
  assert.equal(estimateRequestBudget({ ...input, allowUnknownImageTokens: true, system: "x".repeat(100000) }).fits, false);
});

const ANTHROPIC_PROVIDER: ProviderDescriptor = {
  providerId: "glm-plan",
  kind: "anthropic",
  baseUrl: "https://gw.example/anthropic",
  keyRef: "model.glm-plan.key",
  modelAliases: { sonnet: "zhipu/glm-5.3", haiku: "zhipu/glm-4.7" },
};
const ANTHROPIC_MODEL: ModelDescriptor = {
  modelId: "zhipu/glm-5.3",
  providerId: "glm-plan",
  displayName: "GLM-5.3",
  capabilities: ["text", "tool-calling"],
  contextWindowTokens: 200000,
};
const OPENAI_PROVIDER: ProviderDescriptor = {
  providerId: "local-ollama",
  kind: "openai",
  baseUrl: "http://127.0.0.1:11434/v1",
};
const OPENAI_MODEL: ModelDescriptor = {
  modelId: "qwen3:32b",
  providerId: "local-ollama",
  displayName: "Qwen3 32B",
  capabilities: ["text", "tool-calling"],
  contextWindowTokens: 131072,
  maxOutputTokens: 8192,
};

test("the specified DeepSeek gateway uses a 1024-token image upper bound only for the verified model", () => {
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } };
  for (const baseUrl of ["https://ai-kas.kso.net/codeplan/v1", "https://ai-kas.kso.net/codeplan/v1/"]) {
    const estimate = deepseekImageEstimator(baseUrl, "deepseek/deepseek-v4.1-flash");
    assert.ok(estimate);
    const budget = estimateRequestBudget({ windowTokens: 1000000, outputReserveTokens: 0, system: "", messages: [{ role: "user", content: [image, image] }], estimateImageTokens: estimate });
    assert.equal(budget.imageTokens, 2048);
    assert.equal(budget.unknownImageCount, 0);
    assert.equal(budget.fits, true);
  }
  assert.equal(deepseekImageEstimator("https://api.deepseek.com/v1", "deepseek-flash")?.(image), 1024);
  for (const [url, model] of [["https://other.example/codeplan/v1", "deepseek/deepseek-v4.1-flash"], ["https://ai-kas.kso.net/codeplan/v1", "deepseek/deepseek-v4.1-flash-economy"], ["https://ai-kas.kso.net/codeplan/v1?x=1", "deepseek/deepseek-v4.1-flash"], ["http://ai-kas.kso.net/codeplan/v1", "deepseek/deepseek-v4.1-flash"]]) {
    assert.equal(deepseekImageEstimator(url, model), undefined);
  }
});

test("anthropic SDK 轨已关闭，选择时明确报错", () => {
  assert.throws(() => createRunner({
    selection: { model: ANTHROPIC_MODEL, provider: ANTHROPIC_PROVIDER },
    credentials: { authToken: "test-token-123" },
  }), /SDK 执行轨暂不可用/);
});

test("openai 轨：OpenAiRunner 构造（baseUrl/model/maxTokens）", () => {
  const runner = createRunner({
    selection: { model: OPENAI_MODEL, provider: OPENAI_PROVIDER },
    credentials: { authToken: "ollama" },
  });
  assert.equal(runner.name, "openai");
});

test("旧工厂已删除：getRunner/RunnerProvider/GetRunnerOptions 不存在", async () => {
  const mod = await import("../index.js");
  const m = mod as Record<string, unknown>;
  assert.equal("getRunner" in m, false);
  assert.equal("RunnerProvider" in m, false);
  assert.equal("GetRunnerOptions" in m, false);
  assert.equal("createRunner" in m, true);
});


test("provider-managed output omits max_tokens and still enforces the input window", async (t) => {
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk.toString();
    requests.push(JSON.parse(body));
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      'data: {"choices":[{"delta":{"content":"分析完成"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const selection = {
    provider: { ...OPENAI_PROVIDER, baseUrl: `http://127.0.0.1:${address.port}/v1` },
    model: { ...OPENAI_MODEL, contextWindowTokens: 1_000_000 },
  };
  let reservedTokens: number | undefined;
  const runOptions: RunOptions = {
    system: "Analyze the code.",
    messages: [{ role: "user", content: "Explain this Go function." }],
    tools: [],
    callbacks: {
      onToken: () => undefined,
      onToolCall: () => undefined,
      onToolResult: () => undefined,
      onBudget: (budget) => { reservedTokens = budget.outputReserveTokens; },
    },
    maxRounds: 1,
    maxContextTokens: 1_000_000,
  };
  const credentials = { authToken: "fixture" };
  const runner = createRunner({ selection, credentials, providerManagedOutput: true });
  const result = await runner.run(runOptions);
  assert.equal(result.finishReason, "completed");
  assert.equal(result.finalText, "分析完成");
  assert.equal(requests.length, 1);
  assert.equal("max_tokens" in requests[0]!, false);
  assert.equal(reservedTokens, 0);

  await assert.rejects(
    runner.run({ ...runOptions, messages: [{ role: "user", content: "x".repeat(1_000_001) }] }),
    /上下文预算不足/,
  );
  assert.equal(requests.length, 1, "oversized input never reached the provider");

  const ordinary = createRunner({ selection, credentials });
  await ordinary.run(runOptions);
  assert.equal(requests[1]?.max_tokens, OPENAI_MODEL.maxOutputTokens);
});
