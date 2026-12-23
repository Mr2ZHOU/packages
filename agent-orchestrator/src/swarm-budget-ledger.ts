import type { RunnerRoundEndInfo, RunnerUsage, RunnerUsageSource } from "@zero/agent-types";
import { estimateTokens } from "./token-counter.js";

export type SwarmBudgetTier = "normal" | "warning" | "downgrade" | "hard_cap";
export type SwarmBudgetRoleKind = "coordinator" | "worker";

export const DEFAULT_SWARM_WARN_RATIO = 0.70;
export const DEFAULT_SWARM_DOWNGRADE_RATIO = 0.85;
export const DEFAULT_SWARM_HARD_CAP_RATIO = 1.00;

export class SwarmBudgetExceededError extends Error {
  readonly name = "SwarmBudgetExceededError";
  readonly snapshot: SwarmBudgetSnapshot;

  constructor(snapshot: SwarmBudgetSnapshot) {
    super(
      `Swarm budget hard cap reached (${(snapshot.ratio * 100).toFixed(1)}%, ` +
        `${snapshot.totalTokens} tokens` +
        `${snapshot.maxCostUsd !== undefined ? `, $${snapshot.totalCostUsd.toFixed(4)}/$${snapshot.maxCostUsd.toFixed(4)}` : ""})`,
    );
    this.snapshot = snapshot;
  }
}

export interface SwarmBudgetSnapshot {
  tier: SwarmBudgetTier;
  /** Peak ratio across configured token and USD budgets (e.g. 0.72 = 72%). */
  ratio: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalCostUsd: number;
  maxTotalTokens?: number;
  maxCostUsd?: number;
  usageSource: RunnerUsageSource | "mixed";
  aborted: boolean;
  workerUsage: Record<string, RunnerUsage>;
}

export interface SwarmBudgetTierEvent {
  previousTier: SwarmBudgetTier;
  tier: SwarmBudgetTier;
  snapshot: SwarmBudgetSnapshot;
}

export interface SwarmBudgetLedgerOptions {
  /** Maximum cumulative tokens (promptTokens + completionTokens) for the Swarm. */
  maxTotalTokens?: number;
  /** Optional maximum cumulative USD cost for the Swarm. */
  maxCostUsd?: number;
  /** Tier 1 warning threshold ratio (default: 0.70). */
  warnRatio?: number;
  /** Tier 2 worker model downgrade threshold ratio (default: 0.85). */
  downgradeRatio?: number;
  /** Tier 3 hard-cap abort threshold ratio (default: 1.00). */
  hardCapRatio?: number;
  /** Low-cost fast model identifier used for workers once `downgrade` tier is reached. */
  fastModel?: string;
  /** Coordinator model identifier preserved even during `downgrade` tier. */
  coordinatorModel?: string;
  /** Optional custom USD cost estimator per usage record. */
  estimateCostUsd?: (usage: RunnerUsage, model?: string) => number;
  /** Optional Swarm-level AbortController (created automatically if omitted). */
  abortController?: AbortController;
  /** Fired on every monotonic tier transition (e.g. normal -> warning -> downgrade -> hard_cap). */
  onTierChange?: (event: SwarmBudgetTierEvent) => void;
  /** Fired when 70% warning tier is reached. */
  onWarning?: (snapshot: SwarmBudgetSnapshot) => void;
  /** Fired when 85% worker downgrade tier is reached. */
  onDowngrade?: (snapshot: SwarmBudgetSnapshot) => void;
  /** Fired when 100% hard-cap tier is reached (after aborting `abortController`). */
  onHardCap?: (snapshot: SwarmBudgetSnapshot) => void;
}

export interface RecordUsageMeta {
  model?: string;
  costUsd?: number;
}

const TIER_ORDER: readonly SwarmBudgetTier[] = ["normal", "warning", "downgrade", "hard_cap"];

/**
 * Swarm-level three-tier budget circuit-breaker ledger.
 *
 * Consumes real `RunnerUsage` from `RunnerResult.usage` / `onRoundEnd`, with
 * estimation fallback when provider usage is unavailable:
 * - >= 70% (`warning`): emits warning signal to Coordinator without aborting workers;
 * - >= 85% (`downgrade`): routes newly dispatched / next-turn workers to `fastModel`
 *   while preserving the Coordinator's model;
 * - >= 100% (`hard_cap`): aborts active workers via the Swarm `AbortController`,
 *   blocks new worker dispatches, and signals Coordinator to synthesize collected artifacts.
 */
export class SwarmBudgetLedger {
  readonly abortController: AbortController;
  private readonly maxTotalTokens?: number;
  private readonly maxCostUsd?: number;
  private readonly warnRatio: number;
  private readonly downgradeRatio: number;
  private readonly hardCapRatio: number;
  private readonly fastModel?: string;
  private readonly coordinatorModel?: string;
  private readonly estimateCostUsd?: (usage: RunnerUsage, model?: string) => number;
  private readonly onTierChange?: (event: SwarmBudgetTierEvent) => void;
  private readonly onWarning?: (snapshot: SwarmBudgetSnapshot) => void;
  private readonly onDowngrade?: (snapshot: SwarmBudgetSnapshot) => void;
  private readonly onHardCap?: (snapshot: SwarmBudgetSnapshot) => void;

