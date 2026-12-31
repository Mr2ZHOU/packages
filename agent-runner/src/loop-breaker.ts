/**
 * Universal tool-agnostic sliding-window duplicate & prefix/target-thrashing loop breaker.
 *
 * Operates uniformly inside OpenAiRunner for BOTH `depth === 0` main chat runs
 * and delegated sub-agents / Swarm workers. Unlike read-only caches, its rolling
 * history is NEVER cleared by mutating tool calls or context compactions (only
 * reset when the user explicitly sends a new live steering message).
 */

export type LoopBreakerKind =
  | "canonical_duplicate"
  | "post_compact_reread"
  | "shared_prefix_thrashing"
  | "low_unique_target_ratio"
  | "consecutive_error_loop";

export type LoopBreakerAction =
  | "dedup_stub"
  | "steer_warning"
  | "force_final_synthesis";

export interface LoopBreakerEvent {
  readonly timestamp: string;
  readonly atToolIndex: number;
  readonly kind: LoopBreakerKind;
  readonly action: LoopBreakerAction;
  readonly detail: string;
}

export interface LoopBreakerConfig {
  readonly windowSize?: number;
  readonly dupWindowSize?: number;
  readonly dupBreakThreshold?: number;
  readonly postCompactBreakThreshold?: number;
  readonly prefixMinChars?: number;
  readonly prefixWindowSize?: number;
  readonly prefixWarnThreshold?: number;
  readonly prefixBreakThreshold?: number;
  readonly minCallsForTargetRatio?: number;
  readonly minUniqueTargetRatio?: number;
  readonly activeDupBreakCount?: number;
  readonly sameErrorWarnThreshold?: number;
  readonly sameErrorBreakThreshold?: number;
  readonly consecutiveErrorWarnThreshold?: number;
  readonly consecutiveErrorBreakThreshold?: number;
}

export interface ResolvedLoopBreakerConfig {
  readonly windowSize: number;
  readonly dupWindowSize: number;
  readonly dupBreakThreshold: number;
  readonly postCompactBreakThreshold: number;
  readonly prefixMinChars: number;
  readonly prefixWindowSize: number;
  readonly prefixWarnThreshold: number;
  readonly prefixBreakThreshold: number;
  readonly minCallsForTargetRatio: number;
  readonly minUniqueTargetRatio: number;
  readonly activeDupBreakCount: number;
  readonly sameErrorWarnThreshold: number;
  readonly sameErrorBreakThreshold: number;
  readonly consecutiveErrorWarnThreshold: number;
  readonly consecutiveErrorBreakThreshold: number;
}

export const DEFAULT_LOOP_BREAKER_CONFIG: ResolvedLoopBreakerConfig = {
  windowSize: 20,
  dupWindowSize: 15,
  dupBreakThreshold: 5,
  postCompactBreakThreshold: 3,
  prefixMinChars: 40,
  prefixWindowSize: 12,
  prefixWarnThreshold: 6,
  prefixBreakThreshold: 8,
  minCallsForTargetRatio: 12,
  minUniqueTargetRatio: 0.30,
  activeDupBreakCount: 6,
  sameErrorWarnThreshold: 3,
  sameErrorBreakThreshold: 5,
  consecutiveErrorWarnThreshold: 4,
  consecutiveErrorBreakThreshold: 6,
};

export interface LoopBreakerCallInput {
  readonly atToolIndex: number;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly canonicalKey: string;
  readonly targetKey: string;
  readonly isReadOnly: boolean;
  readonly isNonMutatingMeta: boolean;
  readonly isShell: boolean;
  readonly rawShellCommand?: string;
  readonly strippedNoopPrefixes?: number;
  readonly wasActiveDup?: boolean;
  readonly activeDupHitCount?: number;
  readonly wasPostCompactRepeat?: boolean;
  readonly succeeded?: boolean;
  readonly errorSignature?: string;
  readonly stateChanged?: boolean;
}

export interface LoopBreakerCallOutcome {
  readonly warning?: string;
  readonly poisoned: boolean;
  readonly events: LoopBreakerEvent[];
}

export interface LoopBreakerBatchDecision {
  readonly shouldForceSynthesis: boolean;
  readonly reason?: string;
  readonly steeringWarning?: string;
  readonly events: LoopBreakerEvent[];
}

