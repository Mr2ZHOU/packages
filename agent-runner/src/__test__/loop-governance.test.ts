import test from "node:test";
import assert from "node:assert/strict";
import {
  OpenAiRunner,
  READ_ONLY_INSPECTION_TOOLS,
  NON_MUTATING_META_TOOLS,
  createForceSynthesisController,
  formatShellToolResultForWire,
  isBuiltInReadOnlySkillScript,
  type BudgetExtensionEvent,
  type CompactionRecord,
} from "../openai-runner.js";
import type { LoopBreakerEvent } from "../loop-breaker.js";
import type { RunnerLiveMessages, RunnerTool } from "@zero/agent-types";

const noopCallbacks = {
  onToken() {},
  onToolCall() {},
  onToolResult() {},
};

function makeStream(
  chunks: Array<{ delta?: Record<string, unknown>; finish_reason?: string | null; usage?: Record<string, unknown> }>,
) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) {
        yield {
          choices: [{ delta: c.delta ?? {}, finish_reason: c.finish_reason ?? null }],
          ...(c.usage ? { usage: c.usage } : {}),
        };
      }
    },
  };
}

function makeConfirmBridge() {
  return {
    async ask() {
      return { status: "answered" as const, answers: [["继续压缩"]] };
    },
  };
}

function makeMailbox() {
  let queued: Array<{ id: string; text: string }> = [];
  let reserved: typeof queued = [];
  let closed = false;
  let seq = 0;
  const live: RunnerLiveMessages = {
    async reserve() {
      const batch = queued;
      queued = [];
      reserved = batch;
      return batch;
    },
    async acknowledge() {
      reserved = [];
    },
    async release() {
      queued = [...reserved, ...queued];
      reserved = [];
    },
    async closeIfIdle() {
      if (queued.length || reserved.length) return false;
      closed = true;
      return true;
    },
  };
  return {
    live,
    submit(text: string) {
      if (closed) return false;
      queued.push({ id: String(++seq), text });
      return true;
    },
  };
}

test("READ_ONLY_INSPECTION_TOOLS includes all readonly LSP/code-index/skill/workspace tools and excludes mutating tools", () => {
  const expectedReadOnly = [
    "lsp_diagnostics",
    "lsp_definition",
    "lsp_references",
    "lsp_hover",
    "lsp_document_symbols",
    "lsp_workspace_symbols",
    "lsp_completion",
    "lsp_signature_help",
    "lsp_call_hierarchy",
    "lsp_implementation",
    "read_external_definition",
    "code_index_status",
    "code_index_search_symbols",
    "code_index_search_semantic",
    "code_graph_index_status",
    "load_workspace_skill",
    "list_workspace_files",
    "get_workspace_state",
    "terminal_read",
    "terminal_list",
    "list_workspace_sessions",
    "memory_search",
    "memory_read",
  ];
  for (const name of expectedReadOnly) {
    assert.equal(READ_ONLY_INSPECTION_TOOLS.has(name), true, `missing readonly tool: ${name}`);
  }

  const mustExclude = [
    "lsp_rename",
    "lsp_code_action",
    "lsp_formatting",
    "code_index_build",
    "edit_workspace_file",
    "create_workspace_file",
    "delete_workspace_entry",
    "git_commit",
    "run_remote_bash",
    "run_shell",
    "run_workspace_skill_script",
  ];
  for (const name of mustExclude) {
    assert.equal(READ_ONLY_INSPECTION_TOOLS.has(name), false, `mutating/classified tool must not be static readonly: ${name}`);
  }

  assert.equal(isBuiltInReadOnlySkillScript({ id: "krepo-review", path: "scripts/review_range.py", args: ["756606"] }), true);
  assert.equal(isBuiltInReadOnlySkillScript({ id: "other-skill", path: "scripts/deploy.sh", args: [] }), false);
});

