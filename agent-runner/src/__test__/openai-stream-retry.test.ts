import { test } from "node:test";
import assert from "node:assert/strict";
import { OpenAiRunner } from "../openai-runner.js";
import { LlmProviderError } from "@zero/agent-types";

function terminatedError(cause?: unknown): TypeError {
  const err = new TypeError("terminated");
  if (cause !== undefined) (err as unknown as { cause: unknown }).cause = cause;
  return err;
}

function fastRunner(): { runner: OpenAiRunner; client: { chat: { completions: { create: (req: unknown, opts?: unknown) => Promise<unknown> } } } } {
  const runner = new OpenAiRunner("http://localhost:1", "mock-reasoning");
  (runner as unknown as { streamRetryDelayMs: number }).streamRetryDelayMs = 1;
  const client = (runner as unknown as { client: { chat: { completions: { create: (req: unknown, opts?: unknown) => Promise<unknown> } } } }).client;
  return { runner, client };
}

test("retries mid-stream terminated disconnect during reasoning and succeeds", async () => {
  const { runner, client } = fastRunner();
  let attempts = 0;
  const thinking: string[] = [];
  const tokens: string[] = [];
  client.chat.completions.create = async () => {
    attempts++;
    return (async function* () {
      if (attempts === 1) {
        yield { choices: [{ delta: { reasoning_content: "先检查提交记录" } }] };
        throw terminatedError({ code: "UND_ERR_SOCKET", message: "other side closed" });
      }
      yield { choices: [{ delta: { reasoning_content: "重新推理完成" } }] };
      yield { choices: [{ delta: { content: "最终结论" }, finish_reason: "stop" }] };
    })();
  };
  const result = await runner.run({
    system: "sys",
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    callbacks: { onToken: t => tokens.push(t), onToolCall: () => {}, onToolResult: () => {}, onThinking: t => thinking.push(t) },
    maxRounds: 2,
    maxContextTokens: 10000,
  });
  assert.equal(attempts, 2);
  assert.equal(result.finalText, "最终结论");
  assert.deepEqual(tokens, ["最终结论"]);
  assert.ok(thinking.some(t => t.includes("流式连接中断，正在自动重试")));
});

test("retries mid-stream terminated during partial tool call without duplicating execution", async () => {
  const { runner, client } = fastRunner();
  let attempts = 0;
  let toolRuns = 0;
  client.chat.completions.create = async () => {
    attempts++;
    return (async function* () {
      if (attempts === 1) {
        yield { choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "read", arguments: '{"path":' } }] } }] };
        throw terminatedError({ code: "ECONNRESET", message: "read ECONNRESET" });
      }
      if (attempts === 2) {
        yield { choices: [{ delta: { tool_calls: [{ index: 0, id: "call-2", type: "function", function: { name: "read", arguments: '{"path":"a.go"}' } }] }, finish_reason: "tool_calls" }] };
        return;
      }
      yield { choices: [{ delta: { content: "读取完成" }, finish_reason: "stop" }] };
    })();
  };
  const result = await runner.run({
    system: "sys",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "read", description: "read", inputSchema: { type: "object", properties: {}, required: [] }, execute: async input => { toolRuns++; assert.equal(input.path, "a.go"); return { success: true, data: "ok" }; } }],
    callbacks: { onToken: () => {}, onToolCall: () => {}, onToolResult: () => {} },
    maxRounds: 3,
    maxContextTokens: 10000,
  });
  assert.equal(attempts, 3);
  assert.equal(toolRuns, 1);
  assert.equal(result.finalText, "读取完成");
});

test("retries silent stream closure during reasoning when finish_reason is missing", async () => {
  const { runner, client } = fastRunner();
  let attempts = 0;
  client.chat.completions.create = async () => {
    attempts++;
    return (async function* () {
      if (attempts === 1) {
        yield { choices: [{ delta: { reasoning_content: "思考到一半被代理静默关闭" } }] };
        return;
      }
      yield { choices: [{ delta: { content: "恢复成功" }, finish_reason: "stop" }] };
    })();
  };
  const result = await runner.run({
    system: "sys",
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    callbacks: { onToken: () => {}, onToolCall: () => {}, onToolResult: () => {} },
    maxRounds: 2,
    maxContextTokens: 10000,
  });
  assert.equal(attempts, 2);
  assert.equal(result.finalText, "恢复成功");
});

test("exhausted stream retries throw LlmProviderError with cause details and retry count", async () => {
  const { runner, client } = fastRunner();
  let attempts = 0;
  client.chat.completions.create = async () => {
    attempts++;
    return (async function* () {
      yield { choices: [{ delta: { reasoning_content: "思考中" } }] };
      throw terminatedError({ code: "UND_ERR_SOCKET", message: "other side closed" });
    })();
  };
  await assert.rejects(
    runner.run({
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      callbacks: { onToken: () => {}, onToolCall: () => {}, onToolResult: () => {} },
      maxRounds: 2,
      maxContextTokens: 10000,
    }),
    (err: unknown) => {
      assert.ok(err instanceof LlmProviderError);
      assert.match(err.message, /模型流式连接中断/);
      assert.match(err.message, /已自动重试 2 次仍失败/);
      assert.match(err.message, /UND_ERR_SOCKET: other side closed/);
      assert.match(err.rawMessage ?? "", /terminated.*UND_ERR_SOCKET/);
      return true;
    },
  );
  assert.equal(attempts, 3);
});

test("does not retry mid-output disconnect after visible tokens were emitted", async () => {
  const { runner, client } = fastRunner();
  let attempts = 0;
  client.chat.completions.create = async () => {
    attempts++;
    return (async function* () {
      yield { choices: [{ delta: { content: "部分回答" } }] };
      throw terminatedError({ code: "UND_ERR_SOCKET", message: "other side closed" });
    })();
  };
  await assert.rejects(
    runner.run({
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      callbacks: { onToken: () => {}, onToolCall: () => {}, onToolResult: () => {} },
      maxRounds: 2,
      maxContextTokens: 10000,
    }),
    (err: unknown) => {
      assert.ok(err instanceof LlmProviderError);
      assert.match(err.message, /回答未完整生成/);
      assert.match(err.message, /terminated/);
      return true;
    },
  );
  assert.equal(attempts, 1);
});