  private tier: SwarmBudgetTier = "normal";
  private promptTokens = 0;
  private completionTokens = 0;
  private cachedTokens = 0;
  private totalCostUsd = 0;
  private sawProviderUsage = false;
  private sawEstimatedUsage = false;
  private readonly workerUsage = new Map<string, RunnerUsage>();

  constructor(opts: SwarmBudgetLedgerOptions) {
    if (opts.maxTotalTokens === undefined && opts.maxCostUsd === undefined) {
      throw new Error("SwarmBudgetLedger requires at least one of maxTotalTokens or maxCostUsd");
    }
    this.maxTotalTokens = opts.maxTotalTokens !== undefined ? Math.max(1, opts.maxTotalTokens) : undefined;
    this.maxCostUsd = opts.maxCostUsd !== undefined ? Math.max(1e-9, opts.maxCostUsd) : undefined;
    this.warnRatio = opts.warnRatio ?? DEFAULT_SWARM_WARN_RATIO;
    this.downgradeRatio = opts.downgradeRatio ?? DEFAULT_SWARM_DOWNGRADE_RATIO;
    this.hardCapRatio = opts.hardCapRatio ?? DEFAULT_SWARM_HARD_CAP_RATIO;
    this.fastModel = opts.fastModel;
    this.coordinatorModel = opts.coordinatorModel;
    this.estimateCostUsd = opts.estimateCostUsd;
    this.abortController = opts.abortController ?? new AbortController();
    this.onTierChange = opts.onTierChange;
    this.onWarning = opts.onWarning;
    this.onDowngrade = opts.onDowngrade;
    this.onHardCap = opts.onHardCap;
  }

  /** AbortSignal that fires when the 100% hard-cap tier is triggered. */
  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  /** Current circuit-breaker tier. */
  getTier(): SwarmBudgetTier {
    return this.tier;
  }

  /** Whether workers should be routed to the lower-cost fast model tier (>= 85%). */
  shouldDowngradeWorker(): boolean {
    return this.tier === "downgrade" || this.tier === "hard_cap";
  }

  /** Whether new worker dispatches / turns are still permitted (< 100% hard cap). */
  canDispatchWorker(): boolean {
    return this.tier !== "hard_cap" && !this.abortController.signal.aborted;
  }

  /** Whether hard cap was reached and Coordinator should synthesize partial artifacts. */
  needsCoordinatorSummary(): boolean {
    return this.tier === "hard_cap";
  }

  /**
   * Resolve the model for a Swarm participant:
   * - Coordinator ALWAYS keeps its full model (for synthesis quality).
   * - Worker switches to `fastModel` once the 85% downgrade tier is reached.
   */
  resolveModelForRole(roleKind: SwarmBudgetRoleKind, defaultModel: string): string {
    if (roleKind === "coordinator") {
      return this.coordinatorModel ?? defaultModel;
    }
    if (this.shouldDowngradeWorker() && this.fastModel) {
      return this.fastModel;
    }
    return defaultModel;
  }

  /**
   * Record incremental token/cache usage (e.g. from `onRoundEnd` or `RunnerResult.usage`).
   */
  recordUsage(workerId: string, usage: RunnerUsage, meta?: RecordUsageMeta): SwarmBudgetSnapshot {
    const promptTokens = Math.max(0, Math.floor(usage.promptTokens));
    const completionTokens = Math.max(0, Math.floor(usage.completionTokens));
    const cachedTokens = Math.max(0, Math.floor(usage.cachedTokens));

    this.promptTokens += promptTokens;
    this.completionTokens += completionTokens;
    this.cachedTokens += cachedTokens;

    if (usage.usageSource === "provider") {
      this.sawProviderUsage = true;
    } else {
      this.sawEstimatedUsage = true;
    }

    const costDelta =
      meta?.costUsd !== undefined
        ? Math.max(0, meta.costUsd)
        : this.estimateCostUsd
          ? Math.max(0, this.estimateCostUsd(usage, meta?.model))
          : 0;
    this.totalCostUsd += costDelta;

    const prev = this.workerUsage.get(workerId);
    if (prev) {
      prev.promptTokens += promptTokens;
      prev.completionTokens += completionTokens;
      prev.cachedTokens += cachedTokens;
      if (usage.usageSource === "estimated") {
        prev.usageSource = "estimated";
      }
    } else {
      this.workerUsage.set(workerId, {
        promptTokens,
        completionTokens,
        cachedTokens,
        usageSource: usage.usageSource,
      });
    }

    this.evaluateThresholds();
    return this.getSnapshot();
  }

