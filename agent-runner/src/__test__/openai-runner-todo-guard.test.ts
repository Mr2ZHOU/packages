/**
 * OpenAiRunner todo-guard 单元测试。
 *
 * 验证：模型在第一轮返回空 toolCalls（放弃文本）且 getPendingTodos 返回有
 * pending 项时，finalText 追加 [todo-guard] 警告，并打 result_exit_reason
 * TMO 日志（looksLikeGiveUp=true）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { RunnerMessage, RunnerTool, RunnerCallbacks, RunnerTodoItem } from "@zero/agent-types";
import { OpenAiRunner } from "../openai-runner.js";

// ── mock stream：模拟 OpenAI SDK 的 chunk 流 ──
type Chunk = {
  choices: Array<{
    delta: { content?: string; tool_calls?: unknown[] };
    finish_reason?: string | null;
  }>;
};

function makeMockStream(chunks: Chunk[]): AsyncIterable<Chunk> {
  return {
    [Symbol.asyncIterator]() {
      let i = 0;
      return {
        next: async () => {
          if (i < chunks.length) return { value: chunks[i++]!, done: false };
          return { value: undefined, done: true };
        },
      };
    },
  };
}

// ── 收集 _tmo 日志 ──
const tmoLogs: Array<Record<string, unknown>> = [];
let origLog = console.log;

const messages: RunnerMessage[] = [{ role: "user", content: "完成任务" }];
const tools: RunnerTool[] = [];
const callbacks: RunnerCallbacks = {
  onToken: () => undefined,
  onToolCall: () => undefined,
  onToolResult: () => undefined,
};

let currentMockChunks: Chunk[] = [];
const runner = new OpenAiRunner("http://localhost:11434/v1", "test-model");
const mockClient = {
  baseURL: "http://localhost:11434/v1",
  chat: {
    completions: {
      create: async () => makeMockStream(currentMockChunks),
    },
  },
};
(runner as unknown as { client: unknown }).client = mockClient;

beforeEach(() => {
  tmoLogs.length = 0;
  origLog = console.log;
  console.log = (...args: unknown[]) => {
    const s = args[0] as string;
    if (typeof s === "string" && s.includes('"_tmo":true')) {
      try { tmoLogs.push(JSON.parse(s)); } catch { /* ignore */ }
    }
  };
});

afterEach(() => {
  console.log = origLog;
});

describe("OpenAiRunner todo-guard", () => {
  it("模型放弃时有 pending todo -> 追加警告", async () => {
    const pendingTodos: RunnerTodoItem[] = [
      { id: "1", content: "读文件", status: "completed" },
      { id: "2", content: "写文件", status: "in_progress" },
      { id: "3", content: "跑测试", status: "pending" },
    ];

    currentMockChunks = [
      { choices: [{ delta: { content: "我尝试了但写文件失败，建议你" }, finish_reason: null }] },
      { choices: [{ delta: { content: "手动处理" }, finish_reason: "stop" }] },
    ];

    const result = await runner.run({
      system: "system",
      messages,
      tools,
      callbacks,
      maxRounds: 5,
      maxContextTokens: 99999,
      getPendingTodos: () => pendingTodos,
    });

    assert.ok(result !== undefined);
    assert.ok(result.finalText.includes("我尝试了但写文件失败"));
    assert.ok(result.finalText.includes("[todo-guard]"));
    assert.ok(result.finalText.includes("仍有 2 项未完成"));
    assert.ok(result.finalText.includes("写文件"));
    assert.ok(result.finalText.includes("跑测试"));

    const tmoLog = tmoLogs.find((l) => l.phase === "openai_result_exit_reason");
    assert.ok(tmoLog !== undefined);
    if (tmoLog) {
      assert.equal(tmoLog.looksLikeGiveUp, true);
      assert.equal(tmoLog.pendingTodosAtExit, 2);
      assert.equal(tmoLog.completedTodos, 1);
      assert.equal(tmoLog.totalTodos, 3);
      assert.equal(tmoLog.recordedToolCalls, 0);
      assert.equal(tmoLog.finishReason, "stop");
    }
  });

  it("todo 全完成时无警告", async () => {
    const completedTodos: RunnerTodoItem[] = [
      { id: "1", content: "读文件", status: "completed" },
      { id: "2", content: "写文件", status: "completed" },
    ];
    currentMockChunks = [
      { choices: [{ delta: { content: "全部完成" }, finish_reason: "stop" }] },
    ];

    const result = await runner.run({
      system: "system",
      messages,
      tools,
      callbacks,
      maxRounds: 5,
      maxContextTokens: 99999,
      getPendingTodos: () => completedTodos,
    });

    assert.equal(result.finalText.includes("[todo-guard]"), false);
    const tmoLog = tmoLogs.find((l) => l.phase === "openai_result_exit_reason");
    assert.ok(tmoLog !== undefined);
    assert.equal(tmoLog?.looksLikeGiveUp, false);
    assert.equal(tmoLog?.pendingTodosAtExit, 0);
  });

  it("无 todo（空列表）时无警告", async () => {
    currentMockChunks = [
      { choices: [{ delta: { content: "全部完成" }, finish_reason: "stop" }] },
    ];

    const result = await runner.run({
      system: "system",
      messages,
      tools,
      callbacks,
      maxRounds: 5,
      maxContextTokens: 99999,
      getPendingTodos: () => [],
    });

    assert.equal(result.finalText.includes("[todo-guard]"), false);
    const tmoLog = tmoLogs.find((l) => l.phase === "openai_result_exit_reason");
    assert.ok(tmoLog !== undefined);
    assert.equal(tmoLog?.looksLikeGiveUp, false);
  });

  it("未注入 getPendingTodos 时无警告不报错", async () => {
    currentMockChunks = [
      { choices: [{ delta: { content: "我尝试了但写文件失败，建议你" }, finish_reason: null }] },
      { choices: [{ delta: { content: "手动处理" }, finish_reason: "stop" }] },
    ];

    const result = await runner.run({
      system: "system",
      messages,
      tools,
      callbacks,
      maxRounds: 5,
      maxContextTokens: 99999,
    });

    assert.ok(result !== undefined);
    assert.equal(result.finalText.includes("[todo-guard]"), false);
    const tmoLog = tmoLogs.find((l) => l.phase === "openai_result_exit_reason");
    assert.ok(tmoLog !== undefined);
    assert.equal(tmoLog?.pendingTodosAtExit, 0);
    assert.equal(tmoLog?.looksLikeGiveUp, false);
  });
});
