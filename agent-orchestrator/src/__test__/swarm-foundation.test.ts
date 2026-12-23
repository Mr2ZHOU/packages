import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentRunner, RunOptions, RunnerResult, RunnerTodoItem } from "@zero/agent-types";
import { LlmQuotaError } from "@zero/agent-types";
import type { WorkspaceScope } from "@zero/agent-security";
import { Orchestrator } from "../orchestrator.js";
import { NoopTeamLog } from "../team-log.js";
import type { OrchestratorRole } from "../role-contract.js";
import { checkTokenBudget, type BudgetAdvisory } from "../token-budget.js";
import { ScopedTodoStore } from "../todo-scope.js";
import { SwarmLlmGate } from "../swarm-llm-gate.js";
import { SwarmBudgetLedger, SwarmBudgetExceededError } from "../swarm-budget-ledger.js";
import { runReadOnlySwarm, type SwarmWorkerEvent } from "../readonly-swarm.js";

const CEO: OrchestratorRole = {
  name: "ceo",
  displayName: "CEO",
  description: "Coordinator",
  persona: "You are the coordinator.",
  tools: [],
  skills: [],
  rules: [],
  canDelegate: true,
  canBeDelegated: false,
  canHandoff: [],
  canAskUser: false,
};

const WORKER_A: OrchestratorRole = {
  name: "worker-a",
  displayName: "Worker A",
  description: "Read-only analyst A",
  persona: "You are worker A.",
  tools: [],
  skills: [],
  rules: [],
  canDelegate: false,
  canBeDelegated: true,
  canHandoff: [],
  canAskUser: false,
};

const WORKER_B: OrchestratorRole = {
  name: "worker-b",
  displayName: "Worker B",
  description: "Read-only analyst B",
  persona: "You are worker B.",
  tools: [],
  skills: [],
  rules: [],
  canDelegate: false,
  canBeDelegated: true,
  canHandoff: [],
  canAskUser: false,
};

const NOOP_CB = {
  onToken() {},
  onToolCall() {},
  onToolResult() {},
};

// ── 1.5: Frozen system prefix & security/usage passthrough ──

test("1.5: system prompt stays byte-for-byte frozen when crossing 70% and 90% budget thresholds", async () => {
  const capturedSystems: string[] = [];
  const capturedLastUserMessages: string[] = [];
  const advisories: BudgetAdvisory[] = [];

  const orchestrator = new Orchestrator({
    registry: { getAgent: () => CEO, getAllAgents: () => [CEO] },
    teamLog: new NoopTeamLog(),
    defaultMaxRounds: 3,
    maxContextTokens: 5000,
    buildToolMap: () => new Map(),
    onBudgetAdvisory: (adv) => advisories.push(adv),
    runnerFactory: (): AgentRunner => ({
      name: "fake-openai",
      async run(opts: RunOptions): Promise<RunnerResult> {
        capturedSystems.push(opts.system);
        const last = opts.messages[opts.messages.length - 1];
        capturedLastUserMessages.push(typeof last?.content === "string" ? last.content : "");
        return { finalText: "ok", toolCalls: [] };
      },
    }),
  });

  // Turn 1: well under 70% (ok)
  await orchestrator.runRole({
    role: CEO,
    prompt: "short prompt",
    callbacks: NOOP_CB,
    depth: 0,
    chain: [],
  });

  // Turn 2: crosses 70% warn threshold
  await orchestrator.runRole({
    role: CEO,
    prompt: "a".repeat(3200),
    callbacks: NOOP_CB,
    depth: 0,
    chain: [],
  });

  // Turn 3: crosses 90% critical threshold
  await orchestrator.runRole({
    role: CEO,
    prompt: "b".repeat(12000),
    callbacks: NOOP_CB,
    depth: 0,
    chain: [],
  });

  assert.equal(capturedSystems.length, 3);
  assert.equal(capturedSystems[0], capturedSystems[1], "system must be byte-identical at 70% warn");
  assert.equal(capturedSystems[0], capturedSystems[2], "system must be byte-identical at 90% critical");
  assert.doesNotMatch(capturedSystems[1]!, /上下文预算提醒|上下文预算告急/);
  assert.doesNotMatch(capturedSystems[2]!, /上下文预算提醒|上下文预算告急/);

  assert.equal(advisories.length, 2);
  assert.equal(advisories[0]!.level, "warn");
  assert.equal(advisories[1]!.level, "critical");

  assert.doesNotMatch(capturedLastUserMessages[0]!, /<budget_advisory/);
  assert.match(capturedLastUserMessages[1]!, /<budget_advisory level="warn">/);
  assert.match(capturedLastUserMessages[2]!, /<budget_advisory level="critical">/);

  // Direct unit check on checkTokenBudget shape
  const directCheck = checkTokenBudget("sys", "x".repeat(5000), CEO, 1000);
  assert.equal(directCheck.level, "critical");
  assert.ok(directCheck.advisory);
  assert.equal("systemSuffix" in directCheck, false);
});