test("readonly shell, LSP, and krepo-review skill script calls preserve readLedger and deduplicate canonical /dev/null-prefixed repeats", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 32_000,
    providerManagedOutput: true,
  });
  let bashExecs = 0;
  let lspExecs = 0;
  let skillExecs = 0;
  const loopEvents: LoopBreakerEvent[] = [];
  const compactions: CompactionRecord[] = [];
  const requests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  let mainCalls = 0;

  const bareCmd = "git show 35d7ce3140:server/src/util/redis/redis_local/crosscloud_hook.go | sed -n '48,68p'";
  const deadPrefixedCmd =
    "git show 35d7ce3140:server/src/util/redis/redis_local/crosscloud_hook.go | sed -n '220,235p' > /dev/null && " +
    bareCmd;
  const poisonedTailCmd =
    "git show 35d7ce3140:server/src/util/redis/redis_local/crosscloud_hook.go | sed -n '220,235p' > /dev/null && " +
    "git show 35d7ce3140:server/src/weboffice/metrics/crosscloud/topology.go | sed -n '215,245p'";

  const tools: RunnerTool[] = [
    {
      name: "run_remote_bash",
      description: "bash",
      inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      execute: async (input) => {
        bashExecs++;
        const cmd = String(input.command ?? "");
        const body = cmd.includes("topology.go") ? "T".repeat(13_000) : "B".repeat(6_000);
        return { success: true, data: { exitCode: 0, stdout: body, stderr: "", truncated: false } };
      },
    },
    {
      name: "lsp_definition",
      description: "lsp",
      inputSchema: { type: "object", properties: { path: { type: "string" }, line: { type: "number" } }, required: ["path"] },
      execute: async () => {
        lspExecs++;
        return { success: true, data: { locations: [{ path: "server/hook.go", line: 48 }], filler: "L".repeat(6_000) } };
      },
    },
    {
      name: "run_workspace_skill_script",
      description: "skill",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" }, path: { type: "string" }, args: { type: "array" } },
        required: ["id", "path", "args"],
      },
      execute: async () => {
        skillExecs++;
        return { success: true, data: { exitCode: 0, stdout: "{\"base\":\"a45d\",\"revision\":\"35d7\"}", stderr: "", truncated: false } };
      },
    },
  ];

  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: { messages: Array<{ role: string; content: unknown }> }) {
          requests.push(structuredClone(req));
          const isSummary = typeof req.messages[0]?.content === "string" && req.messages[0].content.includes("请将提供的历史对话压缩");
          if (isSummary) {
            return makeStream([{ delta: { content: "摘要：已核验 crosscloud_hook.go:48-68、topology.go:215-245 及 LSP 定义。" }, finish_reason: "stop" }]);
          }
          mainCalls++;
          if (mainCalls === 1) {
            return makeStream([{ delta: { tool_calls: [{ index: 0, id: "b1", function: { name: "run_remote_bash", arguments: JSON.stringify({ command: bareCmd }) } }] }, finish_reason: "tool_calls" }]);
          }
          if (mainCalls === 2) {
            // Interleave LSP + readonly skill script -> MUST NOT wipe activeWindowReadKeys or readLedger!
            return makeStream([{
              delta: {
                tool_calls: [
                  { index: 0, id: "lsp1", function: { name: "lsp_definition", arguments: JSON.stringify({ path: "server/hook.go", line: 48 }) } },
                  { index: 1, id: "sk1", function: { name: "run_workspace_skill_script", arguments: JSON.stringify({ id: "krepo-review", path: "scripts/review_range.py", args: ["756606", "--stat"] }) } },
                ],
              },
              finish_reason: "tool_calls",
            }]);
          }
          if (mainCalls === 3) {
            // Same canonical command wrapped in `> /dev/null &&` dead prefix -> MUST deduplicate in active window!
            return makeStream([{ delta: { tool_calls: [{ index: 0, id: "b2-dup", function: { name: "run_remote_bash", arguments: JSON.stringify({ command: deadPrefixedCmd }) } }] }, finish_reason: "tool_calls" }]);
          }
          if (mainCalls === 4) {
            // Large read with a dead `/dev/null &&` prefix pushes context over 80% threshold so compaction fires before round 5,
            // AND tests that the poisoned tail batch is rolled into summary instead of kept verbatim in effectiveTail!
            return makeStream([{ delta: { tool_calls: [{ index: 0, id: "b3-poisoned", function: { name: "run_remote_bash", arguments: JSON.stringify({ command: poisonedTailCmd }) } }] }, finish_reason: "tool_calls" }]);
          }
          return makeStream([{ delta: { content: "审查完成。" }, finish_reason: "stop" }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "Review code.",
    messages: [{ role: "user", content: "审查 756606" }],
    tools,
    callbacks: {
      ...noopCallbacks,
      onLoopBreaker: (ev: LoopBreakerEvent) => loopEvents.push(ev),
      onCompactionRecord: (rec: CompactionRecord) => compactions.push(rec),
    },
    maxRounds: 10,
    maxContextTokens: 32_000,
    askUser: makeConfirmBridge(),
    contextControl: { threshold: 0.8, maxCompactions: 3, commit: async () => {} },
  });

  assert.equal(res.finishReason, "completed");
  assert.equal(bashExecs, 2, "only b1 and b3-poisoned should execute; b2-dup must be deduplicated");
  assert.equal(lspExecs, 1);
  assert.equal(skillExecs, 1);
  assert.ok(loopEvents.some(e => e.kind === "canonical_duplicate" && e.action === "dedup_stub"));
  assert.equal(compactions.length, 1);
  assert.equal(res.compactions?.length, 1);
  // Post-compaction request MUST include the non-empty readLedger with bash, lsp_definition, and skill script,
  // AND MUST NOT carry the poisoned dead-prefix tail batch verbatim!
  const finalReq = requests.at(-1)!;
  const summaryMsg = String(finalReq.messages[1]?.content ?? "");
  assert.match(summaryMsg, /\[本轮已执行只读检查与已读取文件账本/);
  assert.match(summaryMsg, /run_remote_bash/);
  assert.match(summaryMsg, /lsp_definition/);
  assert.match(summaryMsg, /run_workspace_skill_script/);
  assert.equal(
    finalReq.messages.some(m => m.role === "tool"),
    false,
    "poisoned dead-prefix tail batch (b3-poisoned) must be dropped from effectiveTail across compaction",
  );
});

