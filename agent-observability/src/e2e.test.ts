/**
 * DefaultObservabilityStore + stats + orchestration-bridge 端到端测试（node:test）。
 * 全离线：emit 多 kind → query 关联链 → export JSONL（脱敏兜底）→ getCostSummary → retention。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DefaultObservabilityStore, createAgentEvent } from "./default-store.js";
import { orchestrationEventToAgentEvent } from "./orchestration-bridge.js";
import { getCostSummary } from "./stats.js";

function newStore(options: ConstructorParameters<typeof DefaultObservabilityStore>[0] = {}) {
  const dir = mkdtempSync(join(tmpdir(), "obs-e2e-"));
  const store = new DefaultObservabilityStore({ dbPath: join(dir, "events.sqlite"), ...options });
  return { store, dir };
}

test("e2e：emit 多 kind → query 关联链 → export", async () => {
  const { store, dir } = newStore();
  const base = { sessionId: "s1", taskId: "t1" };
  await store.emit(createAgentEvent({ kind: "task.started", correlation: base, payload: { task: "fix bug" } }));
  await store.emit(createAgentEvent({ kind: "model.response", correlation: base, payload: { cost: { inputTokens: 100, outputTokens: 50, model: "m1", provider: "p1" } } }));
  await store.emit(createAgentEvent({ kind: "tool.result", correlation: base, payload: { durationMs: 12, success: true } }));
  await store.emit(createAgentEvent({ kind: "log.entry", correlation: { sessionId: "s1" }, payload: { level: "warn", component: "X", message: "boom" } }));

  assert.equal((await store.query({ correlation: { taskId: "t1" } })).length, 3);
  assert.equal((await store.query({ kinds: ["log.entry"] })).length, 1);

  const file = await store.export({ correlation: { sessionId: "s1" } });
  const lines = readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 4);
  for (const line of lines) JSON.parse(line);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("emit 时脱敏落盘 + export 复检兜底", async () => {
  const redact = (text: string) => text.replaceAll("sk-supersecret123", "[REDACTED]");
  const { store, dir } = newStore({ redact });
  await store.emit(createAgentEvent({ kind: "log.entry", payload: { message: "used sk-supersecret123 here" } }));
  const [ev] = await store.query({ kinds: ["log.entry"] });
  assert.equal((ev.payload as { message: string }).message, "used [REDACTED] here");
  // export 兜底（数据已脱敏，二次替换 no-op）
  const file = await store.export({});
  assert.ok(!readFileSync(file, "utf8").includes("sk-supersecret123"));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("未注入 redact 原样存储", async () => {
  const { store, dir } = newStore();
  await store.emit(createAgentEvent({ kind: "log.entry", payload: { message: "sk-anything" } }));
  const [ev] = await store.query({});
  assert.equal((ev.payload as { message: string }).message, "sk-anything");
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("默认不清理；retentionDays 初始化生效；prune 显式触发", async () => {
  // 默认不清理
  {
    const { store, dir } = newStore();
    await store.emit(createAgentEvent({ kind: "tool.call", at: "2020-01-01T00:00:00.000Z", payload: {} }));
    assert.equal((await store.query({})).length, 1);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
  // retentionDays 初始化 prune
  {
    const { store, dir } = newStore({ retentionDays: 90 });
    await store.emit(createAgentEvent({ kind: "tool.call", at: "2020-01-01T00:00:00.000Z", payload: {} }));
    store.close();
    const store2 = new DefaultObservabilityStore({ dbPath: join(dir, "events.sqlite"), retentionDays: 90 });
    assert.equal((await store2.query({})).length, 0);
    store2.close();
    rmSync(dir, { recursive: true, force: true });
  }
  // prune 显式触发
  {
    const { store, dir } = newStore();
    await store.emit(createAgentEvent({ kind: "tool.call", at: "2020-01-01T00:00:00.000Z", payload: {} }));
    assert.equal(await store.prune(30), 1);
    assert.equal((await store.query({})).length, 0);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("getCostSummary 按模型/提供方分组，costUsd 缺省按 0", async () => {
  const { store, dir } = newStore();
  const cost = (model: string, provider: string, inputTokens: number, outputTokens: number, costUsd?: number) =>
    createAgentEvent({ kind: "model.response", payload: { cost: { model, provider, inputTokens, outputTokens, costUsd } } });
  await store.emit(cost("mA", "pA", 100, 50, 0.01));
  await store.emit(cost("mA", "pA", 100, 50));
  await store.emit(cost("mB", "pB", 200, 100, 0.02));
  const summary = await getCostSummary(store);
  assert.equal(summary.byModel.mA.inputTokens, 200);
  assert.equal(summary.byModel.mA.outputTokens, 100);
  assert.equal(summary.byModel.mA.costUsd, 0.01); // 缺省按 0
  assert.equal(summary.byModel.mB.costUsd, 0.02);
  assert.equal(summary.byProvider.pB.inputTokens, 200);
  assert.equal(summary.totalInputTokens, 400);
  assert.equal(summary.totalOutputTokens, 200);
  assert.ok(Math.abs(summary.totalCostUsd - 0.03) < 1e-9);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("编排桥接映射矩阵 + progress 丢弃", () => {
  // delegate
  const d = orchestrationEventToAgentEvent({ type: "delegate_start", role: "coder", task: "x", depth: 2 }, { parentTaskId: "root" });
  assert.equal(d!.kind, "task.started");
  assert.equal(d!.correlation.role, "coder");
  assert.equal(d!.correlation.depth, "2");
  assert.equal(d!.correlation.parentTaskId, "root");
  // handoff 方向
  const h = orchestrationEventToAgentEvent({ type: "handoff_end", from: "a", to: "b", summary: "done", artifacts: [], depth: 1 });
  assert.equal(h!.kind, "task.status");
  assert.equal(h!.correlation.handoffFrom, "a");
  assert.equal(h!.correlation.handoffTo, "b");
  // pipeline / parallel 标记
  assert.equal(orchestrationEventToAgentEvent({ type: "pipeline_start", steps: [], depth: 0 })!.correlation.orchestration, "pipeline");
  assert.equal(orchestrationEventToAgentEvent({ type: "parallel_end", results: [], finalArtifacts: [], totalDurationMs: 1, success: true, depth: 0 })!.correlation.orchestration, "parallel");
  // progress 丢弃
  assert.equal(orchestrationEventToAgentEvent({ type: "delegate_progress", role: "r", toolsCompleted: 1, currentTool: "t", depth: 1 }), null);
  // 未知类型丢弃
  assert.equal(orchestrationEventToAgentEvent({ type: "unknown" }), null);
});

test("createAgentEvent 补 eventId/at 默认值", () => {
  const ev = createAgentEvent({ kind: "tool.call", payload: {} });
  assert.ok(ev.eventId.length > 0);
  assert.ok(!Number.isNaN(Date.parse(ev.at)));
});
