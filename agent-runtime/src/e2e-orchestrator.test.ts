/**
 * 真实 TaskRunner（包装 orchestrator.runRole）端到端验证
 * （agent-runtime-impl tasks 6.2 / platform-integration-gaps 联合验证）。
 *
 * 走通：submit → pause（round 边界挂起）→ resume（从 checkpoint 恢复）→ complete。
 * runner 侧用「可编程 fake AgentRunner」模拟 LLM 的 round 推进——真实 LLM 调用
 * 需要网关凭据（GATEWAY_KEY），此处验证的是 runtime ↔ orchestrator 的对接面：
 * TaskRunner 包装层、checkpoint 保存/恢复、pause/resume 状态机。
 *
 * 运行：node --test dist/e2e-orchestrator.test.js（构建后）
 */

import { test, describe, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DefaultAgentHost } from "./host.js";
import { FileTaskStore } from "./file-store.js";
import type { TaskRunner, TaskRunContext, TaskRunResult } from "./store.js";
import type { TaskDescriptor, TaskStatus } from "./index.js";
import type { AgentRunner, RunOptions, RunnerResult, RunnerMessage } from "@zero/agent-types";
import { Orchestrator } from "@zero/agent-orchestrator";
import { NoopTeamLog } from "@zero/agent-orchestrator";

// ─────────────────────────────────────────────────────────────
// 测试夹具：可编程 fake AgentRunner（模拟 LLM round 推进）
// ─────────────────────────────────────────────────────────────

/**
 * 模拟一个「需要 N 轮工具调用后完成」的 LLM：
 * - 每轮产生一条 assistant 消息（round N output）
 * - 从 snapshot.messages 恢复（OpenAI 轨语义：working 数组即完整状态）
 * - 收到 abort 信号时抛 TaskPausedError（runner 契约：round 边界退出）
 */
function makeFakeLlmRunner(totalRounds: number): { runner: AgentRunner; rounds: number[] } {
  const rounds: number[] = [];
  const runner: AgentRunner = {
    name: "fake-llm",
    async run(opts: RunOptions): Promise<RunnerResult> {
      // 恢复语义：起始 round 经 opts.__resumeFrom 传递（RunOptions 兼容期
      // 索引签名；不用共享闭包——同一 runner 实例可能被并发 run() 调用，
      // 闭包变量会竞争写入导致跨测试状态泄漏）
      const startRound = (opts as unknown as { __resumeFrom?: number }).__resumeFrom ?? 0;
      for (let round = startRound; round < totalRounds; round++) {
        if (opts.signal?.aborted) {
          throw Object.assign(new Error("paused"), { name: "TaskPausedError" });
        }
        rounds.push(round);
        opts.messages.push({ role: "assistant", content: `round ${round} output` } as RunnerMessage);
        // round 边界：通知 runtime 保存检查点（runner 必须 await——pause 挂起点）
        if (opts.onRoundEnd) {
          await opts.onRoundEnd({ round, messages: [...opts.messages] });
        }
      }
      return { finalText: `done after ${totalRounds} rounds`, toolCalls: [] };
    },
  };
  return { runner, rounds };
}

/**
 * 真实 TaskRunner 包装层（宿主装配形态，对齐 agent-runtime-impl design 决策 4）：
 * 把 orchestrator.runRole（或裸 runner.run）包装成 TaskRunner。
 * 此处直接包装 fake AgentRunner——orchestrator.runRole 的入参形态与
 * runner.run 一致（RunOptions），包装层逻辑相同。
 */
function makeOrchestratorTaskRunner(runner: AgentRunner): TaskRunner {
  return {
    async run(task: TaskDescriptor, ctx: TaskRunContext): Promise<TaskRunResult> {
      const messages: RunnerMessage[] = ctx.snapshot?.messages
        ? [...ctx.snapshot.messages]
        : [{ role: "user", content: task.prompt }];
      // 恢复推算：TaskSnapshot.roundIndex 是权威的 round 游标（OpenAI 轨语义），
      // 经 opts.__resumeFrom 传递（RunOptions 兼容期索引签名承载）
      const runOpts = {
        system: "test system",
        messages,
        tools: [],
        callbacks: { onToken: () => {}, onToolCall: () => {}, onToolResult: () => {} },
        maxRounds: 20,
        maxContextTokens: Number.MAX_SAFE_INTEGER,
        signal: ctx.signal,
        onRoundEnd: async (info: { round: number; messages: RunnerMessage[] }) => {
          await ctx.onRoundEnd(info);
        },
        __resumeFrom: ctx.snapshot?.roundIndex ?? 0,
      } as RunOptions;
      try {
        const result = await runner.run(runOpts);
        return { finalText: result.finalText, toolCalls: result.toolCalls.length };
      } catch (err) {
        // pause 语义：TaskPausedError 原样上抛（host 捕获后迁移 paused）
        throw err;
      }
    },
  };
}

