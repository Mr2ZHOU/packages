import test from "node:test";
import assert from "node:assert/strict";
import { OpenAiRunner, describeReadOnlyToolCall } from "../openai-runner.js";
import type { RunOptions, RunnerTool } from "@zero/agent-types";

const noopCallbacks = {
  onToken() {},
  onToolCall() {},
  onToolResult() {},
};

function makeStream(chunks: Array<{ delta?: Record<string, unknown>; finish_reason?: string | null; usage?: Record<string, unknown> }>) {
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

test("provider prompt_tokens calibration prevents premature compaction on a 1M window", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "gemini-4-hydrogen", undefined, "secret", 5000, {
    providerId: "wps",
    supportsVision: true,
    contextWindowTokens: 1_000_000,
    providerManagedOutput: true,
  });
  let compactEvents = 0;
  let reqIdx = 0;
  const goPayload = "func runTask(ctx context.Context) error {\n\treturn executeConvert(ctx)\n}\n".repeat(800); // ~57 KB each
  const tools: RunnerTool[] = [
    {
      name: "read_workspace_file",
      description: "read file",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      execute: async (input) => ({ success: true, data: { path: input.path, text: goPayload } }),
    },
  ];
  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create() {
          reqIdx++;
          if (reqIdx <= 14) {
            // Each round reads a new 57 KB Go file -> 14 * 57 KB ~= 800 KB raw JSON bytes (>700 KB uncalibrated threshold!),
            // while real provider tokens are ~25% of raw bytes (~200K tokens << 800K).
            return makeStream([
              {
                delta: {
                  tool_calls: [{ index: 0, id: `c${reqIdx}`, function: { name: "read_workspace_file", arguments: JSON.stringify({ path: `src/file_${reqIdx}.go` }) } }],
                },
                finish_reason: "tool_calls",
                usage: { prompt_tokens: 1500 + (reqIdx - 1) * 14_500, completion_tokens: 50 },
              },
            ]);
          }
          return makeStream([
            {
              delta: { content: "已完成 14 个 Go 文件分析，未触发误压缩。" },
              finish_reason: "stop",
              usage: { prompt_tokens: 205_000, completion_tokens: 120 },
            },
          ]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "Analyze Go code.",
    messages: [{ role: "user", content: "分析 file-cps 超时链路" }],
    tools,
    callbacks: {
      ...noopCallbacks,
      onCompact: () => { compactEvents++; },
    },
    maxRounds: 20,
    maxContextTokens: 1_000_000,
    askUser: makeConfirmBridge(),
    contextControl: { threshold: 0.8, commit: async () => {} },
  });

  assert.equal(res.finishReason, "completed");
  assert.equal(compactEvents, 0, "calibrated 205K tokens on 1M window must not prematurely compact");
  assert.equal(reqIdx, 15);
});

