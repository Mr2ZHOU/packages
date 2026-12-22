/**
 * Orchestrator policy 透传单测（platform-integration-gaps tasks 1.3）。
 *
 * - 注入 deny 引擎：runner.run 收到的 RunOptions.policy === 注入实例
 * - 未注入：RunOptions 上无 policy 字段（零回归）
 * - delegate 子任务同样透传（子调度经 runRole 递归，同一 policy 生效）
 *
 * 运行：node dist/__test__/orchestrator-policy.test.mjs（构建后）
 */
import { strict as assert } from "node:assert";
import type { OrchestratorRole } from "../role-contract.js";
import type { AgentRunner, RunOptions, RunnerResult } from "@zero/agent-types";
import type { PolicyEngine, PolicyResult } from "@zero/agent-security";
import { Orchestrator } from "../orchestrator.js";
import { NoopTeamLog } from "../team-log.js";

let passed = 0;
function ok(cond: unknown, msg: string): void {
  assert.ok(cond, msg);
  passed++;
  console.log(`  ✓ ${msg}`);
}

const ROLE: OrchestratorRole = {
  name: "ceo",
  displayName: "CEO",
  description: "总控",
  persona: "ceo persona",
  tools: [],
  skills: [],
  rules: [],
  canDelegate: true,
  canBeDelegated: false,
  canHandoff: [],
  canAskUser: false,
};

const DONE: RunnerResult = { finalText: "done", toolCalls: [] };

const CB = { onToken: () => {}, onToolCall: () => {}, onToolResult: () => {} };

/** 记录 run 收到的 options */
function makeRecordingRunner(): { runner: AgentRunner; lastOptions: () => RunOptions | undefined } {
  let last: RunOptions | undefined;
  const runner: AgentRunner = {
    name: "fake",
    run: async (opts: RunOptions): Promise<RunnerResult> => {
      last = opts;
      return DONE;
    },
  };
  return { runner, lastOptions: () => last };
}

function makePolicy(): PolicyEngine {
  return {
    evaluate: async () =>
      ({
        decision: "deny",
        reason: "test",
        hardGate: false,
        assessedRisk: "medium",
        policyVersion: "0",
      }) as PolicyResult,
  } as unknown as PolicyEngine;
}

function makeOrchestrator(runner: AgentRunner, policy?: PolicyEngine): Orchestrator {
  return new Orchestrator({
    registry: { getAgent: () => ROLE, getAllAgents: () => [ROLE] },
    teamLog: new NoopTeamLog(),
    defaultMaxRounds: 5,
    runnerFactory: () => runner,
    buildToolMap: () => new Map(),
    ...(policy ? { policy } : {}),
  });
}

// ── 1. 注入后透传 ──
{
  const { runner, lastOptions } = makeRecordingRunner();
  const policy = makePolicy();
  const orch = makeOrchestrator(runner, policy);
  await orch.runRole({
    role: ROLE,
    prompt: "p",
    callbacks: CB,
    depth: 0,
    chain: [],
  });
  const opts = lastOptions();
  ok(opts !== undefined, "runner.run was called");
  ok((opts as RunOptions | undefined)?.policy === policy, "policy passed through to RunOptions");
}

// ── 2. 未注入零回归 ──
{
  const { runner, lastOptions } = makeRecordingRunner();
  const orch = makeOrchestrator(runner);
  await orch.runRole({
    role: ROLE,
    prompt: "p",
    callbacks: CB,
    depth: 0,
    chain: [],
  });
  const opts = lastOptions() as RunOptions | undefined;
  ok(opts !== undefined && opts.policy === undefined, "no policy field when not injected");
}

// ── 3. 子任务（delegate 递归路径）透传 ──
// fake runner 不执行工具，delegate 工具不会被真实触发；等价验证方式：
// 以子角色身份再跑一次 runRole（depth=1, chain 含 ceo）——这正是 delegate
// 工具内部对 orchestrator.runRole 的调用形态，policy 透传走同一代码路径。
{
  const SUB: OrchestratorRole = { ...ROLE, name: "worker", canDelegate: false, canBeDelegated: true };
  const seen: Array<RunOptions | undefined> = [];
  const runner: AgentRunner = {
    name: "fake",
    run: async (opts: RunOptions): Promise<RunnerResult> => {
      seen.push(opts);
      return DONE;
    },
  };
  const policy = makePolicy();
  const policyBridge: NonNullable<RunOptions["policyBridge"]> = async () => "allow";
  const orch = new Orchestrator({
    registry: { getAgent: (n) => (n === "ceo" ? ROLE : SUB), getAllAgents: () => [ROLE, SUB] },
    teamLog: new NoopTeamLog(),
    defaultMaxRounds: 5,
    runnerFactory: () => runner,
    buildToolMap: () => new Map(),
    policy,
    policyBridge,
  });
  await orch.runRole({
    role: ROLE,
    prompt: "top",
    callbacks: CB,
    depth: 0,
    chain: [],
  });
  await orch.runRole({
    role: SUB,
    prompt: "sub task",
    callbacks: CB,
    depth: 1,
    chain: ["ceo"],
  });
  // 顶层 + 子任务各一次 run；两次都应带 policy
  ok(seen.length === 2, "top-level + sub-run both executed");
  ok(seen.every((o) => o?.policy === policy), "policy reaches sub-agent run");
  ok(seen.every((o) => o?.policyBridge === policyBridge), "approval bridge reaches top-level and sub-agent runs");
}

console.log(`ℹ pass ${passed}/${passed} orchestrator-policy tests`);