test("shared >=40-char shell prefix thrashing (session 756606 > /dev/null && pattern) warns then forces final synthesis on depth=0", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 128_000,
    providerManagedOutput: true,
  });
  const requests: Array<{ messages: Array<{ role: string; content: unknown }>; tools?: unknown[] }> = [];
  const loopEvents: LoopBreakerEvent[] = [];
  let mainCalls = 0;
  const deadPrefix = "git show 35d7ce3140:server/src/util/redis/redis_local/crosscloud_hook.go | sed -n '220,235p' > /dev/null && ";

  const tools: RunnerTool[] = [
    {
      name: "run_remote_bash",
      description: "bash",
      inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      execute: async (input) => ({ success: true, data: { exitCode: 0, stdout: `ok:${String(input.command).slice(-20)}`, stderr: "", truncated: false } }),
    },
  ];

  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: { messages: Array<{ role: string; content: unknown }>; tools?: unknown[] }) {
          requests.push(structuredClone(req));
          mainCalls++;
          if (!req.tools || req.tools.length === 0) {
            return makeStream([{ delta: { content: "共享前缀断路后强制综合输出最终审查报告。" }, finish_reason: "stop" }]);
          }
          // Every round reads a different file but prepends the identical >40-char dead prefix!
          const cmd = `${deadPrefix}git show 35d7ce3140:server/src/file_${mainCalls}.go | sed -n '1,25p'`;
          return makeStream([{
            delta: { tool_calls: [{ index: 0, id: `sh-${mainCalls}`, function: { name: "run_remote_bash", arguments: JSON.stringify({ command: cmd }) } }] },
            finish_reason: "tool_calls",
          }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "Review code.",
    messages: [{ role: "user", content: "审查 756606" }],
    tools,
    callbacks: {
      ...noopCallbacks,
      onLoopBreaker: (ev: LoopBreakerEvent) => loopEvents.push(ev),
    },
    maxRounds: 30,
    maxContextTokens: 128_000,
  });

  assert.equal(res.finishReason, "completed");
  assert.match(res.finalText, /强制综合输出最终审查报告/);
  assert.ok(mainCalls <= 10, `expected breaker to halt within <=10 calls, got ${mainCalls}`);
  assert.equal(requests.at(-1)!.tools, undefined, "tools must be stripped on forced synthesis round");
  assert.ok(loopEvents.some(e => e.kind === "shared_prefix_thrashing" && e.action === "steer_warning"));
  assert.ok(loopEvents.some(e => e.kind === "shared_prefix_thrashing" && e.action === "force_final_synthesis"));
  assert.equal(res.loopBreakerEvents?.length, loopEvents.length);
});

test("low unique-target ratio across slightly varying sed line ranges breaks file-thrashing loop", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 128_000,
    providerManagedOutput: true,
  });
  const requests: Array<{ tools?: unknown[] }> = [];
  const loopEvents: LoopBreakerEvent[] = [];
  let step = 0;
  const targetFiles = ["a.go", "b.go", "c.go"];

  const tools: RunnerTool[] = [
    {
      name: "run_remote_bash",
      description: "bash",
      inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      execute: async () => ({ success: true, data: { exitCode: 0, stdout: "line slice", stderr: "", truncated: false } }),
    },
  ];

  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: { tools?: unknown[] }) {
          requests.push({ tools: req.tools });
          step++;
          if (!req.tools || req.tools.length === 0) {
            return makeStream([{ delta: { content: "低唯一目标比断路后的最终结论。" }, finish_reason: "stop" }]);
          }
          const file = targetFiles[(step - 1) % targetFiles.length]!;
          const start = step * 5;
          // Distinct short commands (<40-char shared prefix) cycling over only 3 files (3/12 = 0.25 < 0.30)
          const cmd = `sed -n '${start},${start + 10}p' ${file}`;
          return makeStream([{
            delta: { tool_calls: [{ index: 0, id: `t-${step}`, function: { name: "run_remote_bash", arguments: JSON.stringify({ command: cmd }) } }] },
            finish_reason: "tool_calls",
          }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "Review code.",
    messages: [{ role: "user", content: "检查 a/b/c" }],
    tools,
    callbacks: {
      ...noopCallbacks,
      onLoopBreaker: (ev: LoopBreakerEvent) => loopEvents.push(ev),
    },
    maxRounds: 25,
    maxContextTokens: 128_000,
  });

  assert.equal(res.finishReason, "completed");
  assert.equal(step, 13, "12 calls over 3 unique files (ratio 0.25 < 0.30) must force synthesis on round 13");
  assert.equal(requests.at(-1)!.tools, undefined);
  assert.ok(loopEvents.some(e => e.kind === "low_unique_target_ratio" && e.action === "force_final_synthesis"));
});

test("mutating tool clears read cache without clearing universal loop breaker sliding window", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 128_000,
    providerManagedOutput: true,
  });
  const loopEvents: LoopBreakerEvent[] = [];
  let step = 0;

  const tools: RunnerTool[] = [
    {
      name: "edit_workspace_file",
      description: "edit",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      execute: async () => ({ success: true, data: { saved: true } }),
    },
  ];

  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: { tools?: unknown[] }) {
          step++;
          if (!req.tools || req.tools.length === 0) {
            return makeStream([{ delta: { content: "重复变更被断路器阻止并收敛。" }, finish_reason: "stop" }]);
          }
          return makeStream([{
            delta: { tool_calls: [{ index: 0, id: `ed-${step}`, function: { name: "edit_workspace_file", arguments: JSON.stringify({ path: "same.go" }) } }] },
            finish_reason: "tool_calls",
          }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "Edit code.",
    messages: [{ role: "user", content: "修改 same.go" }],
    tools,
    callbacks: {
      ...noopCallbacks,
      onLoopBreaker: (ev: LoopBreakerEvent) => loopEvents.push(ev),
    },
    maxRounds: 20,
    maxContextTokens: 128_000,
  });

  assert.equal(res.finishReason, "completed");
  assert.ok(step <= 7, `mutating repeat loop must break via universal rolling dup threshold, got step=${step}`);
  assert.ok(loopEvents.some(e => e.kind === "canonical_duplicate" && e.action === "steer_warning"));
  assert.ok(loopEvents.some(e => e.kind === "canonical_duplicate" && e.action === "force_final_synthesis"));
});