test("mid-turn compaction preserves pinned user goal, latest tool batch, and deterministic read-evidence ledger", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 32_000,
    providerManagedOutput: true,
  });
  const requests: Array<{ messages: Array<{ role: string; content: unknown; tool_calls?: unknown[] }>; tools?: unknown[] }> = [];
  let compactDone = 0;
  let mainCalls = 0;
  const tools: RunnerTool[] = [
    {
      name: "read_workspace_file",
      description: "read",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      execute: async (input) => {
        // First two files are large (~10KB each) so batch 1+2+3 crosses 80% (~25.6K);
        // third file is small (~1KB) so keeping batch 3 in tail leaves generous headroom!
        const path = String(input.path);
        const body = path.endsWith("3.go") ? "package small // latest verbatim file" : "x".repeat(11_000);
        return { success: true, data: { path, text: body } };
      },
    },
  ];

  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: (typeof requests)[number]) {
          requests.push(req);
          const isSummary = typeof req.messages[0]?.content === "string" && req.messages[0].content.includes("请将提供的历史对话压缩");
          if (isSummary) {
            return makeStream([{ delta: { content: "摘要：已核验 file1.go:10 与 file2.go:20。" }, finish_reason: "stop" }]);
          }
          mainCalls++;
          if (mainCalls <= 3) {
            return makeStream([{
              delta: {
                tool_calls: [{ index: 0, id: `r${mainCalls}`, function: { name: "read_workspace_file", arguments: JSON.stringify({ path: `server/file${mainCalls}.go` }) } }],
              },
              finish_reason: "tool_calls",
            }]);
          }
          return makeStream([{ delta: { content: "基于摘要与最新文件直接得出最终结论。" }, finish_reason: "stop" }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "Analyze code.",
    messages: [{ role: "user", content: "原始问题：定位 file-cps 300s 取消链路" }],
    tools,
    callbacks: {
      ...noopCallbacks,
      onCompact: (ev) => { if (ev.type === "done") compactDone++; },
    },
    maxRounds: 10,
    maxContextTokens: 32_000,
    askUser: makeConfirmBridge(),
    contextControl: { threshold: 0.8, commit: async () => {} },
  });

  assert.equal(res.finishReason, "completed");
  assert.equal(compactDone, 1);
  // Inspect the main request right after compaction (the last request)
  const postCompactReq = requests.at(-1)!;
  const summaryUserMsg = String(postCompactReq.messages[1]?.content ?? "");
  assert.match(summaryUserMsg, /\[历史工作摘要\]/);
  assert.match(summaryUserMsg, /\[当前任务原始目标（已固定保留）\]/);
  assert.match(summaryUserMsg, /定位 file-cps 300s 取消链路/);
  assert.match(summaryUserMsg, /\[本轮已执行只读检查与已读取文件账本/);
  assert.match(summaryUserMsg, /server\/file1\.go/);
  assert.match(summaryUserMsg, /server\/file2\.go/);
  // Latest tool batch (file3.go) was kept verbatim in tail!
  assert.ok(
    postCompactReq.messages.some(m => m.role === "tool" && String(m.content).includes("latest verbatim file")),
    "expected latest completed tool batch to remain verbatim in tail",
  );
});

test("active-window duplicate read-only calls are deduplicated until a mutating tool executes", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 64_000,
    providerManagedOutput: true,
  });
  let readExecutions = 0;
  let editExecutions = 0;
  let calls = 0;
  const wireMessagesSeen: Array<Array<{ role: string; content: unknown }>> = [];
  const tools: RunnerTool[] = [
    {
      name: "read_workspace_file",
      description: "read",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      execute: async (input) => {
        readExecutions++;
        return { success: true, data: { path: input.path, text: `version-${readExecutions}` } };
      },
    },
    {
      name: "edit_workspace_file",
      description: "edit",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      execute: async () => {
        editExecutions++;
        return { success: true, data: { saved: true } };
      },
    },
  ];
  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: { messages: Array<{ role: string; content: unknown }> }) {
          wireMessagesSeen.push(structuredClone(req.messages));
          calls++;
          if (calls === 1 || calls === 2) {
            return makeStream([{ delta: { tool_calls: [{ index: 0, id: `rd-${calls}`, function: { name: "read_workspace_file", arguments: JSON.stringify({ path: "a.go" }) } }] }, finish_reason: "tool_calls" }]);
          }
          if (calls === 3) {
            return makeStream([{ delta: { tool_calls: [{ index: 0, id: "ed-1", function: { name: "edit_workspace_file", arguments: JSON.stringify({ path: "a.go" }) } }] }, finish_reason: "tool_calls" }]);
          }
          if (calls === 4) {
            return makeStream([{ delta: { tool_calls: [{ index: 0, id: "rd-after-edit", function: { name: "read_workspace_file", arguments: JSON.stringify({ path: "a.go" }) } }] }, finish_reason: "tool_calls" }]);
          }
          return makeStream([{ delta: { content: "done" }, finish_reason: "stop" }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "sys",
    messages: [{ role: "user", content: "read and edit a.go" }],
    tools,
    callbacks: noopCallbacks,
    maxRounds: 8,
    maxContextTokens: 64_000,
  });
  assert.equal(res.finishReason, "completed");
  assert.equal(editExecutions, 1);
  // First read ran, second read in same active window was deduplicated, third read after edit ran!
  assert.equal(readExecutions, 2);
  const thirdReqToolMsgs = wireMessagesSeen[2]!.filter(m => m.role === "tool");
  assert.match(String(thirdReqToolMsgs[1]?.content), /"_deduplicated":true/);
  const lastReqToolMsgs = wireMessagesSeen.at(-1)!.filter(m => m.role === "tool");
  assert.match(String(lastReqToolMsgs.at(-1)?.content), /version-2/);
});

