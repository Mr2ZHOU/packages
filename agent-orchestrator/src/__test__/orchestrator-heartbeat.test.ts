/**
 * Orchestrator 30s 事件心跳单测（P2）。
 *
 * - 顶层直跑（depth=0）在 runner 长静默期（如长工具执行 / LLM 无响应）
 *   也必须周期性触发 `__heartbeat` 钩子（旧实现有 depth>0 限制）。
 * - 子 agent 层级（depth>0）保留既有行为：`__heartbeat` + `__delegateProgress ("(waiting)")`。
 */
import { describe, it, expect, vi } from "vitest";
import type { OrchestratorRole } from "../role-contract.js";
import type { AgentRunner, RunOptions, RunnerResult } from "@zero/agent-types";
import { Orchestrator } from "../orchestrator.js";
import { NoopTeamLog } from "../team-log.js";

const ROLE: OrchestratorRole = {
  name: "ceo",
  displayName: "CEO",
  description: "总控",
  persona: "ceo persona",
  tools: [],
  skills: [],
  rules: [],
  commands: [],
  canDelegate: true,
  canBeDelegated: false,
  canHandoff: [],
  canAskUser: false,
  order: 1,
  builtin: true,
};

/** 挂起的 FakeRunner：run() 永不返回，直到测试手动 resolve（模拟长静默期） */
function makeHangingRunner(): { runner: AgentRunner; finish: (r: RunnerResult) => void } {
  let finish!: (r: RunnerResult) => void;
  const gate = new Promise<RunnerResult>((resolve) => {
    finish = resolve;
  });
  const runner: AgentRunner = {
    name: "fake",
    run: async (_opts: RunOptions): Promise<RunnerResult> => gate,
  };
  return { runner, finish };
}

function makeOrchestrator(runner: AgentRunner): Orchestrator {
  return new Orchestrator({
    registry: {
      getAgent: () => ROLE,
      getAllAgents: () => [ROLE],
    },
    teamLog: new NoopTeamLog(),
    defaultMaxRounds: 5,
    runnerFactory: () => runner,
    buildToolMap: () => new Map(),
  });
}

const DONE: RunnerResult = { finalText: "done", toolCalls: [], artifacts: [], durationMs: 1 };

describe("Orchestrator heartbeat (30s, all depths)", () => {
  it("fires __heartbeat at depth 0 during long runner silence", async () => {
    vi.useFakeTimers();
    try {
      const { runner, finish } = makeHangingRunner();
      const heartbeats: Array<[string, number]> = [];
      const delegateProgress: unknown[][] = [];
      const callbacks = {
        onToken: () => undefined,
        onToolCall: () => undefined,
        onToolResult: () => undefined,
        __heartbeat: (role: string, depth: number) => heartbeats.push([role, depth]),
        __delegateProgress: (...args: unknown[]) => delegateProgress.push(args),
      };

      const p = makeOrchestrator(runner).runRole({
        role: ROLE,
        prompt: "long top-level run",
        callbacks,
        depth: 0,
        chain: [],
      });
      await vi.advanceTimersByTimeAsync(0);

      // 65s 静默 -> 30s 间隔的心跳应触发 2 次；顶层不发 delegate_progress
      await vi.advanceTimersByTimeAsync(65_000);
      expect(heartbeats.length).toBe(2);
      expect(heartbeats[0]).toEqual(["ceo", 0]);
      expect(heartbeats[1]).toEqual(["ceo", 0]);
      expect(delegateProgress.length).toBe(0);

      finish(DONE);
      const result = await p;
      expect(result.finalText).toBe("done");
      // runner 结束后心跳计时器必须清理，不再触发
      const before = heartbeats.length;
      await vi.advanceTimersByTimeAsync(35_000);
      expect(heartbeats.length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps legacy depth>0 behaviour: __heartbeat plus delegate_progress (waiting)", async () => {
    vi.useFakeTimers();
    try {
      const { runner, finish } = makeHangingRunner();
      const heartbeats: Array<[string, number]> = [];
      const delegateProgress: unknown[][] = [];
      const callbacks = {
        onToken: () => undefined,
        onToolCall: () => undefined,
        onToolResult: () => undefined,
        __heartbeat: (role: string, depth: number) => heartbeats.push([role, depth]),
        __delegateProgress: (...args: unknown[]) => delegateProgress.push(args),
      };

      const p = makeOrchestrator(runner).runRole({
        role: ROLE,
        prompt: "sub-agent long run",
        callbacks,
        depth: 1,
        chain: ["ceo"],
      });
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(31_000);
      expect(heartbeats.length).toBe(1);
      expect(heartbeats[0]).toEqual(["ceo", 1]);
      // 子层级保留既有 delegate_progress "(waiting)" 行为
      expect(delegateProgress.length).toBe(1);
      expect(delegateProgress[0]).toEqual(["ceo", 0, "(waiting)"]);

      finish(DONE);
      await p;
    } finally {
      vi.useRealTimers();
    }
  });
});