  /**
   * Fallback accounting when a runner/provider does not return structured `RunnerUsage`.
   */
  recordEstimatedUsage(
    workerId: string,
    input: string | { promptText?: string; completionText?: string },
    meta?: RecordUsageMeta,
  ): SwarmBudgetSnapshot {
    const promptTokens =
      typeof input === "string" ? 0 : input.promptText ? estimateTokens(input.promptText) : 0;
    const completionTokens =
      typeof input === "string"
        ? estimateTokens(input)
        : input.completionText
          ? estimateTokens(input.completionText)
          : 0;
    return this.recordUsage(
      workerId,
      {
        promptTokens,
        completionTokens,
        cachedTokens: 0,
        usageSource: "estimated",
      },
      meta,
    );
  }

  /**
   * Create an `onRoundEnd` callback bound to a workerId that feeds real/estimated
   * per-round usage directly into this ledger, and returns a helper to reconcile
   * final `RunnerResult.usage` without double-counting.
   */
  createWorkerUsageTracker(workerId: string, meta?: RecordUsageMeta): {
    onRoundEnd: (info: RunnerRoundEndInfo) => Promise<void>;
    reconcileRunResult: (usage?: RunnerUsage, fallbackCompletionText?: string) => SwarmBudgetSnapshot;
  } {
    let sawRoundUsage = false;
    return {
      onRoundEnd: async (info: RunnerRoundEndInfo): Promise<void> => {
        if (info.usage) {
          sawRoundUsage = true;
          this.recordUsage(workerId, info.usage, meta);
        }
      },
      reconcileRunResult: (usage?: RunnerUsage, fallbackCompletionText?: string): SwarmBudgetSnapshot => {
        if (sawRoundUsage) {
          return this.getSnapshot();
        }
        if (usage) {
          return this.recordUsage(workerId, usage, meta);
        }
        if (fallbackCompletionText) {
          return this.recordEstimatedUsage(workerId, fallbackCompletionText, meta);
        }
        return this.getSnapshot();
      },
    };
  }

  private computeRatio(): number {
    const totalTokens = this.promptTokens + this.completionTokens;
    let ratio = 0;
    if (this.maxTotalTokens !== undefined) {
      ratio = Math.max(ratio, totalTokens / this.maxTotalTokens);
    }
    if (this.maxCostUsd !== undefined) {
      ratio = Math.max(ratio, this.totalCostUsd / this.maxCostUsd);
    }
    return ratio;
  }

  private computeTargetTier(ratio: number): SwarmBudgetTier {
    if (ratio >= this.hardCapRatio) return "hard_cap";
    if (ratio >= this.downgradeRatio) return "downgrade";
    if (ratio >= this.warnRatio) return "warning";
    return "normal";
  }

  private evaluateThresholds(): void {
    const ratio = this.computeRatio();
    const targetTier = this.computeTargetTier(ratio);
    const currentIdx = TIER_ORDER.indexOf(this.tier);
    const targetIdx = TIER_ORDER.indexOf(targetTier);
    if (targetIdx <= currentIdx) return;

    for (let idx = currentIdx + 1; idx <= targetIdx; idx++) {
      const prevTier = this.tier;
      const nextTier = TIER_ORDER[idx]!;
      this.tier = nextTier;

      if (nextTier === "hard_cap" && !this.abortController.signal.aborted) {
        this.abortController.abort(new SwarmBudgetExceededError(this.getSnapshot()));
      }

      const snapshot = this.getSnapshot();
      this.onTierChange?.({ previousTier: prevTier, tier: nextTier, snapshot });
      if (nextTier === "warning") this.onWarning?.(snapshot);
      else if (nextTier === "downgrade") this.onDowngrade?.(snapshot);
      else if (nextTier === "hard_cap") this.onHardCap?.(snapshot);
    }
  }

  /** Return a defensive snapshot of current cumulative usage and tier state. */
  getSnapshot(): SwarmBudgetSnapshot {
    const totalTokens = this.promptTokens + this.completionTokens;
    const usageSource: SwarmBudgetSnapshot["usageSource"] =
      this.sawProviderUsage && this.sawEstimatedUsage
        ? "mixed"
        : this.sawProviderUsage
          ? "provider"
          : "estimated";

    const workerUsageObj: Record<string, RunnerUsage> = {};
    for (const [id, u] of this.workerUsage.entries()) {
      workerUsageObj[id] = { ...u };
    }

    return {
      tier: this.tier,
      ratio: this.computeRatio(),
      totalTokens,
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      cachedTokens: this.cachedTokens,
      totalCostUsd: this.totalCostUsd,
      ...(this.maxTotalTokens !== undefined ? { maxTotalTokens: this.maxTotalTokens } : {}),
      ...(this.maxCostUsd !== undefined ? { maxCostUsd: this.maxCostUsd } : {}),
      usageSource,
      aborted: this.abortController.signal.aborted,
      workerUsage: workerUsageObj,
    };
  }
}