test("post-compaction re-read loop triggers forced final synthesis without tools instead of looping forever", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 20_000,
    providerManagedOutput: true,
  });
  const requests: Array<{ messages: Array<{ role: string; content: unknown }>; tools?: unknown[] }> = [];
  let mainCalls = 0;
  const files = ["f1.go", "f2.go", "f3.go", "f4.go", "f5.go", "f6.go"];
  const tools: RunnerTool[] = [
    {
      name: "read_workspace_file",
      description: "read",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      execute: async (input) => ({ success: true, data: { path: input.path, text: "A".repeat(2600) } }),
    },
  ];
  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: (typeof requests)[number]) {
          requests.push(req);
          const isSummary = typeof req.messages[0]?.content === "string" && req.messages[0].content.includes("请将提供的历史对话压缩");
          if (isSummary) {
            return makeStream([{ delta: { content: "摘要：已读 f1..f6。" }, finish_reason: "stop" }]);
          }
          mainCalls++;
          // If tools have been stripped by the loop breaker, synthesize immediately!
          if (!req.tools || req.tools.length === 0) {
            return makeStream([{ delta: { content: "已触发防循环保护，直接输出最终结论。" }, finish_reason: "stop" }]);
          }
          // Wave 1 (mainCalls 1): read all 6 files in 1 parallel batch -> crosses 80% of 20K window -> compacts!
          // Wave 2 (mainCalls 2): stubborn model ignores ledger and re-reads all 6 exact same files!
          return makeStream([{
            delta: {
              tool_calls: files.map((f, idx) => ({
                index: idx,
                id: `call-${mainCalls}-${idx}`,
                function: { name: "read_workspace_file", arguments: JSON.stringify({ path: f }) },
              })),
            },
            finish_reason: "tool_calls",
          }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "sys",
    messages: [{ role: "user", content: "分析 f1..f6" }],
    tools,
    callbacks: noopCallbacks,
    maxRounds: 20,
    maxContextTokens: 20_000,
    askUser: makeConfirmBridge(),
    contextControl: { threshold: 0.8, maxCompactions: 6, commit: async () => {} },
  });

  assert.equal(res.finishReason, "completed");
  assert.equal(res.finalText, "已触发防循环保护，直接输出最终结论。");
  const finalReq = requests.at(-1)!;
  assert.equal(finalReq.tools, undefined, "tools must be stripped on forced final synthesis round");
  assert.match(JSON.stringify(finalReq.messages), /系统强制收敛指令/);
  assert.equal(mainCalls, 3, "should stop immediately after wave 2 repeats instead of looping");
});

