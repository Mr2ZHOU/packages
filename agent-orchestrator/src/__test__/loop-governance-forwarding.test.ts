import test from "node:test";
import assert from "node:assert/strict";
import type { AgentRunner, RunOptions, RunnerResult } from "@zero/agent-types";
import { Orchestrator } from "../orchestrator.js";
import { NoopTeamLog } from "../team-log.js";
import type { OrchestratorRole } from "../role-contract.js";
import type { CompactionRecord, LoopBreakerEvent, RunBudgetPolicy } from "../types.js";

const chiefRole: OrchestratorRole = {
  name: "chief",
  displayName: "Chief",
  description: "Coordinator",
  persona: "Coordinate",
  tools: [],
  skills: [],
  rules: [],
  canDelegate: true,
  canBeDelegated: false,
  canHandoff: [],
  canAskUser: false,
};

const workerRole: OrchestratorRole = {
  ...chiefRole,
  name: "worker",
  displayName: "Worker",
  canDelegate: false,
  canBeDelegated: true,
};

test("Orchestrator forwards budgetPolicy, loopBreaker, forceSynthesisSignal and surfaces compactions/loopBreakerEvents", async () => {
  let receivedOpts: Record<string, unknown> | undefined;
  const sampleCompaction: CompactionRecord = {
    timestamp: "2026-12-30T00:00:00.000Z",
    atToolIndex: 12,
    beforeTokens: 90_000,
    afterTokens: 12_000,
    segmentsCompacted: 2,
    reason: "context_threshold",
  };
  const sampleLoopEvent: LoopBreakerEvent = {
    timestamp: "2026-12-30T00:00:01.000Z",
    atToolIndex: 14,
    kind: "shared_prefix_thrashing",
    action: "force_final_synthesis",
    detail: "8/12 calls shared prefix",
  };

  const runner: AgentRunner = {
    name: "fake",
    async run(opts: RunOptions): Promise<RunnerResult> {
      receivedOpts = opts as unknown as Record<string, unknown>;
      return {
        finalText: "synthesized",
        toolCalls: [],
        finishReason: "completed",
        compactions: [sampleCompaction],
        loopBreakerEvents: [sampleLoopEvent],
      } as RunnerResult;
    },
  };

  const budgetPolicy: RunBudgetPolicy = {
    softToolCalls: 60,
    hardToolCalls: 100,
    softRounds: 35,
    hardRounds: 60,
    maxCompactions: 3,
    forceSynthesisOnHardLimit: true,
  };
  const forceSynthesisSignal = { requested: false, version: 0 };

  const orch = new Orchestrator({
    registry: { getAgent: n => (n === "worker" ? workerRole : chiefRole), getAllAgents: () => [chiefRole, workerRole] },
    teamLog: new NoopTeamLog(),
    defaultMaxRounds: 60,
    defaultBudgetPolicy: budgetPolicy,
    runnerFactory: () => runner,
    buildToolMap: () => new Map(),
  });

  const res = await orch.runRole({
    role: chiefRole,
    prompt: "review",
    callbacks: { onToken() {}, onToolCall() {}, onToolResult() {} },
    depth: 0,
    chain: [],
    loopBreaker: { windowSize: 20, prefixBreakThreshold: 8 },
    forceSynthesisSignal,
  });

  assert.deepEqual(receivedOpts?.budgetPolicy, budgetPolicy);
  assert.deepEqual(receivedOpts?.loopBreaker, { windowSize: 20, prefixBreakThreshold: 8 });
  assert.equal(receivedOpts?.forceSynthesisSignal, forceSynthesisSignal);
  assert.deepEqual(res.compactions, [sampleCompaction]);
  assert.deepEqual(res.loopBreakerEvents, [sampleLoopEvent]);
});

test("Orchestrator makeBubble retires legacy warning-only detectExploratoryLoop and forwards onLoopBreaker/onCompactionRecord", async () => {
  const thinkingEvents: string[] = [];
  const forwardedLoopEvents: LoopBreakerEvent[] = [];
  const forwardedCompactions: CompactionRecord[] = [];

  const runner: AgentRunner = {
    name: "fake",
    async run(opts: RunOptions): Promise<RunnerResult> {
      const delegate = opts.tools.find(t => t.name === "delegate");
      if (delegate) {
        const out = await delegate.execute({ role: "worker", task: "inspect" });
        assert.equal(out.success, true);
        return { finalText: "done", toolCalls: [] };
      }
      // Sub-agent invokes the same tool 6 times in a row — legacy detectExploratoryLoop must NOT emit thinking spam
      for (let i = 0; i < 6; i++) {
        opts.callbacks.onToolCall("read_workspace_file", { path: `f${i}.go` }, `c${i}`);
        opts.callbacks.onToolResult("read_workspace_file", { success: true, data: {} }, `c${i}`);
      }
      const cbRec = opts.callbacks as Record<string, unknown>;
      if (typeof cbRec.onLoopBreaker === "function") {
        (cbRec.onLoopBreaker as (ev: LoopBreakerEvent) => void)({
          timestamp: "2026-12-30T00:00:00.000Z",
          atToolIndex: 6,
          kind: "canonical_duplicate",
          action: "dedup_stub",
          detail: "subagent dedup",
        });
      }
      if (typeof cbRec.onCompactionRecord === "function") {
        (cbRec.onCompactionRecord as (r: CompactionRecord) => void)({
          timestamp: "2026-12-30T00:00:00.000Z",
          atToolIndex: 6,
          beforeTokens: 20_000,
          afterTokens: 4_000,
          segmentsCompacted: 1,
        });
      }
      return { finalText: "sub-done", toolCalls: [] };
    },
  };

  const orch = new Orchestrator({
    registry: { getAgent: n => (n === "worker" ? workerRole : chiefRole), getAllAgents: () => [chiefRole, workerRole] },
    teamLog: new NoopTeamLog(),
    defaultMaxRounds: 10,
    runnerFactory: () => runner,
    buildToolMap: () => new Map(),
  });

  await orch.runRole({
    role: chiefRole,
    prompt: "delegate",
    callbacks: {
      onToken() {},
      onToolCall() {},
      onToolResult() {},
      onThinking: t => thinkingEvents.push(t),
      onLoopBreaker: (ev: LoopBreakerEvent) => forwardedLoopEvents.push(ev),
      onCompactionRecord: (rec: CompactionRecord) => forwardedCompactions.push(rec),
    },
    depth: 0,
    chain: [],
  });

  assert.equal(
    thinkingEvents.some(t => t.includes("exploratory loop")),
    false,
    "legacy warning-only detectExploratoryLoop must be retired from Orchestrator.makeBubble",
  );
  assert.equal(forwardedLoopEvents.length, 1);
  assert.equal(forwardedCompactions.length, 1);
});
