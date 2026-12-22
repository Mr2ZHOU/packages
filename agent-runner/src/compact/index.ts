import type { CompactorFactoryCtx } from "@zero/agent-types";
import type { SummaryLlmClient } from "./types.js";
import { SegmentCompactor } from "./segment-compactor.js";

export { DefaultCompactStrategy } from "./default-strategy.js";
export { estimateTokens, countMessageTokens, countMessagesTokens } from "./token-counter.js";
export { summarizeSegment, summarizeSegments, SUMMARY_PREFIX } from "./summarizer.js";
export { defaultPreserveAnchors, defaultPlanSegments, detectRoundBoundaries } from "./segment-planner.js";
export { SegmentCompactor } from "./segment-compactor.js";
export type { SummaryLlmClient, CompactorOptions } from "./types.js";

// Phase 4: Multi-strategy compaction
export { RoleAwareCompactStrategy } from "./role-aware-strategy.js";
export type { RoleCompactConfig } from "./role-aware-strategy.js";
export { TaskAwareCompactStrategy } from "./task-aware-strategy.js";
export type { TaskCompactConfig } from "./task-aware-strategy.js";
export { HybridCompactStrategy } from "./hybrid-strategy.js";

// Phase 4: Summary quality checker
export { SummaryQualityChecker } from "./summary-quality-checker.js";
export type { KeyInfoItem } from "./summary-quality-checker.js";

/** @deprecated Use SegmentCompactor instead. */
export { SegmentCompactor as ContextCompactor } from "./segment-compactor.js";

export function createSegmentCompactor(fctx: CompactorFactoryCtx): import("@zero/agent-types").Compactor {
  const strategy = fctx.strategy;
  if (!strategy) {
    throw new Error("SegmentCompactor requires a strategy in CompactorFactoryCtx");
  }
  return new SegmentCompactor(fctx, strategy);
}