test("hard maxCompactions cap forces clean final synthesis rather than looping", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 12_000,
    providerManagedOutput: true,
  });
  const requests: Array<{ messages: Array<{ role: string; content: unknown }>; tools?: unknown[] }> = [];
  let compactCount = 0;
  let mainCalls = 0;
  const tools: RunnerTool[] = [
    {
      name: "search_workspace_text",
      description: "search",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      execute: async (input) => ({ success: true, data: { query: input.query, hits: "H".repeat(9500) } }),
    },
  ];
  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: (typeof requests)[number]) {
          requests.push(req);
          const isSummary = typeof req.messages[0]?.content === "string" && req.messages[0].content.includes("请将提供的历史对话压缩");
          if (isSummary) {
            return makeStream([{ delta: { content: "摘要：已检索关键词。" }, finish_reason: "stop" }]);
          }
          mainCalls++;
          if (!req.tools || req.tools.length === 0) {
            return makeStream([{ delta: { content: "达到压缩上限后的最终汇总结论。" }, finish_reason: "stop" }]);
          }
          return makeStream([{
            delta: {
              tool_calls: [{ index: 0, id: `q-${mainCalls}`, function: { name: "search_workspace_text", arguments: JSON.stringify({ query: `unique-query-${mainCalls}` }) } }],
            },
            finish_reason: "tool_calls",
          }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "sys",
    messages: [{ role: "user", content: "检索项目" }],
    tools,
    callbacks: { ...noopCallbacks, onCompact: (ev) => { if (ev.type === "done") compactCount++; } },
    maxRounds: 20,
    maxContextTokens: 12_000,
    askUser: makeConfirmBridge(),
    contextControl: { threshold: 0.8, maxCompactions: 2, commit: async () => {} },
  });

  assert.equal(res.finishReason, "completed");
  assert.equal(res.finalText, "达到压缩上限后的最终汇总结论。");
  assert.equal(compactCount, 2);
  assert.equal(requests.at(-1)!.tools, undefined);
});

test("summary step recovers gracefully from finish_reason=length with substantial text and retries once on silent EOF", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", 300, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 6000,
  });
  let summaryAttempt = 0;
  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: { messages: Array<{ role: string; content: unknown }> }) {
          const isSummary = typeof req.messages[0]?.content === "string" && req.messages[0].content.includes("请将提供的历史对话压缩");
          if (isSummary) {
            summaryAttempt++;
            if (summaryAttempt === 1) {
              // Silent stream drop without finish_reason -> should retry once!
              return makeStream([{ delta: { content: "" }, finish_reason: null }]);
            }
            // Retry returns substantial summary truncated at model output limit (finish_reason=length) -> should accept!
            return makeStream([{
              delta: { content: "1) 用户目标：排查 file-cps 同步转换超时；2) 已核验证据：server/src/file-cps/domain/task_operate.go:120-185 确认 300s context cancel 链路。" },
              finish_reason: "length",
            }]);
          }
          return makeStream([{ delta: { content: "恢复成功并完成回复。" }, finish_reason: "stop" }]);
        },
      },
    },
  };

  const opts: RunOptions = {
    system: "sys",
    messages: [{ role: "user", content: "old ".repeat(800) }, { role: "assistant", content: "old answer" }, { role: "user", content: "new request" }],
    tools: [],
    callbacks: noopCallbacks,
    maxRounds: 2,
    maxContextTokens: 6000,
    askUser: makeConfirmBridge(),
    contextControl: { threshold: 0.7, commit: async () => {} },
  };
  const res = await runner.run(opts);
  assert.equal(summaryAttempt, 2, "expected exactly 1 retry after silent EOF");
  assert.equal(res.finishReason, "completed");
  assert.equal(res.finalText, "恢复成功并完成回复。");
});

