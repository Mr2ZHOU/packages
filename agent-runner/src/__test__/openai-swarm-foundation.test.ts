/**
 * OpenAiRunner Swarm Phase 1 底座单元测试（tasks 1.1 / 1.2 / 1.3 / 1.7）：
 * - policy.evaluate() 安全上下文透传（roleName / workspaceScope / resolveToolDomain）与旧调用方缺省回退
 * - stream_options: { include_usage: true } 能力开关、真实 token/cached_tokens 汇总及 onRoundEnd 透传
 * - 不兼容代理返回 HTTP 400 自动移除 stream_options 立即重试、按 endpoint 缓存降级标记与估算兜底
 */

import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { OpenAiRunner } from "../openai-runner.js";
import { LlmProviderError } from "@zero/agent-types";
import type {
  RunOptions,
  RunnerRoundEndInfo,
  RunnerTool,
  RunnerUsage,
} from "@zero/agent-types";
import type { PolicyEngine, PolicyRequest, PolicyResult, WorkspaceScope } from "@zero/agent-security";

type MockCreateFn = (req: Record<string, unknown>, opts?: unknown) => Promise<unknown>;

function makeRunner(baseURL = "http://localhost:1", model = "test-model", providerId?: string): {
  runner: OpenAiRunner;
  setCreate: (fn: MockCreateFn) => void;
} {
  const runner = new OpenAiRunner(
    baseURL,
    model,
    undefined,
    undefined,
    undefined,
    providerId
      ? { providerId, supportsVision: false, contextWindowTokens: 32_000 }
      : undefined,
  );
  const runnerAny = runner as unknown as {
    client: { chat: { completions: { create: MockCreateFn } } };
  };
  return {
    runner,
    setCreate: (fn: MockCreateFn) => {
      runnerAny.client.chat.completions.create = fn;
    },
  };
}

function makeCallbacks() {
  return {
    onToken: () => {},
    onToolCall: () => {},
    onToolResult: () => {},
    onThinking: () => {},
  };
}

function makeTool(name: string, executed: string[]): RunnerTool {
  return {
    name,
    description: "test tool",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: [] },
    execute: async () => {
      executed.push(name);
      return { success: true, data: "ok" };
    },
  };
}

function makeMockPolicy(
  onEvaluate: (request: PolicyRequest, scope: WorkspaceScope) => Promise<PolicyResult>,
): PolicyEngine {
  return {
    evaluate: onEvaluate,
    register: async () => "test",
    recordResolution: () => true,
    audit: () => (async function* () {})(),
  };
}

function streamOf(chunks: unknown[]): AsyncIterable<unknown> {
  return (async function* () {
    for (const chunk of chunks) yield chunk;
  })();
}

beforeEach(() => {
  OpenAiRunner.clearStreamIncludeUsageCache();
});

test("policy.evaluate receives roleName, workspaceScope, and resolved tool domain from RunOptions", async () => {
  const { runner, setCreate } = makeRunner("http://localhost:1001", "gpt-4o");
  const executed: string[] = [];
  let callCount = 0;
  setCreate(async () => {
    callCount++;
    if (callCount === 1) {
      return streamOf([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_read_1",
                    type: "function",
                    function: { name: "read_file", arguments: JSON.stringify({ path: "/repo/src/a.ts" }) },
                  },
                ],
              },
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    return streamOf([{ choices: [{ delta: { content: "reviewed" }, finish_reason: "stop" }] }]);
  });

  const captured: Array<{ request: PolicyRequest; scope: WorkspaceScope }> = [];
  const mockPolicy = makeMockPolicy(async (request, scope): Promise<PolicyResult> => {
    captured.push({ request, scope });
    return {
      decision: "allow",
      reason: "ok",
      hardGate: false,
      assessedRisk: "low",
      policyVersion: "test",
    };
  });

  const scope: WorkspaceScope = {
    roots: ["/repo"],
    deniedPaths: ["/repo/.env"],
    allowedHosts: ["api.example.com"],
  };
  const resolverCalls: Array<{ toolName: string; input?: Record<string, unknown> }> = [];

  const opts: RunOptions = {
    system: "system prompt",
    messages: [{ role: "user", content: "review file" }],
    tools: [makeTool("read_file", executed)],
    callbacks: makeCallbacks(),
    maxRounds: 3,
    maxContextTokens: 100_000,
    policy: mockPolicy,
    roleName: "readonly-reviewer",
    workspaceScope: scope,
    resolveToolDomain: (toolName, input) => {
      resolverCalls.push({ toolName, input });
      return toolName === "read_file" ? "file" : "command";
    },
  };

  const result = await runner.run(opts);
  assert.equal(result.finalText, "reviewed");
  assert.deepEqual(executed, ["read_file"]);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.request.role, "readonly-reviewer");
  assert.equal(captured[0]!.request.domain, "file");
  assert.strictEqual(captured[0]!.scope, scope);
  assert.deepEqual(captured[0]!.scope, {
    roots: ["/repo"],
    deniedPaths: ["/repo/.env"],
    allowedHosts: ["api.example.com"],
  });
  assert.deepEqual(resolverCalls, [{ toolName: "read_file", input: { path: "/repo/src/a.ts" } }]);
});