test("RunBudgetPolicy enforces soft advisory without mutating system prompt and hard limit via graceful forced synthesis + liveMessages refill", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 128_000,
    providerManagedOutput: true,
  });
  const systemSnapshots: string[] = [];
  const reqs: Array<{ messages: Array<{ role: string; content: unknown }>; tools?: unknown[] }> = [];
  const box = makeMailbox();
  let step = 0;

  const tools: RunnerTool[] = [
    {
      name: "read_workspace_file",
      description: "read",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      execute: async (input) => ({ success: true, data: { path: input.path, text: "small" } }),
    },
  ];

  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: { messages: Array<{ role: string; content: unknown }>; tools?: unknown[] }) {
          systemSnapshots.push(String(req.messages[0]?.content ?? ""));
          reqs.push(structuredClone(req));
          step++;
          if (!req.tools || req.tools.length === 0) {
            if (step === 5) {
              // User sends live steering during the first forced synthesis -> should refill budget and re-enable tools!
              box.submit("请继续检查额外模块 extra.go");
              return makeStream([{ delta: { content: "阶段结论。" }, finish_reason: "stop" }]);
            }
            return makeStream([{ delta: { content: "最终完整结论（含 extra.go）。" }, finish_reason: "stop" }]);
          }
          return makeStream([{
            delta: { tool_calls: [{ index: 0, id: `f-${step}`, function: { name: "read_workspace_file", arguments: JSON.stringify({ path: `src/mod_${step}.go` }) } }] },
            finish_reason: "tool_calls",
          }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "FROZEN_SYSTEM_PROMPT",
    messages: [{ role: "user", content: "全面审查" }],
    tools,
    callbacks: noopCallbacks,
    maxRounds: 100,
    maxContextTokens: 128_000,
    liveMessages: box.live,
    budgetPolicy: {
      softToolCalls: 2,
      hardToolCalls: 4,
      softRounds: 10,
      hardRounds: 4,
      forceSynthesisOnHardLimit: true,
      maxLiveRefills: 1,
      refillRounds: 2,
      refillToolCalls: 2,
    },
  });

  assert.equal(res.finishReason, "completed");
  assert.match(res.finalText, /最终完整结论/);
  // System prompt must stay byte-for-byte frozen across every single request!
  assert.ok(systemSnapshots.every(s => s === "FROZEN_SYSTEM_PROMPT"));
  // Request #3 (after 2 soft tool calls) must include non-system <budget_advisory>
  assert.ok(reqs[2]!.messages.some(m => m.role === "user" && String(m.content).includes("<budget_advisory")));
  // Request #5 had tools stripped due to hard limit (4 calls), then liveMessages re-enabled tools on Request #6!
  assert.equal(reqs[4]!.tools, undefined);
  assert.ok(Array.isArray(reqs[5]!.tools) && reqs[5]!.tools.length > 0, "liveMessages must re-enable tools");
  // Final request stripped tools again at refill hard limit and returned completed (not round_limit!)
  assert.equal(reqs.at(-1)!.tools, undefined);
});

test("forceSynthesisSignal ('Synthesize Now') immediately triggers tool-less synthesis after current tool batch", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 128_000,
    providerManagedOutput: true,
  });
  const synth = createForceSynthesisController();
  const reqs: Array<{ tools?: unknown[] }> = [];
  let step = 0;

  const tools: RunnerTool[] = [
    {
      name: "read_workspace_file",
      description: "read",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      execute: async (input) => {
        if (step === 2) synth.request("user_clicked_synthesize_now");
        return { success: true, data: { path: input.path, text: "ok" } };
      },
    },
  ];

  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: { tools?: unknown[] }) {
          reqs.push({ tools: req.tools });
          step++;
          if (!req.tools || req.tools.length === 0) {
            return makeStream([{ delta: { content: "按用户要求立即汇总结论。" }, finish_reason: "stop" }]);
          }
          return makeStream([{
            delta: { tool_calls: [{ index: 0, id: `s-${step}`, function: { name: "read_workspace_file", arguments: JSON.stringify({ path: `f${step}.go` }) } }] },
            finish_reason: "tool_calls",
          }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "Review",
    messages: [{ role: "user", content: "审查" }],
    tools,
    callbacks: noopCallbacks,
    maxRounds: 20,
    maxContextTokens: 128_000,
    forceSynthesisSignal: synth.signal,
  });

  assert.equal(res.finishReason, "completed");
  assert.equal(res.finalText, "按用户要求立即汇总结论。");
  assert.equal(step, 3);
  assert.equal(reqs[2]!.tools, undefined);
});