test("describeReadOnlyToolCall formats query_workspace_code_graph legacy and multi-action calls concisely", () => {
  assert.equal(
    describeReadOnlyToolCall("query_workspace_code_graph", { query: "auth flow" }),
    "query auth flow",
  );
  assert.equal(
    describeReadOnlyToolCall("query_workspace_code_graph", { action: "query", query: "--index-only", branch: "main" }),
    "query --index-only @main",
  );
  assert.equal(
    describeReadOnlyToolCall("query_workspace_code_graph", {
      action: "context",
      target: "RemoteWorkbench",
      file: "src/remote-workbench.ts",
    }),
    "context RemoteWorkbench (src/remote-workbench.ts)",
  );
  assert.equal(
    describeReadOnlyToolCall("query_workspace_code_graph", {
      action: "context",
      uid: "sym:RemoteWorkbench#open",
      branch: "dev",
    }),
    "context sym:RemoteWorkbench#open @dev",
  );
  assert.equal(
    describeReadOnlyToolCall("query_workspace_code_graph", {
      action: "impact",
      target: "RemoteWorkbench",
      direction: "upstream",
      maxDepth: 2,
      file: "src/remote-workbench.ts",
    }),
    "impact upstream RemoteWorkbench d=2 (src/remote-workbench.ts)",
  );
  assert.equal(
    describeReadOnlyToolCall("query_workspace_code_graph", {
      action: "impact",
      uid: "sym:42",
      direction: "downstream",
    }),
    "impact downstream sym:42",
  );
  assert.equal(
    describeReadOnlyToolCall("query_workspace_code_graph", { action: "detect_changes" }),
    "detect_changes all",
  );
  assert.equal(
    describeReadOnlyToolCall("query_workspace_code_graph", {
      action: "detect_changes",
      scope: "compare",
      baseRef: "origin/main",
      branch: "feat/graph",
    }),
    "detect_changes compare vs origin/main @feat/graph",
  );
  assert.equal(
    describeReadOnlyToolCall("query_workspace_code_graph", {}),
    "code_graph",
  );
  // Missing fields per action & extra/malformed/null inputs must never crash
  assert.equal(describeReadOnlyToolCall("query_workspace_code_graph", { action: "query" }), "query (query)");
  assert.equal(describeReadOnlyToolCall("query_workspace_code_graph", { action: "context" }), "context (symbol)");
  assert.equal(describeReadOnlyToolCall("query_workspace_code_graph", { action: "impact" }), "impact (symbol)");
  assert.equal(
    describeReadOnlyToolCall("query_workspace_code_graph", { action: "impact", direction: "upstream" }),
    "impact upstream (symbol)",
  );
  assert.equal(
    describeReadOnlyToolCall("query_workspace_code_graph", { action: "detect_changes", scope: "compare" }),
    "detect_changes compare",
  );
  assert.equal(
    describeReadOnlyToolCall("query_workspace_code_graph", {
      action: "impact",
      target: "Foo",
      direction: "upstream",
      maxDepth: Number.NaN,
      kind: "Class",
      includeTests: true,
      limit: 25,
      maxTokens: 2000,
      extra: { nested: [1, 2] },
    }),
    "impact upstream Foo",
  );
  assert.equal(
    describeReadOnlyToolCall("query_workspace_code_graph", {
      action: 123,
      query: null,
      target: ["bad"],
      file: 42,
      branch: false,
      scope: {},
    }),
    "code_graph",
  );
  assert.equal(
    describeReadOnlyToolCall("query_workspace_code_graph", { action: "custom_op", target: "Bar" }),
    "custom_op Bar",
  );
  assert.equal(
    describeReadOnlyToolCall("query_workspace_code_graph", null as unknown as Record<string, unknown>),
    "code_graph",
  );
  assert.equal(
    describeReadOnlyToolCall("query_workspace_code_graph", undefined as unknown as Record<string, unknown>),
    "code_graph",
  );
  const longQuery = "x".repeat(120);
  const truncated = describeReadOnlyToolCall("query_workspace_code_graph", { query: longQuery });
  assert.ok(truncated.startsWith("query "));
  assert.ok(truncated.endsWith("…"));
  assert.ok(truncated.length <= 90);
});