function makeDescriptor(id: string): TaskDescriptor {
  return {
    taskId: id,
    sessionId: "sess-e2e",
    role: "worker",
    prompt: "do 5 rounds of work",
    createdAt: new Date().toISOString(),
  };
}

// ─────────────────────────────────────────────────────────────
// 端到端：submit → pause → resume → complete
// ─────────────────────────────────────────────────────────────

describe("real TaskRunner (orchestrator.runRole wrapper) e2e", () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "runtime-e2e-"));
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("submit → pause at round boundary → resume → complete", async () => {
    const store = new FileTaskStore({ rootDir: join(dir, "t1") });
    const { runner } = makeFakeLlmRunner(5);
    const taskRunner = makeOrchestratorTaskRunner(runner);
    const host = new DefaultAgentHost({ runner: taskRunner, store });

    const statusLog: string[] = [];
    const handle = await host.submit(makeDescriptor("task-e2e-1"));
    handle.subscribe({ onStatusChange: (s) => statusLog.push(s) });

    // 等 2 个 round 边界后 pause
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        const cps = handle.status;
        void cps;
        if (roundsDone >= 2) {
          clearInterval(check);
          resolve();
        }
      }, 5);
      var roundsDone = 0;
      handle.subscribe({ onCheckpoint: () => { roundsDone++; } });
    });
    await handle.pause("user requested");

    assert.equal(handle.status, "paused", "task paused at round boundary");
    const checkpointsAfterPause = await handle.checkpoints();
    assert.ok(checkpointsAfterPause.length >= 2, `checkpoints saved before pause (${checkpointsAfterPause.length})`);

    // resume：从最新 checkpoint 恢复，跑完剩余 round
    await handle.resume();
    // fake runner 无 IO，可能在 host.resume() 返回前就跑完全部 round
    // （resume 内部 transition(running) 的 await saveTask 让出事件循环，
    // execute 同步推进）——status 为 running 或 completed 均合法
    const statusAfterResume = handle.status as TaskStatus;
    assert.ok(statusAfterResume === "running" || statusAfterResume === "completed",
      `task running or completed after resume (got ${statusAfterResume})`);

    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (handle.status === "completed" || handle.status === "failed") {
          clearInterval(check);
          resolve();
        }
      }, 5);
    });

    assert.equal(handle.status, "completed", "task completed after resume");
    assert.ok(statusLog.includes("paused") && statusLog.includes("running") && statusLog.includes("completed"),
      `status transitions logged: ${statusLog.join(" → ")}`);

    // 检查点链完整：pause 前的 + resume 后新增的，序号单调递增
    const checkpoints = await handle.checkpoints();
    assert.ok(checkpoints.length >= 5, `full checkpoint chain (${checkpoints.length})`);
    assert.ok(checkpoints.every((c, i) => i === 0 || c.sequence > checkpoints[i - 1]!.sequence), "sequences monotonic");
  });

  test("pause → resume across host instances (store-bound recovery)", async () => {
    // 进程重启语义：新 host 绑定同一 store，从 checkpoint 恢复
    const store = new FileTaskStore({ rootDir: join(dir, "t2") });
    const { runner } = makeFakeLlmRunner(4);
    const taskRunner = makeOrchestratorTaskRunner(runner);
    const host1 = new DefaultAgentHost({ runner: taskRunner, store });

    const handle1 = await host1.submit(makeDescriptor("task-e2e-2"));
    await new Promise<void>((resolve) => {
      let cps = 0;
      handle1.subscribe({ onCheckpoint: () => { cps++; if (cps >= 2) resolve(); } });
    });
    await handle1.pause();
    assert.equal(handle1.status, "paused");

    // 新 host（模拟重启）：先 list（从 store 加载任务记录）再 resume——
    // 契约语义：resume 要求任务记录在 host 内存中（list 是跨进程加载入口）
    const host2 = new DefaultAgentHost({ runner: taskRunner, store });
    const handles = await host2.list("sess-e2e");
    assert.ok(handles.some((h) => h.descriptor.taskId === "task-e2e-2"), "new host lists task from store");
    const handle2 = await host2.resume("task-e2e-2");
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (handle2.status === "completed" || handle2.status === "failed") {
          clearInterval(check);
          resolve();
        }
      }, 5);
    });
    assert.equal(handle2.status, "completed", "recovered across host instances");
  });
});
