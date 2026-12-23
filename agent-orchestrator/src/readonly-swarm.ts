import { randomUUID } from "node:crypto";
import type { RunnerUsage } from "@zero/agent-types";
import { SwarmLlmGate } from "./swarm-llm-gate.js";
import { SwarmBudgetLedger, type SwarmBudgetSnapshot } from "./swarm-budget-ledger.js";

/**
 * Swarm workspace isolation mode.
 * Phase 1 defaults to `"readonly_shared"`; `"worktree_isolated"` is reserved for
 * future Phase 2/3 git worktree parallel writes.
 */
export type SwarmWorkspaceMode = "readonly_shared" | "worktree_isolated";

export type SwarmWorkerStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface SwarmWorkerTask {
  workerId?: string;
  role: string;
  task: string;
  context?: string;
  /** Reserved for future git worktree parallel writes (undefined in Phase 1). */
  worktreePath?: string;
}

export interface SwarmWorkerContext {
  readonly swarmId: string;
  readonly workerId: string;
  readonly role: string;
  readonly workspaceMode: SwarmWorkspaceMode;
  readonly worktreePath?: string;
  readonly signal: AbortSignal;
  readonly gate: SwarmLlmGate;
  readonly ledger?: SwarmBudgetLedger;
  /** Resolve the model for this worker (automatically applies 85% downgrade tier when ledger is set). */
  resolveModel: (defaultModel: string) => string;
}

export interface SwarmWorkerOutput {
  summary: string;
  artifacts?: string[];
  usage?: RunnerUsage;
}

export interface SwarmWorkerResult {
  swarmId: string;
  workerId: string;
  role: string;
  task: string;
  status: SwarmWorkerStatus;
  summary: string;
  artifacts: string[];
  usage?: RunnerUsage;
  durationMs: number;
  error?: string;
  workspaceMode: SwarmWorkspaceMode;
  worktreePath?: string;
}

export interface SwarmWorkerEvent {
  swarmId: string;
  workerId: string;
  role: string;
  status: SwarmWorkerStatus;
  workspaceMode: SwarmWorkspaceMode;
  worktreePath?: string;
  budgetState?: SwarmBudgetSnapshot;
  error?: string;
}

export interface RunReadOnlySwarmOptions {
  /** Optional Swarm ID (auto-generated UUID if omitted). */
  swarmId?: string;
  /** Workspace mode (defaults to `"readonly_shared"` in Phase 1). */
  workspaceMode?: SwarmWorkspaceMode;
  /** Worker tasks to fan out concurrently. */
  tasks: readonly SwarmWorkerTask[];
  /** Maximum concurrent workers running at once (default: `tasks.length`). */
  maxConcurrentWorkers?: number;
  /** Optional external parent AbortSignal (e.g. user session cancel — cascades to workers AND synthesis). */
  signal?: AbortSignal;
  /** Optional shared SwarmLlmGate (created with default limit 3 if omitted). */
  llmGate?: SwarmLlmGate;
  /** Optional SwarmBudgetLedger for 70%/85%/100% three-tier circuit breaking. */
  budgetLedger?: SwarmBudgetLedger;
  /** Worker execution callback (provided by Zero or Code Studio host). */
  executeWorker: (task: SwarmWorkerTask, ctx: SwarmWorkerContext) => Promise<SwarmWorkerOutput>;
  /**
   * Coordinator synthesis callback invoked after all workers finish or abort on
   * 100% budget hard cap. Receives collected partial/full worker outputs.
   */
  synthesize: (input: {
    swarmId: string;
    workspaceMode: SwarmWorkspaceMode;
    workers: SwarmWorkerResult[];
    budget?: SwarmBudgetSnapshot;
    hardCapTriggered: boolean;
    signal?: AbortSignal;
  }) => Promise<string>;
  /** Optional lifecycle event subscriber carrying `swarmId`, `workerId`, `workspaceMode`, `worktreePath`. */
  onWorkerEvent?: (event: SwarmWorkerEvent) => void;
}

export interface SwarmRunResult {
  swarmId: string;
  workspaceMode: SwarmWorkspaceMode;
  workers: SwarmWorkerResult[];
  synthesis: string;
  budget?: SwarmBudgetSnapshot;
  hardCapTriggered: boolean;
  durationMs: number;
}

/**
 * Lightweight Phase 1 read-only parallel Swarm coordinator primitive.
 *
 * Reusable by both Zero (knowledge/research Swarm) and Code Studio (read-only
 * analysis/review Swarm + single-point Coordinator writes):
 * - Cascades external `signal` to all workers AND Coordinator synthesis;
 * - On 100% `budgetLedger` hard cap, aborts active workers, skips unstarted
 *   workers, and still runs Coordinator `synthesize` over collected partial artifacts;
 * - Emits structured events with `swarmId`, `workerId`, `workspaceMode` (`"readonly_shared"`),
 *   and reserved `worktreePath`.
 */