test("query_workspace_code_graph deduplicates identical calls and records distinct multi-action labels in Read Evidence Ledger", async () => {
  const runner = new OpenAiRunner("http://fake/v1", "test-model", undefined, "secret", 5000, {
    providerId: "p",
    supportsVision: false,
    contextWindowTokens: 32_000,
    providerManagedOutput: true,
  });
  const requests: Array<{ messages: Array<{ role: string; content: unknown; tool_calls?: unknown[] }>; tools?: unknown[] }> = [];
  let graphExecutions = 0;
  let mainCalls = 0;
  const tools: RunnerTool[] = [
    {
      name: "query_workspace_code_graph",
      description: "code graph",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string" },
          query: { type: "string" },
          target: { type: "string" },
          direction: { type: "string" },
          maxDepth: { type: "number" },
          scope: { type: "string" },
          baseRef: { type: "string" },
        },
        required: [],
      },
      execute: async (input) => {
        graphExecutions++;
        const action = String(input.action ?? "query");
        // Keep the final context call small so it remains verbatim in tail while query/impact/detect_changes compact into the ledger
        const payload = action === "context" ? "small context result" : "g".repeat(7_500);
        return { success: true, data: { action, output: payload } };
      },
    },
  ];

  (runner as unknown as { client: unknown }).client = {
    baseURL: "http://fake/v1",
    chat: {
      completions: {
        async create(req: (typeof requests)[number]) {
          requests.push(req);
          const isSummary = typeof req.messages[0]?.content === "string" && req.messages[0].content.includes("请将提供的历史对话压缩");
          if (isSummary) {
            return makeStream([{ delta: { content: "摘要：已完成图谱查询、影响面与变更范围分析。" }, finish_reason: "stop" }]);
          }
          mainCalls++;
          if (mainCalls === 1) {
            return makeStream([{
              delta: {
                tool_calls: [{ index: 0, id: "cg-1", function: { name: "query_workspace_code_graph", arguments: JSON.stringify({ query: "auth flow" }) } }],
              },
              finish_reason: "tool_calls",
            }]);
          }
          if (mainCalls === 2) {
            // Identical query in same active window -> should be deduplicated!
            return makeStream([{
              delta: {
                tool_calls: [{ index: 0, id: "cg-1-dup", function: { name: "query_workspace_code_graph", arguments: JSON.stringify({ query: "auth flow" }) } }],
              },
              finish_reason: "tool_calls",
            }]);
          }
          if (mainCalls === 3) {
            return makeStream([{
              delta: {
                tool_calls: [{ index: 0, id: "cg-2", function: { name: "query_workspace_code_graph", arguments: JSON.stringify({ action: "impact", target: "RemoteWorkbench", direction: "upstream", maxDepth: 2 }) } }],
              },
              finish_reason: "tool_calls",
            }]);
          }
          if (mainCalls === 4) {
            return makeStream([{
              delta: {
                tool_calls: [{ index: 0, id: "cg-3", function: { name: "query_workspace_code_graph", arguments: JSON.stringify({ action: "detect_changes", scope: "compare", baseRef: "origin/main" }) } }],
              },
              finish_reason: "tool_calls",
            }]);
          }
          if (mainCalls === 5) {
            return makeStream([{
              delta: {
                tool_calls: [{ index: 0, id: "cg-4", function: { name: "query_workspace_code_graph", arguments: JSON.stringify({ action: "context", target: "RemoteWorkbench", file: "src/remote-workbench.ts" }) } }],
              },
              finish_reason: "tool_calls",
            }]);
          }
          return makeStream([{ delta: { content: "多动作代码图谱分析完成。" }, finish_reason: "stop" }]);
        },
      },
    },
  };

  const res = await runner.run({
    system: "Analyze code graph.",
    messages: [{ role: "user", content: "分析 RemoteWorkbench 影响面与变更范围" }],
    tools,
    callbacks: noopCallbacks,
    maxRounds: 10,
    maxContextTokens: 32_000,
    askUser: makeConfirmBridge(),
    contextControl: { threshold: 0.8, commit: async () => {} },
  });

  assert.equal(res.finishReason, "completed");
  assert.equal(graphExecutions, 4, "duplicate query_workspace_code_graph call must be deduplicated while 4 distinct actions execute");
  const postCompactReq = requests.at(-1)!;
  const summaryUserMsg = String(postCompactReq.messages[1]?.content ?? "");
  assert.match(summaryUserMsg, /query_workspace_code_graph/);
  assert.match(summaryUserMsg, /query auth flow/);
  assert.match(summaryUserMsg, /impact upstream RemoteWorkbench d=2/);
  assert.match(summaryUserMsg, /detect_changes compare vs origin\/main/);
  assert.ok(
    postCompactReq.messages.some(m => m.role === "tool" && String(m.content).includes("small context result")),
    "expected latest context call to remain verbatim in tail",
  );
});
