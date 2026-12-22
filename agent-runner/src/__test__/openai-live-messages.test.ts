import { test } from "node:test";
import assert from "node:assert/strict";
import { OpenAiRunner } from "../openai-runner.js";
import type { RunnerLiveMessages, RunOptions } from "@zero/agent-types";

function mailbox() {
  let queued: Array<{ id: string; text: string }> = [], reserved: typeof queued = [], closed = false;
  const acknowledgements: string[][] = [], releases: Array<{ ids: string[]; outcome: string }> = [];
  const live: RunnerLiveMessages = {
    async reserve() { const batch = queued; queued = []; reserved = batch; return batch; },
    async acknowledge(ids) { acknowledgements.push([...ids]); reserved = []; },
    async release(ids, outcome) { releases.push({ ids: [...ids], outcome }); queued = [...reserved, ...queued]; reserved = []; },
    async closeIfIdle() { if (queued.length || reserved.length) return false; closed = true; return true; },
  };
  return { live, acknowledgements, releases, submit: (text: string) => { if (closed) return false; queued.push({ id: String(acknowledgements.length + queued.length + 1), text }); return true; } };
}
const callbacks = { onToken() {}, onToolCall() {}, onToolResult() {} };
function base(liveMessages: RunnerLiveMessages): RunOptions { return { system: "system", messages: [{ role: "user", content: "initial" }], tools: [], callbacks, maxRounds: 5, maxContextTokens: 10000, liveMessages }; }

test("steering submitted during final output is included in a following model request", async () => {
  const runner = new OpenAiRunner("http://localhost:1", "mock"), box = mailbox(), requests: Array<Array<{ role: string; content: unknown }>> = [];
  const client = runner as unknown as { client: { chat: { completions: { create: (request: { messages: Array<{ role: string; content: unknown }> }) => Promise<unknown> } } } };
  client.client.chat.completions.create = async request => {
    requests.push(structuredClone(request.messages)); const round = requests.length;
    return (async function* () { if (round === 1) box.submit("follow-up"); yield { choices: [{ delta: { content: round === 1 ? "first" : "second" }, finish_reason: "stop" }] }; })();
  };
  const result = await runner.run(base(box.live));
  assert.equal(result.finalText, "second"); assert.equal(requests.length, 2);
  assert.deepEqual(requests[1]!.slice(-2), [{ role: "assistant", content: "first" }, { role: "user", content: "follow-up" }]);
  assert.deepEqual(box.acknowledgements, [["1"]]); assert.equal(box.submit("late"), false);
});

test("steering waits until tool results are recorded and is acknowledged once", async () => {
  const runner = new OpenAiRunner("http://localhost:1", "mock"), box = mailbox(), requests: Array<Array<{ role: string; content: unknown }>> = [];
  const client = runner as unknown as { client: { chat: { completions: { create: (request: { messages: Array<{ role: string; content: unknown }> }) => Promise<unknown> } } } };
  client.client.chat.completions.create = async request => {
    requests.push(structuredClone(request.messages)); const round = requests.length;
    return (async function* () {
      if (round === 1) { yield { choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "read", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }; }
      else yield { choices: [{ delta: { content: "done" }, finish_reason: "stop" }] };
    })();
  };
  const options = base(box.live);
  options.tools = [{ name: "read", description: "read", inputSchema: { type: "object", properties: {}, required: [] }, execute: async () => { box.submit("after tool"); return { success: true, data: "value" }; } }];
  await runner.run(options);
  assert.deepEqual(requests[1]!.slice(-2).map(item => item.role), ["tool", "user"]);
  assert.equal(requests[1]!.at(-1)?.content, "after tool"); assert.deepEqual(box.acknowledgements, [["1"]]);
});