export async function runReadOnlySwarm(opts: RunReadOnlySwarmOptions): Promise<SwarmRunResult> {
  const startAll = Date.now();
  const swarmId = opts.swarmId ?? `swarm-${randomUUID().slice(0, 8)}`;
  const workspaceMode: SwarmWorkspaceMode = opts.workspaceMode ?? "readonly_shared";
  const gate = opts.llmGate ?? new SwarmLlmGate();
  const ledger = opts.budgetLedger;
  const maxConcurrentWorkers = Math.max(1, opts.maxConcurrentWorkers ?? Math.max(1, opts.tasks.length));

  // Combined worker abort controller: aborted by EITHER external user cancel OR ledger 100% hard cap.
  const workersAbort = new AbortController();
  const onParentAbort = (): void => {
    if (!workersAbort.signal.aborted) {
      workersAbort.abort(opts.signal?.reason ?? new Error("Swarm cancelled by parent signal"));
    }
  };
  const onBudgetAbort = (): void => {
    if (!workersAbort.signal.aborted) {
      workersAbort.abort(ledger?.signal.reason ?? new Error("Swarm budget hard cap reached"));
    }
  };

  if (opts.signal?.aborted) onParentAbort();
  else opts.signal?.addEventListener("abort", onParentAbort, { once: true });

  if (ledger?.signal.aborted) onBudgetAbort();
  else ledger?.signal.addEventListener("abort", onBudgetAbort, { once: true });

  const results: SwarmWorkerResult[] = new Array(opts.tasks.length);
  let nextIndex = 0;

  const emit = (
    workerId: string,
    role: string,
    status: SwarmWorkerStatus,
    worktreePath?: string,
    error?: string,
  ): void => {
    opts.onWorkerEvent?.({
      swarmId,
      workerId,
      role,
      status,
      workspaceMode,
      ...(worktreePath !== undefined ? { worktreePath } : {}),
      ...(ledger ? { budgetState: ledger.getSnapshot() } : {}),
      ...(error !== undefined ? { error } : {}),
    });
  };

  const runWorkerAt = async (index: number): Promise<void> => {
    const task = opts.tasks[index]!;
    const workerId = task.workerId ?? `worker-${index + 1}`;
    const workerStart = Date.now();

    if (workersAbort.signal.aborted || (ledger && !ledger.canDispatchWorker())) {
      emit(workerId, task.role, "cancelled", task.worktreePath);
      results[index] = {
        swarmId,
        workerId,
        role: task.role,
        task: task.task,
        status: "cancelled",
        summary: "",
        artifacts: [],
        durationMs: 0,
        workspaceMode,
        ...(task.worktreePath !== undefined ? { worktreePath: task.worktreePath } : {}),
      };
      return;
    }

    const workerAbort = new AbortController();
    const cascadeToWorker = (): void => {
      if (!workerAbort.signal.aborted) workerAbort.abort(workersAbort.signal.reason);
    };
    workersAbort.signal.addEventListener("abort", cascadeToWorker, { once: true });

    emit(workerId, task.role, "running", task.worktreePath);
    try {
      const ctx: SwarmWorkerContext = {
        swarmId,
        workerId,
        role: task.role,
        workspaceMode,
        ...(task.worktreePath !== undefined ? { worktreePath: task.worktreePath } : {}),
        signal: workerAbort.signal,
        gate,
        ...(ledger ? { ledger } : {}),
        resolveModel: (defaultModel: string) =>
          ledger ? ledger.resolveModelForRole("worker", defaultModel) : defaultModel,
      };
      const out = await opts.executeWorker(task, ctx);
      const status: SwarmWorkerStatus = "completed";
      emit(workerId, task.role, status, task.worktreePath);
      results[index] = {
        swarmId,
        workerId,
        role: task.role,
        task: task.task,
        status,
        summary: out.summary,
        artifacts: out.artifacts ?? [],
        ...(out.usage ? { usage: out.usage } : {}),
        durationMs: Date.now() - workerStart,
        workspaceMode,
        ...(task.worktreePath !== undefined ? { worktreePath: task.worktreePath } : {}),
      };
    } catch (err) {
      const aborted = workerAbort.signal.aborted;
      const msg = err instanceof Error ? err.message : String(err);
      const status: SwarmWorkerStatus = aborted ? "cancelled" : "failed";
      emit(workerId, task.role, status, task.worktreePath, aborted ? undefined : msg);
      results[index] = {
        swarmId,
        workerId,
        role: task.role,
        task: task.task,
        status,
        summary: "",
        artifacts: [],
        durationMs: Date.now() - workerStart,
        ...(aborted ? {} : { error: msg }),
        workspaceMode,
        ...(task.worktreePath !== undefined ? { worktreePath: task.worktreePath } : {}),
      };
    } finally {
      workersAbort.signal.removeEventListener("abort", cascadeToWorker);
    }
  };

  try {
    const runners: Promise<void>[] = [];
    const poolSize = Math.min(maxConcurrentWorkers, opts.tasks.length);
    for (let i = 0; i < poolSize; i++) {
      runners.push(
        (async () => {
          while (nextIndex < opts.tasks.length) {
            const idx = nextIndex++;
            await runWorkerAt(idx);
          }
        })(),
      );
    }
    await Promise.all(runners);
  } finally {
    opts.signal?.removeEventListener("abort", onParentAbort);
    ledger?.signal.removeEventListener("abort", onBudgetAbort);
  }

  const budget = ledger?.getSnapshot();
  const hardCapTriggered = Boolean(ledger?.needsCoordinatorSummary());

  // Coordinator synthesis runs with parent `opts.signal` (NOT `workersAbort.signal`),
  // so a 100% budget hard-cap still lets Coordinator summarize collected partial artifacts,
  // while an external user cancel still aborts synthesis.
  const synthesis = opts.signal?.aborted
    ? ""
    : await opts.synthesize({
        swarmId,
        workspaceMode,
        workers: results,
        ...(budget ? { budget } : {}),
        hardCapTriggered,
        signal: opts.signal,
      });

  return {
    swarmId,
    workspaceMode,
    workers: results,
    synthesis,
    ...(budget ? { budget } : {}),
    hardCapTriggered,
    durationMs: Date.now() - startAll,
  };
}