test("1.5: Orchestrator propagates roleName, workspaceScope, resolveToolDomain, providerCapabilities, onRoundEnd, and RunnerResult.usage", async () => {
  let capturedOpts: RunOptions | undefined;
  const scope: WorkspaceScope = {
    roots: ["/repo"],
    deniedPaths: ["/repo/.env"],
    allowedHosts: ["api.example.com"],
  };
  const resolveToolDomain = (toolName: string) => (toolName === "read_file" ? "file" as const : "command" as const);
  const roundEndUsage: number[] = [];

  const orchestrator = new Orchestrator({
    registry: { getAgent: () => WORKER_A, getAllAgents: () => [WORKER_A] },
    teamLog: new NoopTeamLog(),
    defaultMaxRounds: 3,
    workspaceScope: scope,
    resolveToolDomain,
    providerCapabilities: { supportsStreamIncludeUsage: true },
    buildToolMap: () => new Map(),
    runnerFactory: (): AgentRunner => ({
      name: "fake-openai",
      async run(opts: RunOptions): Promise<RunnerResult> {
        capturedOpts = opts;
        const usage = {
          promptTokens: 120,
          completionTokens: 45,
          cachedTokens: 60,
          usageSource: "provider" as const,
        };
        await opts.onRoundEnd?.({ round: 0, messages: opts.messages, usage });
        return { finalText: "done", toolCalls: [], usage };
      },
    }),
  });

  const res = await orchestrator.runRole({
    role: WORKER_A,
    prompt: "analyze",
    callbacks: NOOP_CB,
    depth: 0,
    chain: [],
    onRoundEnd: async (info) => {
      if (info.usage) roundEndUsage.push(info.usage.promptTokens + info.usage.completionTokens);
    },
  });

  assert.ok(capturedOpts);
  assert.equal(capturedOpts.roleName, "worker-a");
  assert.deepEqual(capturedOpts.workspaceScope, scope);
  assert.equal(capturedOpts.resolveToolDomain?.("read_file"), "file");
  assert.deepEqual(capturedOpts.providerCapabilities, { supportsStreamIncludeUsage: true });
  assert.deepEqual(roundEndUsage, [165]);
  assert.deepEqual(res.usage, {
    promptTokens: 120,
    completionTokens: 45,
    cachedTokens: 60,
    usageSource: "provider",
  });
});

// ── 1.6: Per-worker / per-execution todo isolation ──

test("1.6: concurrent delegated workers observe isolated todos via ScopedTodoStore without cross-talk", async () => {
  const todoStore = new ScopedTodoStore();
  let workerARunId = "";
  let workerBRunId = "";
  let releaseWorkerA!: () => void;
  const workerAGate = new Promise<void>((r) => {
    releaseWorkerA = r;
  });

  const orchestrator = new Orchestrator({
    registry: {
      getAgent: (name) => (name === "ceo" ? CEO : name === "worker-a" ? WORKER_A : name === "worker-b" ? WORKER_B : undefined),
      getAllAgents: () => [CEO, WORKER_A, WORKER_B],
    },
    teamLog: new NoopTeamLog(),
    defaultMaxRounds: 3,
    buildToolMap: () => new Map(),
    runnerFactory: (role): AgentRunner => ({
      name: `fake-${role.name}`,
      async run(opts: RunOptions): Promise<RunnerResult> {
        if (role.name === "ceo") {
          const delegateTool = opts.tools.find((t) => t.name === "delegate");
          assert.ok(delegateTool);
          // Launch two delegated workers concurrently in the same process
          const [resA, resB] = await Promise.all([
            delegateTool.execute({ role: "worker-a", task: "task A" }),
            delegateTool.execute({ role: "worker-b", task: "task B" }),
          ]);
          return {
            finalText: JSON.stringify({
              a: (resA.data as { summary: string }).summary,
              b: (resB.data as { summary: string }).summary,
            }),
            toolCalls: [],
          };
        }

        if (role.name === "worker-a") {
          // Wait until worker-b has written its todos so both overlap in time
          await workerAGate;
          // Worker A has an incomplete pending todo
          todoStore.set(workerARunId, [
            { id: "a1", content: "Worker A incomplete step", status: "pending" },
          ]);
          const ownTodos = opts.getPendingTodos?.() ?? [];
          assert.equal(ownTodos.length, 1);
          assert.equal(ownTodos[0]!.id, "a1");
          return { finalText: "worker A output", toolCalls: [] };
        }

        // Worker B finishes all its todos
        todoStore.set(workerBRunId, [
          { id: "b1", content: "Worker B finished step", status: "completed" },
        ]);
        releaseWorkerA();
        const ownTodos = opts.getPendingTodos?.() ?? [];
        assert.equal(ownTodos.length, 1);
        assert.equal(ownTodos[0]!.id, "b1");
        return { finalText: "worker B output", toolCalls: [] };
      },
    }),
  });

  const res = await orchestrator.runRole({
    role: CEO,
    prompt: "run concurrent delegates",
    callbacks: {
      ...NOOP_CB,
      onAgentStatus: (ev) => {
        if (ev.roleId === "worker-a" && ev.status === "running") workerARunId = ev.agentRunId;
        if (ev.roleId === "worker-b" && ev.status === "running") workerBRunId = ev.agentRunId;
      },
    },
    depth: 0,
    chain: [],
    getPendingTodosForAgent: todoStore.getPendingTodosForAgent,
  });

  const parsed = JSON.parse(res.finalText) as { a: string; b: string };
  assert.match(parsed.a, /\[delegate todo-guard\]/);
  assert.match(parsed.a, /Worker A incomplete step/);
  assert.doesNotMatch(parsed.a, /Worker B/);
  assert.equal(parsed.b, "worker B output", "Worker B must not be polluted by Worker A's pending todo");
});

