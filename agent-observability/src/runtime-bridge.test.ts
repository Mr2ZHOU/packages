// runtimeEventToAgentEvent 单测（platform-integration-gaps tasks 3.3）—
// 四 kind 桥接保形 + 宿主装配示例（eventSink → 桥接 → emit → query）。
// 运行：node dist/runtime-bridge.test.js（构建后）
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeEventToAgentEvent } from "./runtime-bridge.js";
import { DefaultObservabilityStore } from "./default-store.js";
import type { RuntimeEventLike } from "./runtime-bridge.js";

let passed = 0;
function ok(cond: unknown, msg: string): void {
  assert.ok(cond, msg);
  passed++;
  console.log(`  ✓ ${msg}`);
}

function makeEvent(kind: RuntimeEventLike["kind"], payload: unknown): RuntimeEventLike {
  return {
    eventId: `evt-${Math.random().toString(36).slice(2, 8)}`,
    kind,
    at: new Date().toISOString(),
    correlation: { taskId: "task-1", sessionId: "sess-1" },
    payload,
  };
}

// ── 1. 四 kind 桥接保形 ──
{
  for (const kind of ["task.started", "task.status", "checkpoint.saved", "artifact.created"] as const) {
    const ev = makeEvent(kind, { from: "queued", to: "running" });
    const agent = runtimeEventToAgentEvent(ev);
    ok(agent.kind === kind, `kind ${kind} maps directly`);
    ok(agent.correlation.taskId === "task-1" && agent.correlation.sessionId === "sess-1", `correlation preserved for ${kind}`);
    ok(JSON.stringify(agent.payload) === JSON.stringify(ev.payload), `payload passthrough for ${kind}`);
    ok(agent.eventId === ev.eventId && agent.at === ev.at, `eventId/at preserved for ${kind}`);
  }
}

// ── 2. base.correlation 补充键（事件键优先）──
{
  const ev = makeEvent("task.status", {});
  const agent = runtimeEventToAgentEvent(ev, { correlation: { requestId: "req-9", taskId: "override" } });
  ok(agent.correlation.requestId === "req-9", "base correlation added");
  ok(agent.correlation.taskId === "task-1", "event correlation wins over base");
}

// ── 3. 宿主装配示例：eventSink → 桥接 → emit → query ──
{
  const dir = mkdtempSync(join(tmpdir(), "obs-bridge-"));
  try {
    const store = new DefaultObservabilityStore({ dbPath: join(dir, "events.sqlite") });
    const events: RuntimeEventLike[] = [
      makeEvent("task.started", { prompt: "do it" }),
      makeEvent("task.status", { from: "queued", to: "running" }),
      makeEvent("checkpoint.saved", { sequence: 1 }),
      makeEvent("task.status", { from: "running", to: "completed" }),
    ];
    // 模拟 DefaultAgentHost eventSink 装配
    const eventSink = async (ev: RuntimeEventLike) => {
      await store.emit(runtimeEventToAgentEvent(ev));
    };
    for (const ev of events) await eventSink(ev);

    const got = await store.query({ kinds: ["task.status"], correlation: { taskId: "task-1" } });
    ok(got.length === 2, `query by taskId + kind filters (got ${got.length})`);
    const all = await store.query({ correlation: { sessionId: "sess-1" } });
    ok(all.length === 4, "query by sessionId returns all runtime events");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log(`ℹ pass ${passed}/${passed} runtime-bridge tests`);