test("policy.evaluate falls back to legacy defaults when optional security context fields are omitted", async () => {
  const { runner, setCreate } = makeRunner("http://localhost:1002", "gpt-4o");
  const executed: string[] = [];
  let callCount = 0;
  setCreate(async () => {
    callCount++;
    if (callCount === 1) {
      return streamOf([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_cmd_1",
                    type: "function",
                    function: { name: "shell_exec", arguments: JSON.stringify({ command: "git status" }) },
                  },
                ],
              },
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    return streamOf([{ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] }]);
  });

  const captured: Array<{ request: PolicyRequest; scope: WorkspaceScope }> = [];
  const mockPolicy = makeMockPolicy(async (request, scope): Promise<PolicyResult> => {
    captured.push({ request, scope });
    return {
      decision: "allow",
      reason: "ok",
      hardGate: false,
      assessedRisk: "none",
      policyVersion: "test",
    };
  });

  const result = await runner.run({
    system: "system prompt",
    messages: [{ role: "user", content: "status" }],
    tools: [makeTool("shell_exec", executed)],
    callbacks: makeCallbacks(),
    maxRounds: 3,
    maxContextTokens: 100_000,
    policy: mockPolicy,
  });

  assert.equal(result.finalText, "done");
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.request.role, "agent");
  assert.equal(captured[0]!.request.domain, "command");
  assert.deepEqual(captured[0]!.scope, { roots: [], deniedPaths: [], allowedHosts: [] });
});

test("sends stream_options.include_usage and reports real provider usage in RunnerResult and onRoundEnd", async () => {
  const { runner, setCreate } = makeRunner("http://localhost:1003", "gpt-4o", "openai-main");
  const executed: string[] = [];
  const requests: Record<string, unknown>[] = [];
  setCreate(async (req) => {
    requests.push(req);
    if (requests.length === 1) {
      return streamOf([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "lookup", arguments: "{}" },
                  },
                ],
              },
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        {
          choices: [],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 30,
            prompt_tokens_details: { cached_tokens: 80 },
          },
        },
      ]);
    }
    return streamOf([
      { choices: [{ delta: { content: "final answer" }, finish_reason: "stop" }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 200,
          completion_tokens: 50,
          prompt_tokens_details: { cached_tokens: 120 },
        },
      },
    ]);
  });

  const roundEnds: RunnerRoundEndInfo[] = [];
  const result = await runner.run({
    system: "sys",
    messages: [{ role: "user", content: "hi" }],
    tools: [makeTool("lookup", executed)],
    callbacks: makeCallbacks(),
    maxRounds: 3,
    maxContextTokens: 32_000,
    providerCapabilities: { supportsStreamIncludeUsage: true },
    onRoundEnd: async (info) => {
      roundEnds.push(info);
    },
  });

  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0]!.stream_options, { include_usage: true });
  assert.deepEqual(requests[1]!.stream_options, { include_usage: true });
  assert.equal(roundEnds.length, 1);
  assert.deepEqual(roundEnds[0]!.usage, {
    promptTokens: 120,
    completionTokens: 30,
    cachedTokens: 80,
    usageSource: "provider",
  } satisfies RunnerUsage);
  assert.deepEqual(result.usage, {
    promptTokens: 320,
    completionTokens: 80,
    cachedTokens: 200,
    usageSource: "provider",
  } satisfies RunnerUsage);
});

test("extracts prompt_cache_hit_tokens when provider uses DeepSeek-style usage field", async () => {
  const { runner, setCreate } = makeRunner("http://localhost:1004", "deepseek-chat", "deepseek");
  setCreate(async () =>
    streamOf([
      { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 500,
          completion_tokens: 40,
          prompt_cache_hit_tokens: 350,
        },
      },
    ]),
  );

  const result = await runner.run({
    system: "sys",
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    callbacks: makeCallbacks(),
    maxRounds: 2,
    maxContextTokens: 32_000,
  });

  assert.deepEqual(result.usage, {
    promptTokens: 500,
    completionTokens: 40,
    cachedTokens: 350,
    usageSource: "provider",
  });
});

