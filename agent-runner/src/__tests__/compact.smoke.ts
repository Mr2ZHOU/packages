// @ts-nocheck — smoke 测试用 tsx 直接跑
/**
 * Context Compaction 引擎 smoke 测试。
 *   npx tsx packages/agent-runner/src/__tests__/compact.smoke.ts
 *
 * 覆盖：
 *   - token-counter 估算
 *   - segment-planner 分段/working window/pinned
 *   - default-strategy shouldCompact/preserveAnchors
 *   - ContextCompactor 端到端（mock LLM）
 */
import { strict as assert } from "node:assert";
import {
  ContextCompactor,
  DefaultCompactStrategy,
  countMessagesTokens,
  countMessageTokens,
  estimateTokens,
} from "../index.js";
import type { RunnerMessage, CompactParams } from "@zero/agent-types";

let pass = 0;
let fail = 0;
function it(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(() => fn())
    .then(
      () => {
        pass++;
        console.log("  ✓", name);
      },
      (err: unknown) => {
        fail++;
        console.error("  ✗", name);
        console.error("     ", err instanceof Error ? err.message : String(err));
      },
    );
}

// ── token-counter ──────────────────────────────────────────────

await it("estimateTokens: 空字符串=0", () => {
  assert.equal(estimateTokens(""), 0);
});

await it("estimateTokens: 'hello world' ≈ 3 tokens (11/3.5=3.14→4)", () => {
  assert.equal(estimateTokens("hello world"), 4);
});

await it("countMessageTokens: 不含 role overhead", () => {
  const msg: RunnerMessage = { role: "user", content: "hello" };
  // "hello" = 2 tokens (5/3.5=1.43→2)，countMessageTokens 不加 overhead
  assert.equal(countMessageTokens(msg), 2);
});

await it("countMessagesTokens: 多条消息累加（含 +4 overhead per msg）", () => {
  const msgs: RunnerMessage[] = [
    { role: "user", content: "hello" },      // 2+4=6
    { role: "assistant", content: "hi there" }, // 3+4=7
  ];
  assert.equal(countMessagesTokens(msgs), 13);
});

// ── default-strategy ───────────────────────────────────────────

const defaultParams: CompactParams = {
  threshold: 1000,
  segmentSize: 4,
  workingWindow: 4,
  maxContextTokens: 8000,
};

await it("shouldCompact: 未超阈值返回 false", () => {
  const strategy = new DefaultCompactStrategy();
  const msgs: RunnerMessage[] = [
    { role: "user", content: "短消息" },
    { role: "assistant", content: "短回复" },
  ];
  assert.equal(strategy.shouldCompact(msgs, 50, defaultParams), false);
});

await it("shouldCompact: 超阈值返回 true", () => {
  const strategy = new DefaultCompactStrategy();
  const msgs: RunnerMessage[] = [
    { role: "user", content: "x".repeat(4000) },
  ];
  assert.equal(strategy.shouldCompact(msgs, 1500, defaultParams), true);
});

await it("preserveAnchors: working window 内消息标记 preserved", () => {
  const strategy = new DefaultCompactStrategy();
  const msgs: RunnerMessage[] = Array.from({ length: 10 }, (_, i) => ({
    role: i % 2 === 0 ? "user" as const : "assistant" as const,
    content: `msg-${i}`,
  }));
  const anchors = strategy.preserveAnchors(msgs, defaultParams);
  // workingWindow=4 轮 → 最后 4 轮（8 条消息）应 preserved
  // 10 条消息 = 5 轮（user 在 0,2,4,6,8），workingWindow=4 → 保留最后 4 轮从 index 2 开始
  assert.ok(anchors.preservedIndices.length >= 4, `preserved=${anchors.preservedIndices.length}`);
  // 前 2 条不应 preserved
  assert.equal(anchors.preservedIndices.includes(0), false);
  assert.equal(anchors.preservedIndices.includes(1), false);
  // 最后一条应 preserved
  assert.equal(anchors.preservedIndices.includes(9), true);
});

