/**
 * agent-runtime 单元测试 — mock TaskRunner 全生命周期 + FileTaskStore 崩溃安全。
 * 运行：node --test dist/*.test.js（编译后）
 */

import { test, describe, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DefaultAgentHost } from "./host.js";
import { FileTaskStore } from "./file-store.js";
import type { TaskRunner, TaskRunContext, TaskRunResult } from "./store.js";
import type { TaskDescriptor } from "./index.js";

function makeDescriptor(id: string): TaskDescriptor {
  return {
    taskId: id,
    sessionId: "sess-1",
    role: "worker",
    prompt: "do something",
    createdAt: new Date().toISOString(),
  };
}

/** 可编程 mock runner：按脚本模拟 round 边界 */
function makeMockRunner(script: {
  rounds: number;
  failAt?: number;
  hangUntilAbort?: boolean;
}): { runner: TaskRunner; roundSnapshots: Array<{ round: number; messages: unknown[] }> } {
  const roundSnapshots: Array<{ round: number; messages: unknown[] }> = [];
  const runner: TaskRunner = {
    async run(task: TaskDescriptor, ctx: TaskRunContext): Promise<TaskRunResult> {
      const resumed = ctx.snapshot !== undefined;
      const startRound = ctx.snapshot?.roundIndex ?? 0;
      // 恢复运行时跑「剩余轮次」；首次运行跑全部轮次
      const totalRounds = resumed ? startRound + 2 : script.rounds;
      for (let round = startRound; round < totalRounds; round++) {
        if (ctx.signal.aborted) throw Object.assign(new Error("paused"), { name: "TaskPausedError" });
        const messages = [
          { role: "user" as const, content: task.prompt },
          { role: "assistant" as const, content: `round ${round} output` },
        ];
        roundSnapshots.push({ round, messages });
        // 模拟 round 边界：保存检查点（runner 侧调用 ctx.onRoundEnd）
        await ctx.onRoundEnd({ round, messages });
        if (script.failAt !== undefined && round === script.failAt) {
          throw new Error("simulated failure");
        }
      }
      if (script.hangUntilAbort && !resumed) {
        // 模拟长任务：等待 abort，然后按 pause 语义退出
        // 注意：signal 可能已经 aborted（pause 早于到达此处），需先检查
        await new Promise<void>((resolve, reject) => {
          if (ctx.signal.aborted) {
            reject(Object.assign(new Error("paused"), { name: "TaskPausedError" }));
            return;
          }
          ctx.signal.addEventListener("abort", () => {
            reject(Object.assign(new Error("paused"), { name: "TaskPausedError" }));
          }, { once: true });
        });
      }
      return { finalText: `done after ${script.rounds} rounds`, toolCalls: script.rounds };
    },
  };
  return { runner, roundSnapshots };
}

