import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenAiRunner, buildToolErrorWirePayload } from "../openai-runner.js";
import type { RunnerTool } from "@zero/agent-types";

function makeCallbacks() {
  return {
    onToken: () => {},
    onToolCall: () => {},
    onToolResult: () => {},
    onThinking: () => {},
  };
}

function attachCaptureStub(
  runner: OpenAiRunner,
  toolName: string,
  args: string,
): Array<Array<{ role: string; content?: unknown }>> {
  let callCount = 0;
  const capturedRequests: Array<Array<{ role: string; content?: unknown }>> = [];
  const runnerAny = runner as unknown as {
    client: { chat: { completions: { create: (req: { messages: Array<{ role: string; content?: unknown }> }) => Promise<unknown> } } };
  };
  runnerAny.client.chat.completions.create = async req => {
    capturedRequests.push(structuredClone(req.messages));
    callCount++;
    const chunks = callCount === 1
      ? [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "call_err_1", type: "function", function: { name: toolName, arguments: args } },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        ]
      : [{ choices: [{ delta: { content: "recovered" }, finish_reason: "stop" }] }];
    return (async function* () {
      for (const c of chunks) yield c;
    })();
  };
  return capturedRequests;
}

test("buildToolErrorWirePayload preserves structured diagnostics while keeping top-level error string", () => {
  assert.deepEqual(buildToolErrorWirePayload({ error: "boom", data: null }), { error: "boom" });
  assert.deepEqual(
    buildToolErrorWirePayload({
      error: "Command failed",
      data: { exitCode: 1, stdout: "CONFLICT (content): a.ts", stderr: "could not apply", code: "GIT_CONFLICT" },
    }),
    {
      exitCode: 1,
      stdout: "CONFLICT (content): a.ts",
      stderr: "could not apply",
      code: "GIT_CONFLICT",
      error: "Command failed",
    },
  );
  assert.deepEqual(
    buildToolErrorWirePayload({ error: "bad list", data: ["a", "b"] }),
    { error: "bad list", details: ["a", "b"] },
  );
});

test("OpenAiRunner forwards structured failure data (stdout/stderr/code/hint) to the model when tool returns success:false", async () => {
  const runner = new OpenAiRunner("http://localhost:1", "test-model");
  const requests = attachCaptureStub(runner, "run_remote_bash", JSON.stringify({ command: "npm test" }));

  const failingTool: RunnerTool = {
    name: "run_remote_bash",
    description: "run bash",
    inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    execute: async () => ({
      success: false,
      data: {
        code: "REMOTE_BASH_TIMED_OUT",
        exitCode: null,
        stdout: "PASS a.test.ts\nFAIL b.test.ts: expected 1 to equal 2",
        stderr: "timeout after 30s",
        hint: "Inspect b.test.ts failure before retrying.",
      },
      error: "Bash 命令超时，已请求终止；请查看命令输出并核对其产生的影响",
    }),
  };

  const res = await runner.run({
    system: "sys",
    messages: [{ role: "user", content: "run tests" }],
    tools: [failingTool],
    callbacks: makeCallbacks(),
    maxRounds: 3,
    maxContextTokens: 100_000,
  });

  assert.equal(res.finalText, "recovered");
  const secondReq = requests[1]!;
  const toolMsg = secondReq.find(m => m.role === "tool");
  assert.ok(toolMsg && typeof toolMsg.content === "string");
  const parsed = JSON.parse(toolMsg.content) as Record<string, unknown>;
  assert.equal(parsed.error, "Bash 命令超时，已请求终止；请查看命令输出并核对其产生的影响");
  assert.equal(parsed.code, "REMOTE_BASH_TIMED_OUT");
  assert.match(String(parsed.stdout), /FAIL b\.test\.ts/);
  assert.equal(parsed.stderr, "timeout after 30s");
  assert.match(String(parsed.hint), /Inspect b\.test\.ts/);
});

test("OpenAiRunner reports malformed JSON tool arguments explicitly instead of silently coercing to empty object", async () => {
  const runner = new OpenAiRunner("http://localhost:1", "test-model");
  const requests = attachCaptureStub(runner, "git_integrate", "{\"action\":\"integrateStart\", bad json");
  let executed = false;

  const tool: RunnerTool = {
    name: "git_integrate",
    description: "git integrate",
    inputSchema: { type: "object", properties: { action: { type: "string" } }, required: ["action"] },
    execute: async () => {
      executed = true;
      return { success: true, data: {} };
    },
  };

  const res = await runner.run({
    system: "sys",
    messages: [{ role: "user", content: "pick commit" }],
    tools: [tool],
    callbacks: makeCallbacks(),
    maxRounds: 3,
    maxContextTokens: 100_000,
  });

  assert.equal(executed, false, "tool must not execute when model emitted broken JSON");
  assert.equal(res.finalText, "recovered");
  const toolMsg = requests[1]!.find(m => m.role === "tool");
  assert.ok(toolMsg && typeof toolMsg.content === "string");
  const parsed = JSON.parse(toolMsg.content) as Record<string, unknown>;
  assert.equal(parsed.code, "INVALID_JSON_ARGUMENTS");
  assert.equal(parsed.retryable, true);
  assert.match(String(parsed.error), /Invalid JSON arguments/);
});