test("1.6: legacy single-agent getPendingTodos remains backward compatible", async () => {
  const legacyTodos: RunnerTodoItem[] = [
    { id: "legacy-1", content: "unfinished legacy task", status: "in_progress" },
  ];
  let seenByRunner: RunnerTodoItem[] = [];

  const orchestrator = new Orchestrator({
    registry: { getAgent: () => CEO, getAllAgents: () => [CEO] },
    teamLog: new NoopTeamLog(),
    defaultMaxRounds: 2,
    buildToolMap: () => new Map(),
    runnerFactory: (): AgentRunner => ({
      name: "fake",
      async run(opts: RunOptions): Promise<RunnerResult> {
        seenByRunner = opts.getPendingTodos?.() ?? [];
        return { finalText: "ok", toolCalls: [] };
      },
    }),
  });

  await orchestrator.runRole({
    role: CEO,
    prompt: "single agent",
    callbacks: NOOP_CB,
    depth: 0,
    chain: [],
    getPendingTodos: () => legacyTodos,
  });

  assert.equal(seenByRunner.length, 1);
  assert.equal(seenByRunner[0]!.id, "legacy-1");
});

// ── 2.1: SwarmLlmGate concurrency semaphore & global 429 backoff ──

test("2.1: SwarmLlmGate caps 5 concurrent workers to limit 3 and drains FIFO", async () => {
  const gate = new SwarmLlmGate({ maxConcurrentLlm: 3 });
  let inFlight = 0;
  let peakInFlight = 0;
  const started: number[] = [];
  const resolvers: Array<() => void> = [];

  const tasks = [1, 2, 3, 4, 5].map((id) =>
    gate.run(async () => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      started.push(id);
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
      inFlight--;
      return id;
    }),
  );

  // Let initial 3 acquire
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(inFlight, 3);
  assert.equal(peakInFlight, 3);
  assert.deepEqual(started, [1, 2, 3]);
  assert.equal(gate.getStats().queuedCount, 2);

  // Release 1st -> 4th starts
  resolvers.shift()!();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(inFlight, 3);
  assert.deepEqual(started, [1, 2, 3, 4]);
  assert.equal(gate.getStats().queuedCount, 1);

  // Release remaining
  while (resolvers.length > 0) {
    resolvers.shift()!();
    await new Promise((r) => setTimeout(r, 5));
  }

  const results = await Promise.all(tasks);
  assert.deepEqual(results, [1, 2, 3, 4, 5]);
  assert.equal(peakInFlight, 3);
  assert.equal(gate.getStats().activeCount, 0);
  assert.equal(gate.getStats().totalAcquired, 5);
});