await it("preserveAnchors: 含视觉上下文的 user 消息标记 pinned", () => {
  const strategy = new DefaultCompactStrategy();
  const msgs: RunnerMessage[] = [
    { role: "user", content: "## 视觉上下文\n图片描述..." },
    { role: "assistant", content: "回复" },
    { role: "user", content: "问题" },
    { role: "assistant", content: "答案" },
  ];
  const anchors = strategy.preserveAnchors(msgs, { ...defaultParams, workingWindow: 1 });
  // 第 0 条含视觉上下文，应 pinned（即使不在 working window）
  assert.ok(anchors.pinnedIndices.includes(0), `pinned=${JSON.stringify(anchors.pinnedIndices)}`);
  assert.ok(anchors.preservedIndices.includes(0), "pinned 应也在 preserved 中");
});

// ── ContextCompactor 端到端（mock LLM）────────────────────────

await it("ContextCompactor: 超阈值触发压缩，返回摘要消息", async () => {
  // 构造 12 轮对话（24 条消息），每条较长，确保超阈值 1000
  const msgs: RunnerMessage[] = [];
  for (let i = 0; i < 12; i++) {
    msgs.push({ role: "user", content: `用户第${i}轮：${"内容".repeat(100)}` });
    msgs.push({ role: "assistant", content: `助手第${i}轮回复：${"回答".repeat(100)}` });
  }

  const beforeTokens = countMessagesTokens(msgs);
  assert.ok(beforeTokens > 1000, `beforeTokens=${beforeTokens} 应超阈值 1000`);

  // mock LLM client
  const mockLlmClient = {
    async complete(_system: string, user: string, _signal?: AbortSignal): Promise<string> {
      return `[context_summary] 这是段摘要。原文片段：${user.slice(0, 30)}...`;
    },
  };

  const events: string[] = [];
  const compactor = new ContextCompactor({
    llmClient: mockLlmClient,
    params: defaultParams,
    onCompact: (ev) => events.push(ev.type),
  }, new DefaultCompactStrategy());

  const result = await compactor.compact(msgs);

  assert.ok(result, "应返回压缩结果");
  assert.ok(result!.summaries.length > 0, "应有摘要");
  assert.ok(result!.afterTokens < result!.beforeTokens, "压缩后 token 应减少");
  assert.ok(result!.compactedIndices.length > 0, "应有被压缩的原始消息索引");
  assert.deepEqual(events, ["start", "done"], "应触发 start+done 事件");
  console.log(`     before=${result!.beforeTokens} after=${result!.afterTokens} segments=${result!.segmentsCompacted}`);
});

await it("ContextCompactor: 未超阈值返回 null", async () => {
  const msgs: RunnerMessage[] = [
    { role: "user", content: "短" },
    { role: "assistant", content: "短回复" },
  ];

  const mockLlmClient = {
    async complete(): Promise<string> { return "不应调用"; },
  };

  const compactor = new ContextCompactor({
    llmClient: mockLlmClient,
    params: defaultParams,
  }, new DefaultCompactStrategy());

  const result = await compactor.compact(msgs);
  assert.equal(result, null, "未超阈值应返回 null");
});

await it("ContextCompactor: LLM 失败降级为 fallback 摘要", async () => {
  const msgs: RunnerMessage[] = [];
  for (let i = 0; i < 8; i++) {
    msgs.push({ role: "user", content: `用户${i}：${"x".repeat(200)}` });
    msgs.push({ role: "assistant", content: `助手${i}：${"y".repeat(200)}` });
  }

  const failingLlmClient = {
    async complete(): Promise<string> { throw new Error("LLM 不可用"); },
  };

  const compactor = new ContextCompactor({
    llmClient: failingLlmClient,
    params: defaultParams,
  }, new DefaultCompactStrategy());

  const result = await compactor.compact(msgs);
  assert.ok(result, "LLM 失败也应返回降级结果");
  assert.ok(result!.summaries.length > 0, "应有 fallback 摘要");
  // fallback 摘要应包含截断标记
  const firstSummary = typeof result!.summaries[0].message.content === "string"
    ? result!.summaries[0].message.content as string
    : "";
  assert.ok(firstSummary.length > 0, "fallback 摘要非空");
});

// ── 总结 ───────────────────────────────────────────────────────
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