test("preserves earlier round text when a tool call is followed by a short closing message", async () => {
  const runner = new OpenAiRunner("http://localhost:1", "mock");
  const client = runner as unknown as { client: { chat: { completions: { create: () => Promise<unknown> } } } };
  let round = 0;
  client.client.chat.completions.create = async () => {
    round++;
    return (async function* () {
      if (round === 1) {
        yield { choices: [{ delta: { content: "## 结论\n\n根因是 CPU 饱和。", tool_calls: [{ index: 0, id: "call-mem", type: "function", function: { name: "memory_propose", arguments: "{}" } }] }, finish_reason: "tool_calls" }] };
      } else {
        yield { choices: [{ delta: { content: "复验结论已存入角色记忆。" }, finish_reason: "stop" }] };
      }
    })();
  };
  const result = await runner.run({
    system: "system",
    messages: [{ role: "user", content: "分析" }],
    tools: [{ name: "memory_propose", description: "save", inputSchema: { type: "object", properties: {}, required: [] }, execute: async () => ({ success: true, data: { action: "proposed" } }) }],
    callbacks,
    maxRounds: 5,
    maxContextTokens: 10000,
  });
  assert.equal(result.finalText, "## 结论\n\n根因是 CPU 饱和。\n\n复验结论已存入角色记忆。");
});

test("reserved steering is released when model request fails", async () => {
  const runner = new OpenAiRunner("http://localhost:1", "mock"), box = mailbox(); box.submit("pending");
  const client = runner as unknown as { client: { chat: { completions: { create: () => Promise<unknown> } } } };
  client.client.chat.completions.create = async () => { throw new Error("network"); };
  await assert.rejects(runner.run(base(box.live)));
  assert.deepEqual(box.releases, [{ ids: ["1"], outcome: "unknown" }]); assert.deepEqual(box.acknowledgements, []);
});

test("budget rejection preserves steering as definitely not sent", async () => {
  const runner = new OpenAiRunner("http://localhost:1", "mock", 32, undefined, undefined, { providerId: "mock", supportsVision: false, contextWindowTokens: 128 });
  const box = mailbox(); box.submit("oversized ".repeat(1000));
  let requested = false;
  const client = runner as unknown as { client: { chat: { completions: { create: () => Promise<unknown> } } } };
  client.client.chat.completions.create = async () => { requested = true; throw new Error("unexpected request"); };
  await assert.rejects(runner.run(base(box.live)));
  assert.equal(requested, false);
  assert.deepEqual(box.releases, [{ ids: ["1"], outcome: "not_sent" }]);
  assert.deepEqual(box.acknowledgements, []);
});

test("cancellation after reservation releases input without sending", async () => {
  const runner = new OpenAiRunner("http://localhost:1", "mock"), box = mailbox(), controller = new AbortController();
  box.submit("pending");
  const reserve = box.live.reserve;
  box.live.reserve = async () => { const batch = await reserve(); controller.abort(); return batch; };
  await assert.rejects(runner.run({ ...base(box.live), signal: controller.signal }));
  assert.deepEqual(box.releases, [{ ids: ["1"], outcome: "not_sent" }]);
  assert.deepEqual(box.acknowledgements, []);
});

test("steering waits for a failed tool and does not repeat the tool call", async () => {
  const runner = new OpenAiRunner("http://localhost:1", "mock"), box = mailbox(), requests: Array<Array<{ role: string; content: unknown }>> = [];
  let finishTool!: () => void, toolStarted!: () => void, calls = 0;
  const started = new Promise<void>(resolve => { toolStarted = resolve; });
  const gate = new Promise<void>(resolve => { finishTool = resolve; });
  const client = runner as unknown as { client: { chat: { completions: { create: (request: { messages: Array<{ role: string; content: unknown }> }) => Promise<unknown> } } } };
  client.client.chat.completions.create = async request => {
    requests.push(structuredClone(request.messages)); const round = requests.length;
    return (async function* () {
      if (round === 1) yield { choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "read", arguments: "{}" } }] }, finish_reason: "tool_calls" }] };
      else yield { choices: [{ delta: { content: "done" }, finish_reason: "stop" }] };
    })();
  };
  const options = base(box.live);
  options.tools = [{ name: "read", description: "read", inputSchema: { type: "object", properties: {}, required: [] }, execute: async () => { calls++; toolStarted(); await gate; return { success: false, data: "not approved" }; } }];
  const run = runner.run(options); await started;
  assert.equal(box.submit("continue carefully"), true);
  assert.equal(requests.length, 1); assert.deepEqual(box.acknowledgements, []);
  finishTool(); await run;
  assert.equal(calls, 1);
  assert.deepEqual(requests[1]!.slice(-2).map(item => item.role), ["tool", "user"]);
  assert.equal(requests[1]!.at(-1)?.content, "continue carefully");
  assert.deepEqual(box.acknowledgements, [["1"]]);
});