test("2.1: SwarmLlmGate pauses queued workers globally on 429 / LlmQuotaError until backoff expires", async () => {
  let fakeNow = 10_000;
  const sleepCalls: number[] = [];
  const backoffEvents: number[] = [];

  const gate = new SwarmLlmGate({
    maxConcurrentLlm: 1,
    baseBackoffMs: 2_000,
    now: () => fakeNow,
    sleep: async (ms) => {
      sleepCalls.push(ms);
      fakeNow += ms;
    },
    onBackoff: (ev) => backoffEvents.push(ev.delayMs),
  });

  // Worker 1 encounters LlmQuotaError with explicit resetAt 3s in the future
  const quotaErr = new LlmQuotaError("429 Too Many Requests", {
    kind: "rate_limit",
    provider: "openai",
    status: 429,
    resetAt: new Date(fakeNow + 3_000).toISOString(),
  });

  let worker2StartedAt = 0;
  const p1 = gate
    .run(async () => {
      throw quotaErr;
    })
    .catch((e) => e);

  // Worker 2 queues right behind Worker 1
  const p2 = gate.run(async () => {
    worker2StartedAt = fakeNow;
    return "worker2-ok";
  });

  const [res1, res2] = await Promise.all([p1, p2]);
  assert.ok(res1 instanceof LlmQuotaError);
  assert.equal(res2, "worker2-ok");
  assert.deepEqual(backoffEvents, [3_000]);
  assert.deepEqual(sleepCalls, [3_000]);
  assert.equal(worker2StartedAt, 13_000, "Worker 2 must wait until global backoff window expires");
});

test("2.1: SwarmLlmGate wrapRunnerFactory guards runner execution and respects AbortSignal while queued", async () => {
  const gate = new SwarmLlmGate({ maxConcurrentLlm: 1 });
  let releaseFirst!: () => void;

  const wrappedFactory = gate.wrapRunnerFactory(() => ({
    name: "openai",
    async run(): Promise<RunnerResult> {
      await new Promise<void>((r) => {
        releaseFirst = r;
      });
      return { finalText: "first-done", toolCalls: [] };
    },
  }));

  const runner = await wrappedFactory(WORKER_A);
  const firstPromise = runner.run({
    system: "s",
    messages: [],
    tools: [],
    callbacks: NOOP_CB,
    maxRounds: 1,
    maxContextTokens: 1000,
  });

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(gate.getStats().activeCount, 1);

  const ac = new AbortController();
  const secondPromise = runner.run({
    system: "s",
    messages: [],
    tools: [],
    callbacks: NOOP_CB,
    maxRounds: 1,
    maxContextTokens: 1000,
    signal: ac.signal,
  });

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(gate.getStats().queuedCount, 1);
  ac.abort(new Error("worker cancelled"));
  await assert.rejects(secondPromise, /worker cancelled/);
  assert.equal(gate.getStats().queuedCount, 0);

  releaseFirst();
  const firstRes = await firstPromise;
  assert.equal(firstRes.finalText, "first-done");
  assert.equal(gate.getStats().activeCount, 0);
});

// ── 2.2: SwarmBudgetLedger 70%/85%/100% three-tier circuit breaker ──

test("2.2: SwarmBudgetLedger enforces 70% warning, 85% worker downgrade, and 100% hard cap abort", () => {
  const transitions: string[] = [];
  let warnings = 0;
  let downgrades = 0;
  let hardCaps = 0;

  const ledger = new SwarmBudgetLedger({
    maxTotalTokens: 1000,
    fastModel: "gpt-4o-mini",
    coordinatorModel: "claude-opus",
    onTierChange: (ev) => transitions.push(`${ev.previousTier}->${ev.tier}`),
    onWarning: () => warnings++,
    onDowngrade: () => downgrades++,
    onHardCap: () => hardCaps++,
  });

  // 50% -> normal
  ledger.recordUsage("w1", { promptTokens: 400, completionTokens: 100, cachedTokens: 50, usageSource: "provider" });
  assert.equal(ledger.getTier(), "normal");
  assert.equal(ledger.shouldDowngradeWorker(), false);
  assert.equal(ledger.canDispatchWorker(), true);
  assert.equal(ledger.resolveModelForRole("worker", "claude-sonnet"), "claude-sonnet");
  assert.equal(ledger.resolveModelForRole("coordinator", "claude-opus"), "claude-opus");

  // 70% -> warning (no abort, no downgrade)
  ledger.recordUsage("w2", { promptTokens: 150, completionTokens: 50, cachedTokens: 20, usageSource: "provider" });
  assert.equal(ledger.getTier(), "warning");
  assert.equal(warnings, 1);
  assert.equal(ledger.signal.aborted, false);
  assert.equal(ledger.shouldDowngradeWorker(), false);
  assert.equal(ledger.canDispatchWorker(), true);

  // 85% -> downgrade workers to fastModel, keep coordinator on full model
  ledger.recordUsage("w3", { promptTokens: 100, completionTokens: 50, cachedTokens: 0, usageSource: "estimated" });
  assert.equal(ledger.getTier(), "downgrade");
  assert.equal(downgrades, 1);
  assert.equal(ledger.signal.aborted, false);
  assert.equal(ledger.shouldDowngradeWorker(), true);
  assert.equal(ledger.resolveModelForRole("worker", "claude-sonnet"), "gpt-4o-mini");
  assert.equal(ledger.resolveModelForRole("coordinator", "claude-opus"), "claude-opus");
  assert.equal(ledger.getSnapshot().usageSource, "mixed");

  // 100% -> hard cap triggers AbortController and blocks new workers
  ledger.recordUsage("w4", { promptTokens: 120, completionTokens: 30, cachedTokens: 0, usageSource: "provider" });
  assert.equal(ledger.getTier(), "hard_cap");
  assert.equal(hardCaps, 1);
  assert.equal(ledger.signal.aborted, true);
  assert.ok(ledger.signal.reason instanceof SwarmBudgetExceededError);
  assert.equal(ledger.canDispatchWorker(), false);
  assert.equal(ledger.needsCoordinatorSummary(), true);
  assert.deepEqual(transitions, ["normal->warning", "warning->downgrade", "downgrade->hard_cap"]);
});

