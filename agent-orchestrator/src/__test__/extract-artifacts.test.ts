/**
 * defaultExtractArtifacts 单测（zero-toc-productization tasks 1.1）。
 *
 * - file_write 提取 path（既有行为）
 * - file_edit 提取 path（修复：原实现条件笔误漏掉 file_edit）
 * - 其他工具 / 无 path / 空 path 不提取
 *
 * 运行：node dist/__test__/extract-artifacts.test.mjs（构建后）
 */
import { strict as assert } from "node:assert";
import { Orchestrator } from "../orchestrator.js";
import { NoopTeamLog } from "../team-log.js";
import type { AgentRunner, RunnerResult, RecordedToolCall } from "@zero/agent-types";
import type { OrchestratorRole } from "../role-contract.js";

let passed = 0;
function ok(cond: unknown, msg: string): void {
  assert.ok(cond, msg);
  passed++;
  console.log(`  ✓ ${msg}`);
}

const ROLE: OrchestratorRole = {
  name: "chief",
  displayName: "Chief",
  description: "总控",
  persona: "p",
  tools: [],
  skills: [],
  rules: [],
  canDelegate: false,
  canBeDelegated: false,
  canHandoff: [],
  canAskUser: false,
};

const CB = { onToken: () => {}, onToolCall: () => {}, onToolResult: () => {} };

function makeOrchestrator(runResult: RunnerResult): Orchestrator {
  const runner: AgentRunner = {
    name: "stub",
    run: async () => runResult,
  };
  return new Orchestrator({
    registry: { getAgent: () => ROLE, getAllAgents: () => [ROLE] },
    teamLog: new NoopTeamLog(),
    defaultMaxRounds: 3,
    runnerFactory: () => runner,
    buildToolMap: () => new Map(),
  });
}

function tc(name: string, path: string | undefined): RecordedToolCall {
  return { name, params: path === undefined ? {} : { path }, ts: Date.now() } as unknown as RecordedToolCall;
}

async function run(): Promise<void> {
  // 1. file_write 提取
  {
    const o = makeOrchestrator({
      finalText: "ok",
      toolCalls: [tc("file_write", "/tmp/a.md")],
    });
    const r = await o.runRole({ role: ROLE, prompt: "p", callbacks: CB as never, depth: 0, chain: [] });
    ok(r.artifacts.includes("/tmp/a.md"), "file_write 提取 path");
  }

  // 2. file_edit 提取（修复点：原实现漏掉）
  {
    const o = makeOrchestrator({
      finalText: "ok",
      toolCalls: [tc("file_edit", "/tmp/b.txt")],
    });
    const r = await o.runRole({ role: ROLE, prompt: "p", callbacks: CB as never, depth: 0, chain: [] });
    ok(r.artifacts.includes("/tmp/b.txt"), "file_edit 提取 path（修复验证）");
  }

  // 3. 其他工具不提取
  {
    const o = makeOrchestrator({
      finalText: "ok",
      toolCalls: [tc("grep", "/tmp/c"), tc("shell_exec", undefined)],
    });
    const r = await o.runRole({ role: ROLE, prompt: "p", callbacks: CB as never, depth: 0, chain: [] });
    ok(r.artifacts.length === 0, "非文件工具不提取");
  }

  // 4. 无 path / 空 path 不提取
  {
    const o = makeOrchestrator({
      finalText: "ok",
      toolCalls: [tc("file_write", undefined), tc("file_edit", "")],
    });
    const r = await o.runRole({ role: ROLE, prompt: "p", callbacks: CB as never, depth: 0, chain: [] });
    ok(r.artifacts.length === 0, "无/空 path 不提取");
  }

  console.log(`\n=== extract-artifacts test: ${passed}/4 PASS ===`);
}

run().catch((e) => {
  console.error("extract-artifacts test crashed:", e);
  process.exitCode = 1;
});