describe("DefaultAgentHost lifecycle", () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "runtime-test-"));
  });

  test("submit → checkpoints → complete", async () => {
    const store = new FileTaskStore({ rootDir: join(dir, "t1") });
    const { runner } = makeMockRunner({ rounds: 3 });
    const host = new DefaultAgentHost({ runner, store });

    const statusLog: Array<[string, string]> = [];
    const handle = await host.submit(makeDescriptor("task-1"));
    handle.subscribe({ onStatusChange: (s) => statusLog.push([handle.descriptor.taskId, s]) });

    // 等待完成
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (handle.status === "completed") { clearInterval(check); resolve(); }
      }, 10);
    });

    assert.equal(handle.status, "completed");
    const checkpoints = await handle.checkpoints();
    assert.equal(checkpoints.length, 3, "one checkpoint per round");
    assert.equal(checkpoints[0]!.sequence, 1);
    assert.equal(checkpoints[2]!.sequence, 3);
    assert.ok(statusLog.some(([, s]) => s === "completed"));
  });

  test("pause → resume with context continuation", async () => {
    const store = new FileTaskStore({ rootDir: join(dir, "t2") });
    const { runner } = makeMockRunner({ rounds: 5, hangUntilAbort: true });
    const host = new DefaultAgentHost({ runner, store });

    const handle = await host.submit(makeDescriptor("task-2"));
    // 等 2 个 round 边界后 pause
    await new Promise((r) => setTimeout(r, 50));
    await handle.pause("user requested");

    assert.equal(handle.status, "paused");
    const checkpoints = await handle.checkpoints();
    assert.ok(checkpoints.length >= 1, "checkpoint saved before pause");

    // resume：从最新检查点继续
    await handle.resume();
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (handle.status === "completed") { clearInterval(check); resolve(); }
      }, 10);
    });
    assert.equal(handle.status, "completed");
  });

  test("cancel from running", async () => {
    const store = new FileTaskStore({ rootDir: join(dir, "t3") });
    const { runner } = makeMockRunner({ rounds: 5, hangUntilAbort: true });
    const host = new DefaultAgentHost({ runner, store });

    const handle = await host.submit(makeDescriptor("task-3"));
    await new Promise((r) => setTimeout(r, 30));
    await handle.cancel("no longer needed");
    assert.equal(handle.status, "cancelled");
  });

  test("resume passes snapshot with prior messages to runner", async () => {
    const store = new FileTaskStore({ rootDir: join(dir, "t8") });
    let capturedSnapshot: unknown = undefined;
    const runner: TaskRunner = {
      async run(task, ctx) {
        if (ctx.snapshot === undefined) {
          // 首次运行：1 轮后 pause
          await ctx.onRoundEnd({ round: 0, messages: [{ role: "user", content: task.prompt }, { role: "assistant", content: "first round result" }] });
          throw Object.assign(new Error("paused"), { name: "TaskPausedError" });
        }
        // 恢复运行：捕获快照供断言
        capturedSnapshot = ctx.snapshot;
        return { finalText: "resumed and completed", toolCalls: 0 };
      },
    };
    const host = new DefaultAgentHost({ runner, store });

    const handle1 = await host.submit(makeDescriptor("task-8"));
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (handle1.status === "paused") { clearInterval(check); resolve(); }
      }, 10);
    });

    const handle2 = await host.resume("task-8");
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (handle2.status === "completed") { clearInterval(check); resolve(); }
      }, 10);
    });

    // 断言：恢复时 runner 收到的快照包含暂停前的对话消息
    assert.ok(capturedSnapshot, "snapshot passed to resumed runner");
    const snap = capturedSnapshot as { messages?: Array<{ content: string }>; roundIndex: number };
    assert.equal(snap.roundIndex, 1);
    assert.ok(snap.messages?.some((m) => m.content === "first round result"), "prior conversation preserved");
  });

  test("runner failure → failed status", async () => {
    const store = new FileTaskStore({ rootDir: join(dir, "t4") });
    const { runner } = makeMockRunner({ rounds: 3, failAt: 1 });
    const host = new DefaultAgentHost({ runner, store });

    const handle = await host.submit(makeDescriptor("task-4"));
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (handle.status === "failed") { clearInterval(check); resolve(); }
      }, 10);
    });
    assert.equal(handle.status, "failed");
  });

  test("events emitted with correlation", async () => {
    const store = new FileTaskStore({ rootDir: join(dir, "t5") });
    const { runner } = makeMockRunner({ rounds: 1 });
    const events: Array<{ kind: string; correlation: Record<string, string> }> = [];
    const host = new DefaultAgentHost({
      runner,
      store,
      eventSink: (e) => { events.push({ kind: e.kind, correlation: e.correlation }); },
    });

    const handle = await host.submit(makeDescriptor("task-5"));
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (handle.status === "completed") { clearInterval(check); resolve(); }
      }, 10);
    });

    const kinds = events.map((e) => e.kind);
    assert.ok(kinds.includes("task.started"));
    assert.ok(kinds.includes("task.status"));
    assert.ok(kinds.includes("checkpoint.saved"));
    for (const e of events) {
      assert.equal(e.correlation.taskId, "task-5");
      assert.equal(e.correlation.sessionId, "sess-1");
    }
  });

  test("illegal transition rejected", async () => {
    const store = new FileTaskStore({ rootDir: join(dir, "t6") });
    const { runner } = makeMockRunner({ rounds: 1 });
    const host = new DefaultAgentHost({ runner, store });

    const handle = await host.submit(makeDescriptor("task-6"));
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (handle.status === "completed") { clearInterval(check); resolve(); }
      }, 10);
    });
    // completed 状态不能 pause
    await assert.rejects(() => handle.pause(), /cannot pause/);
  });

  test("cross-host resume (process restart simulation)", async () => {
    const root = join(dir, "t7");
    const store1 = new FileTaskStore({ rootDir: root });
    const { runner: runner1 } = makeMockRunner({ rounds: 5, hangUntilAbort: true });
    const host1 = new DefaultAgentHost({ runner: runner1, store: store1 });

    const handle1 = await host1.submit(makeDescriptor("task-7"));
    await new Promise((r) => setTimeout(r, 50));
    await handle1.pause("simulated restart");
    assert.equal(handle1.status, "paused");

    // 模拟进程重启：新 host + 同 store，从 store 加载任务并 resume
    const store2 = new FileTaskStore({ rootDir: root });
    const { runner: runner2 } = makeMockRunner({ rounds: 5 });
    const host2 = new DefaultAgentHost({ runner: runner2, store: store2 });

    // 新 host 通过 list 从 store 恢复任务记录
    const tasks = await host2.list("sess-1");
    const found = tasks.find((t) => t.descriptor.taskId === "task-7");
    assert.ok(found, "task loaded from store in new host");
    assert.equal(found.status, "paused");

    // resume（新 host 上从最新 checkpoint 恢复）
    const loaded = await store2.latestCheckpoint("task-7");
    assert.ok(loaded, "checkpoint persisted across restart");
    const handle2 = await host2.resume("task-7");
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (handle2.status === "completed") { clearInterval(check); resolve(); }
      }, 10);
    });
    assert.equal(handle2.status, "completed");
  });


  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("FileTaskStore atomicity", () => {
  test("no partial files after simulated crash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-atomic-"));
    try {
      const store = new FileTaskStore({ rootDir: join(dir, "store") });
      const desc = makeDescriptor("atomic-1");
      await store.saveTask({ descriptor: desc, status: "running", latestSequence: 0 });
      await store.saveCheckpoint(
        { taskId: "atomic-1", sequence: 1, snapshot: { version: 1 }, createdAt: new Date().toISOString() },
        { version: 1, roundIndex: 1, messages: [{ role: "user", content: "x" }], artifacts: [] },
      );

      // 目录中不应有 .tmp 残留（原子写完成后 rename 掉）
      const taskDir = join(dir, "store", "atomic-1");
      const files = readdirSync(join(taskDir, "checkpoints"));
      assert.equal(files.length, 1);
      assert.ok(!files.some((f) => f.includes(".tmp")));

      // 数据完整可读
      const loaded = await store.loadCheckpoint("atomic-1", 1);
      assert.ok(loaded);
      assert.equal(loaded.snapshot.roundIndex, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("checkpoint sequence monotonic via filename ordering", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-seq-"));
    try {
      const store = new FileTaskStore({ rootDir: join(dir, "store") });
      for (let seq = 1; seq <= 12; seq++) {
        await store.saveCheckpoint(
          { taskId: "seq-test", sequence: seq, snapshot: { version: 1 }, createdAt: new Date().toISOString() },
          { version: 1, roundIndex: seq, artifacts: [] },
        );
      }
      const all = await store.listCheckpoints("seq-test");
      assert.equal(all.length, 12);
      // 序列号严格递增（padStart 文件名排序保证跨位数正确）
      for (let i = 1; i < all.length; i++) {
        assert.ok(all[i]!.sequence > all[i - 1]!.sequence);
      }
      const latest = await store.latestCheckpoint("seq-test");
      assert.equal(latest?.checkpoint.sequence, 12);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("custom store injection is honored", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-custom-"));
    try {
      // 内存 store：验证宿主走注入的 store 而非默认文件后端
      const calls: string[] = [];
      const memStore: import("./store.js").TaskStore = {
        async saveTask(task) { calls.push(`saveTask:${task.descriptor.taskId}`); },
        async loadTask(taskId) { calls.push(`loadTask:${taskId}`); return null; },
        async listTaskIds() { calls.push("listTaskIds"); return []; },
        async saveCheckpoint(cp) { calls.push(`saveCheckpoint:${cp.sequence}`); },
        async loadCheckpoint() { calls.push("loadCheckpoint"); return null; },
        async listCheckpoints() { calls.push("listCheckpoints"); return []; },
        async latestCheckpoint() { calls.push("latestCheckpoint"); return null; },
        async saveArtifact(a) { calls.push(`saveArtifact:${a.artifactId}`); },
        async listArtifacts() { calls.push("listArtifacts"); return []; },
      };
      const { runner } = makeMockRunner({ rounds: 1 });
      const host = new DefaultAgentHost({ runner, store: memStore });
      const handle = await host.submit(makeDescriptor("custom-1"));
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (handle.status === "completed") { clearInterval(check); resolve(); }
        }, 10);
      });
      assert.ok(calls.some((c) => c.startsWith("saveTask:")));
      assert.ok(calls.some((c) => c.startsWith("saveCheckpoint:")));
      assert.ok(!existsSync(join(dir, "anything")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