test("2.2: SwarmBudgetLedger createWorkerUsageTracker avoids double-counting onRoundEnd + reconcileRunResult", async () => {
  const ledger = new SwarmBudgetLedger({ maxTotalTokens: 1000 });
  const tracker = ledger.createWorkerUsageTracker("w1");

  await tracker.onRoundEnd({
    round: 0,
    messages: [],
    usage: { promptTokens: 200, completionTokens: 50, cachedTokens: 40, usageSource: "provider" },
  });
  // Passing cumulative RunnerResult.usage after onRoundEnd must not double-count
  tracker.reconcileRunResult({ promptTokens: 200, completionTokens: 50, cachedTokens: 40, usageSource: "provider" });
  assert.equal(ledger.getSnapshot().totalTokens, 250);

  // Worker without onRoundEnd falls back to RunnerResult.usage or estimated completion text
  const tracker2 = ledger.createWorkerUsageTracker("w2");
  tracker2.reconcileRunResult(undefined, "estimated fallback output text");
  assert.ok(ledger.getSnapshot().totalTokens > 250);
  assert.equal(ledger.getSnapshot().usageSource, "mixed");
});

test("2.2: runReadOnlySwarm aborts remaining workers on 100% hard cap and still runs Coordinator synthesis", async () => {
  const ledger = new SwarmBudgetLedger({ maxTotalTokens: 100, fastModel: "fast-mini" });
  const events: SwarmWorkerEvent[] = [];
  let synthesisCalled = false;

  const result = await runReadOnlySwarm({
    swarmId: "swarm-test-1",
    tasks: [
      { workerId: "w1", role: "analyst", task: "inspect module 1" },
      { workerId: "w2", role: "analyst", task: "inspect module 2" },
    ],
    maxConcurrentWorkers: 1, // sequential so w1 trips 100% before w2 starts
    budgetLedger: ledger,
    onWorkerEvent: (ev) => events.push(ev),
    executeWorker: async (task, ctx) => {
      assert.equal(ctx.workspaceMode, "readonly_shared");
      assert.equal(ctx.worktreePath, undefined);
      const usage = { promptTokens: 80, completionTokens: 30, cachedTokens: 0, usageSource: "provider" as const };
      ledger.recordUsage(ctx.workerId, usage);
      return { summary: `findings for ${task.task}`, artifacts: ["doc.md"], usage };
    },
    synthesize: async ({ workers, hardCapTriggered }) => {
      synthesisCalled = true;
      assert.equal(hardCapTriggered, true);
      const completed = workers.filter((w) => w.status === "completed");
      return `Synthesized ${completed.length} partial result(s): ${completed.map((w) => w.summary).join("; ")}`;
    },
  });

  assert.equal(result.swarmId, "swarm-test-1");
  assert.equal(result.workspaceMode, "readonly_shared");
  assert.equal(result.hardCapTriggered, true);
  assert.equal(synthesisCalled, true);
  assert.equal(result.workers[0]!.status, "completed");
  assert.equal(result.workers[1]!.status, "cancelled");
  assert.match(result.synthesis, /Synthesized 1 partial result/);
  assert.ok(events.every((e) => e.swarmId === "swarm-test-1" && e.workspaceMode === "readonly_shared"));
});