test("age-based micro-pruning replaces older >2 KiB tool outputs with structured stubs while keeping recent 6 verbatim", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 256_000,
    providerManagedOutput: true,
  });
  const requests: Array<{ messages: Array<{ role: string; tool_call_id?: string; content: unknown }> }> = [];
  let step = 0;

  const tools: RunnerTool[] = [
    {
      name: "run_remote_bash",
      description: "bash",
      inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      execute: async (input) => ({
        success: true,
        data: {
          exitCode: 0,
          stdout: `HEADER_${String(input.command)}\n` + "const line = 42;\n".repeat(250), // ~4.2 KiB each
          stderr: "",
          truncated: false,
        },
      }),
    },
  ];

  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: { messages: Array<{ role: string; tool_call_id?: string; content: unknown }> }) {
          requests.push(structuredClone(req));
          step++;
          if (step <= 10) {
            return makeStream([{
              delta: {
                content: `assistant-finding-${step}`,
                tool_calls: [{ index: 0, id: `tc-${step}`, function: { name: "run_remote_bash", arguments: JSON.stringify({ command: `cat src/f${step}.go` }) } }],
              },
              finish_reason: "tool_calls",
            }]);
          }
          return makeStream([{ delta: { content: "10个文件检查完成。" }, finish_reason: "stop" }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "Review",
    messages: [{ role: "user", content: "审查 10 个文件" }],
    tools,
    callbacks: noopCallbacks,
    maxRounds: 15,
    maxContextTokens: 256_000,
    microPrune: { keepRecentToolResults: 6, minBytesToPrune: 2048 },
  });

  assert.equal(res.finishReason, "completed");
  const lastReq = requests.at(-1)!;
  const toolMsgs = lastReq.messages.filter(m => m.role === "tool");
  assert.equal(toolMsgs.length, 10);
  // Oldest 4 (tc-1..tc-4) MUST be micro-pruned to structured stubs
  for (let i = 0; i < 4; i++) {
    const parsed = JSON.parse(String(toolMsgs[i]!.content)) as Record<string, unknown>;
    assert.equal(parsed._pruned, true, `tc-${i + 1} should be micro-pruned`);
    assert.equal(parsed.tool_call_id, `tc-${i + 1}`);
    assert.equal(parsed.tool, "run_remote_bash");
    assert.equal(parsed.exitCode, 0);
    assert.ok(typeof parsed.lines === "number" && (parsed.lines as number) > 200);
    assert.ok(typeof parsed.bytes === "number" && (parsed.bytes as number) > 2048);
  }
  // Recent 6 (tc-5..tc-10) MUST remain verbatim!
  for (let i = 4; i < 10; i++) {
    const raw = String(toolMsgs[i]!.content);
    assert.equal(raw.includes('"_pruned":true'), false, `tc-${i + 1} must stay verbatim`);
    assert.match(raw, /const line = 42;/);
  }
  // Assistant reasoning messages must stay intact!
  const assistantMsgs = lastReq.messages.filter(m => m.role === "assistant");
  assert.ok(assistantMsgs.some(m => String(m.content).includes("assistant-finding-1")));
});

test("formatShellToolResultForWire enforces bounded 16-24 KiB head-tail truncation with totalBytes and totalLines", () => {
  const lines = Array.from({ length: 2500 }, (_, i) => `server/src/pkg/file_${i}.go:${i + 1}: func Match_${i}() {}`);
  const hugeStdout = lines.join("\n");
  assert.ok(Buffer.byteLength(hugeStdout, "utf8") > 100_000);

  const wire = formatShellToolResultForWire(
    { exitCode: 0, signal: null, stdout: hugeStdout, stderr: "", truncated: false },
    20_480,
  );
  assert.ok(Buffer.byteLength(wire, "utf8") <= 20_480, `wire size ${Buffer.byteLength(wire, "utf8")} must be <= 20 KiB`);
  const parsed = JSON.parse(wire) as {
    exitCode: number;
    stdout: string;
    truncated: boolean;
    totalBytes: number;
    totalLines: number;
  };
  assert.equal(parsed.exitCode, 0);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.totalLines, 2500);
  assert.equal(parsed.totalBytes, Buffer.byteLength(hugeStdout, "utf8"));
  assert.match(parsed.stdout, /Match_0/);
  assert.match(parsed.stdout, /Match_2499/);
  assert.match(parsed.stdout, /已省略/);
});

test("run_workspace_skill_script preserves 32 KB JSON batches intact (not clipped to 20 KiB shell cap)", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 200_000,
    providerManagedOutput: true,
  });
  const requests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  const batchJson = JSON.stringify({
    mode: "offline_git",
    file_count: 61,
    diffs: [{ path: "server/a.go", diff: "+line\n".repeat(5200), truncated: false }], // ~31.3 KB JSON
  });
  assert.ok(Buffer.byteLength(batchJson, "utf8") > 30_000 && Buffer.byteLength(batchJson, "utf8") < 40_000);

  let step = 0;
  const tools: RunnerTool[] = [
    {
      name: "run_workspace_skill_script",
      description: "skill",
      inputSchema: { type: "object", properties: { id: { type: "string" }, path: { type: "string" }, args: { type: "array" } }, required: ["id", "path", "args"] },
      execute: async () => ({ success: true, data: { exitCode: 0, stdout: batchJson, stderr: "", truncated: false } }),
    },
  ];
  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: { messages: Array<{ role: string; content: unknown }> }) {
          requests.push(structuredClone(req));
          step++;
          if (step === 1) {
            return makeStream([{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: "sk-batch",
                  function: {
                    name: "run_workspace_skill_script",
                    arguments: JSON.stringify({ id: "krepo-review", path: "scripts/review_range.py", args: ["--base", "a45d", "--revision", "35d7", "--batch-bytes", "32000"] }),
                  },
                }],
              },
              finish_reason: "tool_calls",
            }]);
          }
          return makeStream([{ delta: { content: "批量 diff 已完整解析。" }, finish_reason: "stop" }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "Review",
    messages: [{ role: "user", content: "审查" }],
    tools,
    callbacks: noopCallbacks,
    maxRounds: 5,
    maxContextTokens: 200_000,
    contextControl: { threshold: 0.8, commit: async () => {} },
    askUser: makeConfirmBridge(),
  });

  assert.equal(res.finishReason, "completed");
  const toolMsg = requests[1]!.messages.find(m => m.role === "tool");
  assert.ok(toolMsg);
  const envelope = JSON.parse(String(toolMsg.content)) as { stdout: string; truncated: boolean };
  assert.equal(envelope.truncated, false, "32 KB skill script JSON batch must not be truncated by 20 KiB raw shell cap");
  const inner = JSON.parse(envelope.stdout) as { mode: string; file_count: number };
  assert.equal(inner.mode, "offline_git");
  assert.equal(inner.file_count, 61);
});

