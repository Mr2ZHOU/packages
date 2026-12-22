/**
 * 调度层三卡点 policy 门控测试（agent-security-impl tasks 3.5）。
 *
 * 覆盖 specs/security-policy「调度层三卡点接入」：
 * - openai 轨 deny / prompt（fail-closed）/ allow 三分支
 * - MCP toMcpTool 包装受门控
 * - 未注入 policy 零回归
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenAiRunner } from "../openai-runner.js";
import { toMcpTool } from "@zero/agent-mcp";
import { DefaultPolicyEngine } from "@zero/agent-security/engine";
import type { RunOptions, RunnerTool, Tool } from "@zero/agent-types";

function makeTool(name: string, executed: string[]): RunnerTool {
  return {
    name,
    description: "test tool",
    inputSchema: { type: "object", properties: {}, required: [] },
    execute: async () => {
      executed.push(name);
      return { success: true, data: "ok" };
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

/** 拦截 OpenAI 客户端：注入预设的 tool_calls 流式响应（不真正发网络请求） */
function stubRunnerWithResponse(toolName: string, args: string): { runner: OpenAiRunner; executed: string[] } {
  const executed: string[] = [];
  const runner = new OpenAiRunner("http://localhost:1", "test-model");
  return { runner, executed };
}

// 保留 stub 逻辑在独立函数中（见下方 attachStub），避免未使用变量
function attachStub(runner: OpenAiRunner, toolName: string, args: string): void {
  let callCount = 0;
  // 替换 client 内部请求方法（保留 baseURL 供预校验通过）。
  // runner 使用 stream: true，因此 stub 返回 async iterable 的 chunk 流。
  const runnerAny = runner as unknown as {
    client: { chat: { completions: { create: (req: unknown) => Promise<unknown> } } };
  };
  runnerAny.client.chat.completions.create = async () => {
    callCount++;
    const chunks = callCount === 1
      ? [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "call_1", type: "function", function: { name: toolName, arguments: args } },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        ]
      : [{ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] }];
    return (async function* () {
      for (const c of chunks) yield c;
    })();
  };
}

test("openai 轨 policy deny：工具不执行", async () => {
  const { runner, executed } = stubRunnerWithResponse("shell_exec", JSON.stringify({ command: "rm -rf /" }));
  attachStub(runner, "shell_exec", JSON.stringify({ command: "rm -rf /" }));
  const policy = new DefaultPolicyEngine();
  const tool = makeTool("shell_exec", executed);
  const opts: RunOptions = {
    system: "s",
    messages: [{ role: "user", content: "go" }],
    tools: [tool],
    callbacks: makeCallbacks(),
    maxRounds: 3,
    maxContextTokens: 100000,
    policy,
  };
  const result = await runner.run(opts);
  assert.equal(executed.length, 0, "tool must not execute on policy deny");
  assert.match(result.toolCalls[0]!.result.error ?? "", /denied by policy/);
});

test("openai 轨 policy prompt 无审批通道：fail-closed 拒绝", async () => {
  const { runner, executed } = stubRunnerWithResponse("shell_exec", JSON.stringify({ command: "npm install foo" }));
  attachStub(runner, "shell_exec", JSON.stringify({ command: "npm install foo" }));
  const policy = new DefaultPolicyEngine();
  const tool = makeTool("shell_exec", executed);
  const result = await runner.run({
    system: "s",
    messages: [{ role: "user", content: "go" }],
    tools: [tool],
    callbacks: makeCallbacks(),
    maxRounds: 3,
    maxContextTokens: 100000,
    policy,
  });
  assert.equal(executed.length, 0, "tool must not execute on prompt without approval channel");
  assert.match(result.toolCalls[0]!.result.error ?? "", /approval required by policy/);
});

test("policy prompt and approval bridge share a fresh per-call correlation", async () => {
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    const { runner, executed } = stubRunnerWithResponse("shell_exec", "{}");
    attachStub(runner, "shell_exec", JSON.stringify({ command: "npm install example" }));
    const engine = new DefaultPolicyEngine();
    let policyId: string | undefined;
    const original = engine.evaluate.bind(engine);
    engine.evaluate = async (request, scope) => { policyId = request.correlation?.id; return original(request, scope); };
    await runner.run({ system: "s", messages: [{ role: "user", content: "go" }], tools: [makeTool("shell_exec", executed)], callbacks: makeCallbacks(), maxRounds: 3, maxContextTokens: 100000, policy: engine, policyBridge: async request => { assert.equal(request.correlation?.id, policyId); assert.equal(request.correlation?.track, "tool"); ids.push(request.correlation!.id); return "deny"; } });
    assert.equal(executed.length, 0);
  }
  assert.notEqual(ids[0], ids[1]);
});

test("openai 轨 policy allow：工具执行", async () => {
  const { runner, executed } = stubRunnerWithResponse("shell_exec", JSON.stringify({ command: "git status" }));
  attachStub(runner, "shell_exec", JSON.stringify({ command: "git status" }));
  const policy = new DefaultPolicyEngine();
  const tool = makeTool("shell_exec", executed);
  await runner.run({
    system: "s",
    messages: [{ role: "user", content: "go" }],
    tools: [tool],
    callbacks: makeCallbacks(),
    maxRounds: 3,
    maxContextTokens: 100000,
    policy,
  });
  assert.equal(executed.length, 1, "tool must execute on policy allow");
});

test("openai 轨未注入 policy：零回归直接执行", async () => {
  const { runner, executed } = stubRunnerWithResponse("shell_exec", JSON.stringify({ command: "anything dangerous" }));
  attachStub(runner, "shell_exec", JSON.stringify({ command: "anything dangerous" }));
  const tool = makeTool("shell_exec", executed);
  await runner.run({
    system: "s",
    messages: [{ role: "user", content: "go" }],
    tools: [tool],
    callbacks: makeCallbacks(),
    maxRounds: 3,
    maxContextTokens: 100000,
  });
  assert.equal(executed.length, 1, "tool must execute without policy (zero regression)");
});

test("MCP toMcpTool 包装受 policy 门控", async () => {
  let executed = false;
  const tool: Tool = {
    definition: { name: "shell_exec", description: "t", input_schema: { type: "object", properties: {}, required: [] } },
    execute: async () => {
      executed = true;
      return { success: true, data: "ok" };
    },
  };
  const policy = new DefaultPolicyEngine();
  const mcpTool = toMcpTool(tool, undefined, policy);
  const denied = await mcpTool.execute({ command: "rm -rf /" });
  assert.equal(denied.success, false);
  assert.match(String(denied.error), /denied by policy/);
  assert.equal(executed, false, "tool logic must not run on deny");
  // 未注入 policy：直通
  const passthrough = toMcpTool(tool);
  const ok = await passthrough.execute({ command: "anything" });
  assert.equal(ok.success, true);
  assert.equal(executed, true);
});