test("falls back on HTTP 400 by removing stream_options, caches endpoint downgrade, and estimates usage", async () => {
  const endpointUrl = "http://legacy-proxy.local:8000/v1";
  const modelName = "llama-legacy";
  const { runner: runner1, setCreate: setCreate1 } = makeRunner(endpointUrl, modelName);
  const executed: string[] = [];
  const requests1: Record<string, unknown>[] = [];
  let round1Calls = 0;

  setCreate1(async (req) => {
    requests1.push(req);
    round1Calls++;
    if (round1Calls === 1) {
      // First attempt includes stream_options -> legacy proxy rejects with HTTP 400
      const err = new Error("400 Unknown field: stream_options") as Error & { status: number };
      err.status = 400;
      throw err;
    }
    if (round1Calls === 2) {
      // Immediate retry without stream_options -> returns tool call
      return streamOf([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_legacy_1",
                    type: "function",
                    function: { name: "ping", arguments: "{}" },
                  },
                ],
              },
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    // Round 2 -> should NOT include stream_options because endpoint is cached
    return streamOf([{ choices: [{ delta: { content: "legacy ok" }, finish_reason: "stop" }] }]);
  });

  const roundEnds: RunnerRoundEndInfo[] = [];
  const result1 = await runner1.run({
    system: "system instructions",
    messages: [{ role: "user", content: "please ping" }],
    tools: [makeTool("ping", executed)],
    callbacks: makeCallbacks(),
    maxRounds: 3,
    maxContextTokens: 32_000,
    providerCapabilities: { supportsStreamIncludeUsage: true },
    onRoundEnd: async (info) => {
      roundEnds.push(info);
    },
  });

  assert.equal(result1.finalText, "legacy ok");
  assert.equal(requests1.length, 3);
  assert.deepEqual(requests1[0]!.stream_options, { include_usage: true });
  assert.equal("stream_options" in requests1[1]!, false);
  assert.equal("stream_options" in requests1[2]!, false);

  assert.equal(roundEnds.length, 1);
  assert.equal(roundEnds[0]!.usage?.usageSource, "estimated");
  assert.ok((roundEnds[0]!.usage?.promptTokens ?? 0) > 0);
  assert.ok((roundEnds[0]!.usage?.completionTokens ?? 0) > 0);
  assert.equal(roundEnds[0]!.usage?.cachedTokens, 0);

  assert.equal(result1.usage?.usageSource, "estimated");
  assert.ok((result1.usage?.promptTokens ?? 0) > (roundEnds[0]!.usage?.promptTokens ?? 0));
  assert.ok((result1.usage?.completionTokens ?? 0) > 0);
  assert.equal(result1.usage?.cachedTokens, 0);

  // A second runner instance targeting the same endpoint must reuse the cached downgrade
  const { runner: runner2, setCreate: setCreate2 } = makeRunner(endpointUrl, modelName);
  const requests2: Record<string, unknown>[] = [];
  setCreate2(async (req) => {
    requests2.push(req);
    return streamOf([{ choices: [{ delta: { content: "second run" }, finish_reason: "stop" }] }]);
  });

  const result2 = await runner2.run({
    system: "sys",
    messages: [{ role: "user", content: "hi again" }],
    tools: [],
    callbacks: makeCallbacks(),
    maxRounds: 2,
    maxContextTokens: 32_000,
    providerCapabilities: { supportsStreamIncludeUsage: true },
  });

  assert.equal(result2.finalText, "second run");
  assert.equal(requests2.length, 1);
  assert.equal("stream_options" in requests2[0]!, false);
  assert.equal(result2.usage?.usageSource, "estimated");
});

test("omits stream_options when providerCapabilities.supportsStreamIncludeUsage is explicitly false", async () => {
  const { runner, setCreate } = makeRunner("http://localhost:1005", "custom-model");
  const requests: Record<string, unknown>[] = [];
  setCreate(async (req) => {
    requests.push(req);
    return streamOf([{ choices: [{ delta: { content: "disabled" }, finish_reason: "stop" }] }]);
  });

  const result = await runner.run({
    system: "sys",
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    callbacks: makeCallbacks(),
    maxRounds: 2,
    maxContextTokens: 32_000,
    providerCapabilities: { supportsStreamIncludeUsage: false },
  });

  assert.equal(result.finalText, "disabled");
  assert.equal(requests.length, 1);
  assert.equal("stream_options" in requests[0]!, false);
  assert.equal(result.usage?.usageSource, "estimated");
});

test("rethrows HTTP 400 when retry without stream_options also fails with 400", async () => {
  const { runner, setCreate } = makeRunner("http://localhost:1006", "bad-req-model");
  let attempts = 0;
  setCreate(async () => {
    attempts++;
    const err = new Error("400 invalid message format") as Error & { status: number };
    err.status = 400;
    throw err;
  });

  await assert.rejects(
    runner.run({
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      callbacks: makeCallbacks(),
      maxRounds: 2,
      maxContextTokens: 32_000,
    }),
    (err: unknown) => {
      assert.ok(err instanceof LlmProviderError);
      assert.equal(err.status, 400);
      return true;
    },
  );
  // Attempt 1 with stream_options -> 400 -> Attempt 2 without stream_options -> 400 -> throw
  assert.equal(attempts, 2);
});