test("standalone > /dev/null shell call does not falsely deduplicate a subsequent real read of the same file", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 128_000,
    providerManagedOutput: true,
  });
  let execCount = 0;
  let step = 0;
  const tools: RunnerTool[] = [
    {
      name: "run_remote_bash",
      description: "bash",
      inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      execute: async (input) => {
        execCount++;
        const isNull = String(input.command).includes("> /dev/null");
        return { success: true, data: { exitCode: 0, stdout: isNull ? "" : "package realcode", stderr: "", truncated: false } };
      },
    },
  ];
  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create() {
          step++;
          if (step === 1) {
            return makeStream([{ delta: { tool_calls: [{ index: 0, id: "n1", function: { name: "run_remote_bash", arguments: JSON.stringify({ command: "git show HEAD:a.go > /dev/null" }) } }] }, finish_reason: "tool_calls" }]);
          }
          if (step === 2) {
            return makeStream([{ delta: { tool_calls: [{ index: 0, id: "n2", function: { name: "run_remote_bash", arguments: JSON.stringify({ command: "git show HEAD:a.go" }) } }] }, finish_reason: "tool_calls" }]);
          }
          return makeStream([{ delta: { content: "done" }, finish_reason: "stop" }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "Review",
    messages: [{ role: "user", content: "read a.go" }],
    tools,
    callbacks: noopCallbacks,
    maxRounds: 5,
    maxContextTokens: 128_000,
  });
  assert.equal(res.finishReason, "completed");
  assert.equal(execCount, 2, "real read after > /dev/null must execute live and not falsely dedup");
});

test("forceSynthesisSignal triggered on the final round grants synthesis grace round instead of returning round_limit", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 128_000,
    providerManagedOutput: true,
  });
  const synth = createForceSynthesisController();
  const reqs: Array<{ tools?: unknown[] }> = [];
  let step = 0;

  const tools: RunnerTool[] = [
    {
      name: "read_workspace_file",
      description: "read",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      execute: async (input) => {
        // Trigger Synthesize Now right during the final allowed round (round index 1 of maxRounds=2)!
        if (step === 2) synth.request("user_clicked_on_final_round");
        return { success: true, data: { path: input.path, text: "code" } };
      },
    },
  ];

  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: { tools?: unknown[] }) {
          reqs.push({ tools: req.tools });
          step++;
          if (!req.tools || req.tools.length === 0) {
            return makeStream([{ delta: { content: "末轮触发立即汇总成功产出结论。" }, finish_reason: "stop" }]);
          }
          return makeStream([{
            delta: { tool_calls: [{ index: 0, id: `f-${step}`, function: { name: "read_workspace_file", arguments: JSON.stringify({ path: `f${step}.go` }) } }] },
            finish_reason: "tool_calls",
          }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "Review",
    messages: [{ role: "user", content: "审查" }],
    tools,
    callbacks: noopCallbacks,
    maxRounds: 2,
    maxContextTokens: 128_000,
    forceSynthesisSignal: synth.signal,
  });

  assert.equal(res.finishReason, "completed");
  assert.equal(res.finalText, "末轮触发立即汇总成功产出结论。");
  assert.equal(step, 3);
  assert.equal(reqs[2]!.tools, undefined);
});

test("review_worktree_create/dispose/list are classified as non_mutating_meta: preserve readLedger/dedup and never falsely deduplicate recreate", async () => {
  assert.equal(NON_MUTATING_META_TOOLS.has("review_worktree_create"), true);
  assert.equal(NON_MUTATING_META_TOOLS.has("review_worktree_dispose"), true);
  assert.equal(NON_MUTATING_META_TOOLS.has("review_worktree_list"), true);
  assert.equal(READ_ONLY_INSPECTION_TOOLS.has("review_worktree_create"), false);
  assert.equal(READ_ONLY_INSPECTION_TOOLS.has("review_worktree_dispose"), false);
  assert.equal(READ_ONLY_INSPECTION_TOOLS.has("review_worktree_list"), false);

  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 128_000,
    providerManagedOutput: true,
  });
  let createCalls = 0;
  let disposeCalls = 0;
  let listCalls = 0;
  let readCalls = 0;
  let step = 0;

  const tools: RunnerTool[] = [
    {
      name: "read_workspace_file",
      description: "read",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      execute: async (input) => {
        readCalls++;
        return { success: true, data: { path: input.path, text: "package main" } };
      },
    },
    {
      name: "review_worktree_create",
      description: "create detached review worktree",
      inputSchema: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] },
      execute: async () => {
        createCalls++;
        return { success: true, data: { worktreeId: `wt-${createCalls}`, readOnly: true } };
      },
    },
    {
      name: "review_worktree_list",
      description: "list detached review worktrees",
      inputSchema: { type: "object", properties: {}, required: [] },
      execute: async () => {
        listCalls++;
        return { success: true, data: { worktrees: [] } };
      },
    },
    {
      name: "review_worktree_dispose",
      description: "dispose detached review worktree",
      inputSchema: { type: "object", properties: { worktreeId: { type: "string" } }, required: ["worktreeId"] },
      execute: async () => {
        disposeCalls++;
        return { success: true, data: { disposed: true } };
      },
    },
  ];

  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create() {
          step++;
          if (step === 1) {
            return makeStream([{ delta: { tool_calls: [{ index: 0, id: "r1", function: { name: "read_workspace_file", arguments: JSON.stringify({ path: "a.go" }) } }] }, finish_reason: "tool_calls" }]);
          }
          if (step === 2) {
            return makeStream([{
              delta: {
                tool_calls: [
                  { index: 0, id: "wtc1", function: { name: "review_worktree_create", arguments: JSON.stringify({ ref: "35d7ce31" }) } },
                  { index: 1, id: "wtl1", function: { name: "review_worktree_list", arguments: "{}" } },
                  { index: 2, id: "wtd1", function: { name: "review_worktree_dispose", arguments: JSON.stringify({ worktreeId: "wt-1" }) } },
                ],
              },
              finish_reason: "tool_calls",
            }]);
          }
          if (step === 3) {
            return makeStream([{
              delta: {
                tool_calls: [
                  // Recreating the same ref after dispose MUST execute live (never falsely deduped)
                  { index: 0, id: "wtc2", function: { name: "review_worktree_create", arguments: JSON.stringify({ ref: "35d7ce31" }) } },
                  // Re-reading a.go MUST still hit active-window dedup because worktree meta tools did NOT wipe read caches!
                  { index: 1, id: "r2-dup", function: { name: "read_workspace_file", arguments: JSON.stringify({ path: "a.go" }) } },
                ],
              },
              finish_reason: "tool_calls",
            }]);
          }
          return makeStream([{ delta: { content: "done" }, finish_reason: "stop" }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "Review",
    messages: [{ role: "user", content: "review" }],
    tools,
    callbacks: noopCallbacks,
    maxRounds: 8,
    maxContextTokens: 128_000,
  });

  assert.equal(res.finishReason, "completed");
  assert.equal(createCalls, 2, "review_worktree_create after dispose must execute live and never falsely deduplicate");
  assert.equal(listCalls, 1);
  assert.equal(disposeCalls, 1);
  assert.equal(readCalls, 1, "review_worktree_* calls must not clear activeWindowReadKeys/readLedger");
});