export interface LoopBreakerProgressHealth {
  readonly recentCalls: number;
  readonly recentFailures: number;
  readonly consecutiveFailures: number;
  readonly recentDuplicates: number;
  readonly uniqueTargets: number;
  readonly stateEpoch: number;
  readonly stateEpochAdvancesSince: number;
  readonly recentSteerWarnings: number;
}

interface WindowEntry {
  readonly atToolIndex: number;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly canonicalKey: string;
  readonly scopedKey: string;
  readonly targetKey: string;
  readonly stateEpoch: number;
  readonly isReadOnly: boolean;
  readonly isNonMutatingMeta: boolean;
  readonly isShell: boolean;
  readonly rawShellCommand?: string;
  readonly strippedNoopPrefixes: number;
  readonly wasDuplicate: boolean;
  readonly succeeded: boolean;
  readonly errorSignature?: string;
}

export function normalizeErrorSignature(raw: string | undefined): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  return raw
    .replace(/[0-9a-f]{7,64}/gi, "<sha>")
    .replace(/\b\d+\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

export class UniversalLoopBreaker {
  readonly config: ResolvedLoopBreakerConfig;
  private window: WindowEntry[] = [];
  private readonly allEvents: LoopBreakerEvent[] = [];
  private readonly poisonedCallIds = new Set<string>();
  private prefixWarned = false;
  private targetRatioWarned = false;
  private errorLoopWarned = false;
  private stateEpoch = 0;
  private lastMutationRawKey: string | null = null;
  private consecutiveFailures = 0;

  constructor(config?: LoopBreakerConfig) {
    this.config = {
      windowSize: Math.max(5, config?.windowSize ?? DEFAULT_LOOP_BREAKER_CONFIG.windowSize),
      dupWindowSize: Math.max(3, config?.dupWindowSize ?? DEFAULT_LOOP_BREAKER_CONFIG.dupWindowSize),
      dupBreakThreshold: Math.max(2, config?.dupBreakThreshold ?? DEFAULT_LOOP_BREAKER_CONFIG.dupBreakThreshold),
      postCompactBreakThreshold: Math.max(2, config?.postCompactBreakThreshold ?? DEFAULT_LOOP_BREAKER_CONFIG.postCompactBreakThreshold),
      prefixMinChars: Math.max(10, config?.prefixMinChars ?? DEFAULT_LOOP_BREAKER_CONFIG.prefixMinChars),
      prefixWindowSize: Math.max(4, config?.prefixWindowSize ?? DEFAULT_LOOP_BREAKER_CONFIG.prefixWindowSize),
      prefixWarnThreshold: Math.max(2, config?.prefixWarnThreshold ?? DEFAULT_LOOP_BREAKER_CONFIG.prefixWarnThreshold),
      prefixBreakThreshold: Math.max(3, config?.prefixBreakThreshold ?? DEFAULT_LOOP_BREAKER_CONFIG.prefixBreakThreshold),
      minCallsForTargetRatio: Math.max(4, config?.minCallsForTargetRatio ?? DEFAULT_LOOP_BREAKER_CONFIG.minCallsForTargetRatio),
      minUniqueTargetRatio: config?.minUniqueTargetRatio ?? DEFAULT_LOOP_BREAKER_CONFIG.minUniqueTargetRatio,
      activeDupBreakCount: Math.max(2, config?.activeDupBreakCount ?? DEFAULT_LOOP_BREAKER_CONFIG.activeDupBreakCount),
      sameErrorWarnThreshold: Math.max(2, config?.sameErrorWarnThreshold ?? DEFAULT_LOOP_BREAKER_CONFIG.sameErrorWarnThreshold),
      sameErrorBreakThreshold: Math.max(3, config?.sameErrorBreakThreshold ?? DEFAULT_LOOP_BREAKER_CONFIG.sameErrorBreakThreshold),
      consecutiveErrorWarnThreshold: Math.max(2, config?.consecutiveErrorWarnThreshold ?? DEFAULT_LOOP_BREAKER_CONFIG.consecutiveErrorWarnThreshold),
      consecutiveErrorBreakThreshold: Math.max(3, config?.consecutiveErrorBreakThreshold ?? DEFAULT_LOOP_BREAKER_CONFIG.consecutiveErrorBreakThreshold),
    };
  }

  /** Record a single tool call in the rolling window and produce per-call events/warnings. */
  recordCall(input: LoopBreakerCallInput): LoopBreakerCallOutcome {
    const events: LoopBreakerEvent[] = [];
    const strippedNoopPrefixes = input.strippedNoopPrefixes ?? 0;
    const succeeded = input.succeeded !== false;
    const errorSignature = !succeeded ? normalizeErrorSignature(input.errorSignature) : undefined;
    const isMutating = !input.isReadOnly && !input.isNonMutatingMeta;
    const recentDupSlice = this.window.slice(-this.config.dupWindowSize);

    // Epoch-scoped duplicate check:
    // - Within the same workspace stateEpoch, identical canonicalKeys count as duplicates.
    // - Repeating the exact same mutating call back-to-back (matching lastMutationRawKey) STILL counts
    //   as a duplicate and NEVER advances stateEpoch, preserving protection against blind edit/command loops.
    // - Conversely, when a DISTINCT mutating action succeeds (e.g., switching to branch #2 or editing file #2),
    //   stateEpoch advances so subsequent inspection/cherry-pick/test calls on the new state are NOT false positives!
    const isBackToBackSameMutation = isMutating && this.lastMutationRawKey === input.canonicalKey;
    const scopedKey = `${this.stateEpoch}::${input.canonicalKey}`;
    const priorSameKeyCount = isBackToBackSameMutation
      ? recentDupSlice.filter(e => e.canonicalKey === input.canonicalKey).length
      : recentDupSlice.filter(e => e.scopedKey === scopedKey).length;
    const wasDuplicate = Boolean(input.wasActiveDup || input.wasPostCompactRepeat || priorSameKeyCount > 0);
    let warning: string | undefined;
    let poisoned = Boolean(input.wasActiveDup || input.wasPostCompactRepeat || strippedNoopPrefixes > 0);

    const pushEvent = (kind: LoopBreakerKind, action: LoopBreakerAction, detail: string): void => {
      const ev: LoopBreakerEvent = {
        timestamp: new Date().toISOString(),
        atToolIndex: input.atToolIndex,
        kind,
        action,
        detail,
      };
      this.allEvents.push(ev);
      events.push(ev);
    };

    if (input.wasActiveDup) {
      const hit = input.activeDupHitCount ?? (priorSameKeyCount + 1);
      if (hit >= 3) {
        warning = `检测到同一规范查询已在当前上下文内重复调用 ${hit} 次（${input.toolName}）。请停止重复调用，直接利用前文已有证据推进或汇总结论。`;
        pushEvent("canonical_duplicate", "steer_warning", `${input.toolName} repeated ${hit}x in active window`);
      } else {
        pushEvent("canonical_duplicate", "dedup_stub", `${input.toolName} deduplicated (hit #${hit})`);
      }
    } else if (isMutating && priorSameKeyCount >= 2) {
      // 3rd identical non-readonly / script call within rolling dup window -> steering warning
      warning = `检测到工具 ${input.toolName} 以完全相同的参数在近期连续调用 ${priorSameKeyCount + 1} 次。请勿重复执行相同操作，先核查前序输出或调整思路。`;
      pushEvent("canonical_duplicate", "steer_warning", `${input.toolName} repeated ${priorSameKeyCount + 1}x in rolling window`);
      poisoned = true;
    }

    if (strippedNoopPrefixes > 0) {
      poisoned = true;
    }

    if (!input.isNonMutatingMeta) {
      if (succeeded) {
        this.consecutiveFailures = 0;
        this.errorLoopWarned = false;
      } else {
        this.consecutiveFailures++;
        poisoned = true;
      }
    }

    const entryEpoch = this.stateEpoch;
    this.window.push({
      atToolIndex: input.atToolIndex,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      canonicalKey: input.canonicalKey,
      scopedKey,
      targetKey: input.targetKey,
      stateEpoch: entryEpoch,
      isReadOnly: input.isReadOnly,
      isNonMutatingMeta: input.isNonMutatingMeta,
      isShell: input.isShell,
      ...(input.rawShellCommand !== undefined ? { rawShellCommand: input.rawShellCommand } : {}),
      strippedNoopPrefixes,
      wasDuplicate,
      succeeded,
      ...(errorSignature ? { errorSignature } : {}),
    });
    if (this.window.length > this.config.windowSize) {
      this.window.splice(0, this.window.length - this.config.windowSize);
    }

    // Advance workspace stateEpoch ONLY when a distinct, non-duplicate mutating action actually succeeded.
    if (isMutating && succeeded && !wasDuplicate && input.stateChanged !== false) {
      this.stateEpoch++;
      this.lastMutationRawKey = input.canonicalKey;
    }

    if (poisoned) {
      this.poisonedCallIds.add(input.toolCallId);
    }

    return { ...(warning ? { warning } : {}), poisoned, events };
  }

  /**
   * Evaluate batch-level loop conditions after a completed round of tool calls.
   */
  evaluateBatch(state: {
    readonly atToolIndex: number;
    readonly compactionCount: number;
    readonly repeatedPostCompactReads: number;
    readonly newUniqueReadsSinceCompact: number;
    readonly activeDupCount: number;
    readonly batchToolCallIds: readonly string[];
  }): LoopBreakerBatchDecision {
    const events: LoopBreakerEvent[] = [];
    const emit = (kind: LoopBreakerKind, action: LoopBreakerAction, detail: string): void => {
      const ev: LoopBreakerEvent = {
        timestamp: new Date().toISOString(),
        atToolIndex: state.atToolIndex,
        kind,
        action,
        detail,
      };
      this.allEvents.push(ev);
      events.push(ev);
    };

    // 1. Consecutive / repeating error loop detection (catches failing tool dead loops fast!)
    const errorSlice = this.window.slice(-this.config.dupWindowSize).filter(e => !e.isNonMutatingMeta && !e.succeeded);
    let maxSameErrorCount = 0;
    let maxSameErrorSample = "";
    const errorBuckets = new Map<string, number>();
    for (const e of errorSlice) {
      if (!e.errorSignature) continue;
      const bucket = `${e.toolName}::${e.errorSignature}`;
      const next = (errorBuckets.get(bucket) ?? 0) + 1;
      errorBuckets.set(bucket, next);
      if (next > maxSameErrorCount) {
        maxSameErrorCount = next;
        maxSameErrorSample = `${e.toolName}: ${e.errorSignature}`;
      }
    }
    if (
      this.consecutiveFailures >= this.config.consecutiveErrorBreakThreshold
      || maxSameErrorCount >= this.config.sameErrorBreakThreshold
    ) {
      for (const id of state.batchToolCallIds) this.poisonedCallIds.add(id);
      const detail = maxSameErrorCount >= this.config.sameErrorBreakThreshold
        ? `相同工具报错在最近窗口内重复 ${maxSameErrorCount} 次（${maxSameErrorSample}）`
        : `连续 ${this.consecutiveFailures} 次工具调用均失败`;
      emit("consecutive_error_loop", "force_final_synthesis", detail);
      return { shouldForceSynthesis: true, reason: detail, events };
    }
    if (
      !this.errorLoopWarned
      && (
        this.consecutiveFailures >= this.config.consecutiveErrorWarnThreshold
        || maxSameErrorCount >= this.config.sameErrorWarnThreshold
      )
    ) {
      this.errorLoopWarned = true;
      const detail = maxSameErrorCount >= this.config.sameErrorWarnThreshold
        ? `相同工具报错已重复 ${maxSameErrorCount} 次（${maxSameErrorSample}）`
        : `已连续 ${this.consecutiveFailures} 次工具调用失败`;
      emit("consecutive_error_loop", "steer_warning", detail);
      return {
        shouldForceSynthesis: false,
        steeringWarning: `[系统纠偏提示] ${detail}。请立即停止盲目重试同一失败路径，先检查报错里的结构化原因/hint 更换替代方案；若属于环境或权限阻塞，请如实向用户汇报阻塞原因。`,
        events,
      };
    }

    // 2. Post-compaction canonical re-read threshold
    if (
      state.compactionCount > 0 &&
      state.repeatedPostCompactReads >= this.config.postCompactBreakThreshold &&
      state.repeatedPostCompactReads >= state.newUniqueReadsSinceCompact
    ) {
      const detail = `压缩后规范重复读取 ${state.repeatedPostCompactReads} 次（新增唯一读取 ${state.newUniqueReadsSinceCompact} 次）`;
      emit("post_compact_reread", "force_final_synthesis", detail);
      return { shouldForceSynthesis: true, reason: detail, events };
    }

    // 3. Active-window duplicate count or rolling-window duplicate threshold
    const dupSlice = this.window.slice(-this.config.dupWindowSize);
    const rollingDupCount = dupSlice.filter(e => e.wasDuplicate).length;
    if (state.activeDupCount >= this.config.activeDupBreakCount || rollingDupCount >= this.config.dupBreakThreshold) {
      const detail = `最近 ${dupSlice.length} 次调用内累计规范重复 ${rollingDupCount} 次（同窗去重 ${state.activeDupCount} 次）`;
      emit("canonical_duplicate", "force_final_synthesis", detail);
      return { shouldForceSynthesis: true, reason: detail, events };
    }

    // 4. Shared long command-prefix thrashing across recent shell calls
    const shellCalls = this.window.filter(e => e.isShell && typeof e.rawShellCommand === "string").slice(-this.config.prefixWindowSize);
    if (shellCalls.length > 0) {
      const prefixBuckets = new Map<string, WindowEntry[]>();
      let strippedNoopCount = 0;
      for (const entry of shellCalls) {
        if (entry.strippedNoopPrefixes > 0) strippedNoopCount++;
        const trimmed = entry.rawShellCommand!.trim();
        if (trimmed.length >= this.config.prefixMinChars) {
          const bucketKey = trimmed.slice(0, this.config.prefixMinChars);
          const list = prefixBuckets.get(bucketKey) ?? [];
          list.push(entry);
          prefixBuckets.set(bucketKey, list);
        }
      }

      let maxPrefixCount = 0;
      let maxBucketEntries: WindowEntry[] = [];
      let maxPrefixSample = "";
      for (const [prefix, entries] of prefixBuckets.entries()) {
        if (entries.length > maxPrefixCount) {
          maxPrefixCount = entries.length;
          maxBucketEntries = entries;
          maxPrefixSample = prefix;
        }
      }

      if (maxPrefixCount >= this.config.prefixBreakThreshold) {
        for (const e of maxBucketEntries) this.poisonedCallIds.add(e.toolCallId);
        const detail = `最近 ${shellCalls.length} 次 Shell 调用中有 ${maxPrefixCount} 次共享 ≥${this.config.prefixMinChars} 字符前导前缀（${maxPrefixSample}…）`;
        if (this.prefixWarned) {
          emit("shared_prefix_thrashing", "force_final_synthesis", detail);
          return { shouldForceSynthesis: true, reason: detail, events };
        }
        // First time crossing break threshold (e.g. single large parallel batch): warn once, break next round if continued
        this.prefixWarned = true;
        emit("shared_prefix_thrashing", "steer_warning", detail);
        return {
          shouldForceSynthesis: false,
          steeringWarning: `[系统纠偏提示] 检测到 Shell 命令出现异常重复前缀（${detail}）。请立即去除多余的固定前缀（如 \`> /dev/null &&\`），停止重复读取相同文件，直接推进未核验项或汇总最终结论。`,
          events,
        };
      }

      if (!this.prefixWarned && (maxPrefixCount >= this.config.prefixWarnThreshold || strippedNoopCount >= 3)) {
        for (const e of maxBucketEntries) this.poisonedCallIds.add(e.toolCallId);
        this.prefixWarned = true;
        const detail = maxPrefixCount >= this.config.prefixWarnThreshold
          ? `最近 ${shellCalls.length} 次 Shell 调用中有 ${maxPrefixCount} 次共享 ≥${this.config.prefixMinChars} 字符前导前缀`
          : `最近 ${shellCalls.length} 次 Shell 调用中有 ${strippedNoopCount} 次携带无效果 /dev/null 前缀`;
        emit("shared_prefix_thrashing", "steer_warning", detail);
        return {
          shouldForceSynthesis: false,
          steeringWarning: `[系统纠偏提示] 检测到异常命令前缀重复（${detail}）。请去除多余前缀并避免重复读取同一批文件；若持续重复，系统将强制进入最终综合收敛。`,
          events,
        };
      }
    }

    // 5. Low unique-target ratio across recent inspection / shell / script calls
    //    Epoch-scoped so multi-branch cherry-picks touching the same file across different branches stay healthy.
    const nonMetaCalls = this.window.filter(e => !e.isNonMutatingMeta);
    if (nonMetaCalls.length >= this.config.minCallsForTargetRatio) {
      const targetSlice = nonMetaCalls.slice(-this.config.minCallsForTargetRatio);
      const uniqueTargets = new Set(targetSlice.map(e => `${e.stateEpoch}::${e.toolName}::${e.targetKey}`));
      const ratio = uniqueTargets.size / targetSlice.length;
      if (ratio < this.config.minUniqueTargetRatio) {
        for (const id of state.batchToolCallIds) this.poisonedCallIds.add(id);
        const detail = `最近 ${targetSlice.length} 次检查调用仅覆盖 ${uniqueTargets.size} 个唯一目标（唯一目标比 ${(ratio * 100).toFixed(0)}% < ${(this.config.minUniqueTargetRatio * 100).toFixed(0)}%）`;
        emit("low_unique_target_ratio", "force_final_synthesis", detail);
        return { shouldForceSynthesis: true, reason: detail, events };
      }
      if (!this.targetRatioWarned && ratio < 0.35) {
        this.targetRatioWarned = true;
        const detail = `最近 ${targetSlice.length} 次检查调用唯一目标比偏低（${uniqueTargets.size}/${targetSlice.length} = ${(ratio * 100).toFixed(0)}%）`;
        emit("low_unique_target_ratio", "steer_warning", detail);
        return {
          shouldForceSynthesis: false,
          steeringWarning: `[系统纠偏提示] ${detail}。请停止在同一小组文件上反复重读，直接利用已核验证据推进下一模块或汇总最终结论。`,
          events,
        };
      }
    }

    return { shouldForceSynthesis: false, events };
  }

  /** Current workspace state-change epoch counter (monotonically increases on distinct successful mutations). */
  getStateEpoch(): number {
    return this.stateEpoch;
  }

  /** Assess recent rolling progress health for progress-aware adaptive budget extension. */
  getProgressHealth(sinceToolIndex: number, sinceStateEpoch: number): LoopBreakerProgressHealth {
    const recent = this.window.filter(e => !e.isNonMutatingMeta && e.atToolIndex > sinceToolIndex);
    const sample = recent.length > 0 ? recent : this.window.filter(e => !e.isNonMutatingMeta);
    const recentFailures = sample.filter(e => !e.succeeded).length;
    const recentDuplicates = sample.filter(e => e.wasDuplicate).length;
    const uniqueTargets = new Set(sample.map(e => `${e.stateEpoch}::${e.toolName}::${e.targetKey}`)).size;
    const recentSteerWarnings = this.allEvents.filter(
      ev => ev.atToolIndex > sinceToolIndex && ev.action === "steer_warning",
    ).length;
    return {
      recentCalls: sample.length,
      recentFailures,
      consecutiveFailures: this.consecutiveFailures,
      recentDuplicates,
      uniqueTargets,
      stateEpoch: this.stateEpoch,
      stateEpochAdvancesSince: Math.max(0, this.stateEpoch - sinceStateEpoch),
      recentSteerWarnings,
    };
  }

  /** Whether any tool_call_id in a compaction tail was flagged as duplicate or dead-prefix-poisoned. */
  isToolCallPoisoned(toolCallId: string): boolean {
    return this.poisonedCallIds.has(toolCallId);
  }

  /** Reset sliding window & escalation state ONLY on explicit user live steering. */
  resetOnUserSteering(): void {
    this.window = [];
    this.prefixWarned = false;
    this.targetRatioWarned = false;
    this.errorLoopWarned = false;
    this.consecutiveFailures = 0;
    this.lastMutationRawKey = null;
  }

  /** All loop-breaker events recorded during the run (for session telemetry). */
  getEvents(): LoopBreakerEvent[] {
    return [...this.allEvents];
  }
}