test("progress-aware adaptive budget auto-extends across multi-branch cherry-pick without false loop-breaker hits", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 128_000,
    providerManagedOutput: true,
  });
  const extensions: BudgetExtensionEvent[] = [];
  const loopEvents: LoopBreakerEvent[] = [];
  const branches = ["b1", "b2", "b3", "b4", "b5", "b6"];
  let branchIdx = 0;
  let phaseInBranch = 0;

  const tools: RunnerTool[] = [
    {
      name: "git_branch",
      description: "switch branch",
      inputSchema: { type: "object", properties: { action: { type: "string" }, branch: { type: "string" } }, required: ["action"] },
      execute: async (input) => ({ success: true, data: { branch: input.branch, head: `sha-${String(input.branch)}` } }),
    },
    {
      name: "git_integrate",
      description: "cherry-pick",
      inputSchema: { type: "object", properties: { action: { type: "string" }, operation: { type: "string" }, target: { type: "string" } }, required: ["action"] },
      execute: async () => ({ success: true, data: { data: { outcome: "applied" } } }),
    },
    {
      name: "inspect_workspace_git",
      description: "inspect git",
      inputSchema: { type: "object", properties: { action: { type: "string" } }, required: ["action"] },
      execute: async () => ({ success: true, data: { branch: branches[Math.min(branchIdx, branches.length - 1)] } }),
    },
  ];

  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: { tools?: unknown[] }) {
          if (!req.tools || req.tools.length === 0) {
            return makeStream([{ delta: { content: "forced early" }, finish_reason: "stop" }]);
          }
          if (branchIdx >= branches.length) {
            return makeStream([{ delta: { content: "全部 6 个分支均已 cherry-pick 完成。" }, finish_reason: "stop" }]);
          }
          const b = branches[branchIdx]!;
          let call: { name: string; args: Record<string, unknown> };
          if (phaseInBranch === 0) {
            call = { name: "git_branch", args: { action: "switchBranch", branch: b } };
            phaseInBranch = 1;
          } else if (phaseInBranch === 1) {
            call = { name: "git_integrate", args: { action: "integrateStart", operation: "cherry-pick", target: "6e9c8dc" } };
            phaseInBranch = 2;
          } else {
            call = { name: "inspect_workspace_git", args: { action: "snapshot" } };
            phaseInBranch = 0;
            branchIdx++;
          }
          return makeStream([{
            delta: { tool_calls: [{ index: 0, id: `mb-${branchIdx}-${phaseInBranch}`, function: { name: call.name, arguments: JSON.stringify(call.args) } }] },
            finish_reason: "tool_calls",
          }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "Pick commit across 6 branches.",
    messages: [{ role: "user", content: "pick 6e9c8dc to b1..b6" }],
    tools,
    callbacks: {
      ...noopCallbacks,
      onLoopBreaker: (ev: LoopBreakerEvent) => loopEvents.push(ev),
      onBudgetExtended: (ev: BudgetExtensionEvent) => extensions.push(ev),
    } as typeof noopCallbacks,
    maxRounds: 30,
    maxContextTokens: 128_000,
    budgetPolicy: {
      softToolCalls: 4,
      hardToolCalls: 6,
      softRounds: 4,
      hardRounds: 6,
      autoExtendToolCalls: 6,
      autoExtendRounds: 6,
      maxAutoExtensions: 4,
      maxToolCallsCeiling: 30,
      maxRoundsCeiling: 30,
      forceSynthesisOnHardLimit: true,
    },
  });

  assert.equal(res.finishReason, "completed");
  assert.match(res.finalText, /全部 6 个分支均已 cherry-pick 完成/);
  assert.equal(res.toolCalls.length, 18, "all 6 branches x 3 calls must finish");
  assert.ok(extensions.length >= 2, `expected >= 2 adaptive budget extensions, got ${extensions.length}`);
  assert.equal(extensions[0]!.previousHardToolCalls, 6);
  assert.equal(extensions[0]!.nextHardToolCalls, 12);
  assert.equal(
    loopEvents.some(e => e.action === "force_final_synthesis" || e.action === "steer_warning"),
    false,
    `healthy multi-branch cherry-pick must NOT trigger loop breaker warnings/breaks: ${JSON.stringify(loopEvents)}`,
  );
});

test("consecutive_error_loop breaks repeating tool failures rapidly even when adaptive budget ceiling is huge", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 128_000,
    providerManagedOutput: true,
  });
  const loopEvents: LoopBreakerEvent[] = [];
  const extensions: BudgetExtensionEvent[] = [];
  let step = 0;

  const tools: RunnerTool[] = [
    {
      name: "git_integrate",
      description: "cherry-pick",
      inputSchema: { type: "object", properties: { action: { type: "string" }, target: { type: "string" } }, required: ["action"] },
      execute: async () => ({
        success: false,
        data: null,
        error: "请先关闭此仓库中打开的文件，再执行此操作",
      }),
    },
  ];

  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: { tools?: unknown[] }) {
          step++;
          if (!req.tools || req.tools.length === 0) {
            return makeStream([{ delta: { content: "连续报错已熔断并汇报阻塞原因。" }, finish_reason: "stop" }]);
          }
          // Vary target SHA slightly every time so canonicalKey differs, testing pure error-signature loop detection!
          const fakeSha = `6e9c8d${step}`;
          return makeStream([{
            delta: { tool_calls: [{ index: 0, id: `err-${step}`, function: { name: "git_integrate", arguments: JSON.stringify({ action: "integrateStart", target: fakeSha }) } }] },
            finish_reason: "tool_calls",
          }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "Pick commit.",
    messages: [{ role: "user", content: "cherry-pick" }],
    tools,
    callbacks: {
      ...noopCallbacks,
      onLoopBreaker: (ev: LoopBreakerEvent) => loopEvents.push(ev),
      onBudgetExtended: (ev: BudgetExtensionEvent) => extensions.push(ev),
    } as typeof noopCallbacks,
    maxRounds: 100,
    maxContextTokens: 128_000,
    budgetPolicy: {
      softToolCalls: 80,
      hardToolCalls: 120,
      autoExtendToolCalls: 100,
      maxAutoExtensions: 8,
      maxToolCallsCeiling: 1000,
      forceSynthesisOnHardLimit: true,
    },
  });

  assert.equal(res.finishReason, "completed");
  assert.match(res.finalText, /连续报错已熔断/);
  assert.ok(res.toolCalls.length <= 5, `expected error loop to break within <=5 calls, got ${res.toolCalls.length}`);
  assert.equal(extensions.length, 0);
  assert.ok(loopEvents.some(e => e.kind === "consecutive_error_loop" && e.action === "steer_warning"));
  assert.ok(loopEvents.some(e => e.kind === "consecutive_error_loop" && e.action === "force_final_synthesis"));
});

test("adaptive budget DENIES extension at checkpoint when recent failure rate is high (>40%)", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 128_000,
    providerManagedOutput: true,
  });
  const extensions: BudgetExtensionEvent[] = [];
  let step = 0;

  const tools: RunnerTool[] = [
    {
      name: "run_shell",
      description: "shell",
      inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      execute: async (input) => {
        const idx = Number(String(input.command).replace(/\D+/g, ""));
        // Alternating fail/fail/ok/fail/fail -> 60%+ failure rate without hitting consecutiveErrorBreakThreshold=6
        const ok = idx % 3 === 0;
        return ok
          ? { success: true, data: { exitCode: 0, stdout: "ok" } }
          : { success: false, data: { exitCode: 1, stderr: `unique err ${idx}` }, error: `unique err ${idx}` };
      },
    },
  ];

  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: { tools?: unknown[] }) {
          step++;
          if (!req.tools || req.tools.length === 0) {
            return makeStream([{ delta: { content: "高失败率拒绝扩容并收敛。" }, finish_reason: "stop" }]);
          }
          return makeStream([{
            delta: { tool_calls: [{ index: 0, id: `sh-${step}`, function: { name: "run_shell", arguments: JSON.stringify({ command: `cmd_${step}` }) } }] },
            finish_reason: "tool_calls",
          }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "Run checks.",
    messages: [{ role: "user", content: "run" }],
    tools,
    callbacks: {
      ...noopCallbacks,
      onBudgetExtended: (ev: BudgetExtensionEvent) => extensions.push(ev),
    } as typeof noopCallbacks,
    maxRounds: 30,
    maxContextTokens: 128_000,
    budgetPolicy: {
      softToolCalls: 3,
      hardToolCalls: 5,
      softRounds: 3,
      hardRounds: 5,
      autoExtendToolCalls: 10,
      autoExtendRounds: 10,
      maxAutoExtensions: 3,
      maxToolCallsCeiling: 35,
      maxRoundsCeiling: 35,
      forceSynthesisOnHardLimit: true,
    },
  });

  assert.equal(res.finishReason, "completed");
  assert.match(res.finalText, /高失败率拒绝扩容/);
  assert.equal(res.toolCalls.length, 5, "must stop at initial hardToolCalls=5 without extending");
  assert.equal(extensions.length, 0);
});
