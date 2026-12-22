import type { RunnerMessage, CompactStrategy, CompactParams, CompactResult, CompactEvent, Compactor, CompactorFactoryCtx } from "@zero/agent-types";
import type { SummaryLlmClient } from "./types.js";
import { countMessagesTokens } from "./token-counter.js";
import { summarizeSegments } from "./summarizer.js";

export class SegmentCompactor implements Compactor {
  private readonly llmClient: SummaryLlmClient;
  private readonly strategy: CompactStrategy;
  private readonly params: CompactParams;
  private readonly signal?: AbortSignal;
  private readonly onCompact?: (event: CompactEvent) => void;
  private readonly enableQualityCheck: boolean;

  constructor(fctx: CompactorFactoryCtx, strategy: CompactStrategy, enableQualityCheck = false) {
    this.llmClient = fctx.llmClient;
    this.params = fctx.params;
    this.signal = fctx.signal;
    this.onCompact = fctx.onCompact;
    this.strategy = strategy;
    this.enableQualityCheck = enableQualityCheck;
  }

  async compact(messages: RunnerMessage[]): Promise<CompactResult | null> {
    const beforeTokens = countMessagesTokens(messages);

    if (!this.strategy.shouldCompact(messages, beforeTokens, this.params)) {
      this.onCompact?.({ type: "skipped", reason: "below threshold" });
      return null;
    }

    this.onCompact?.({ type: "start", beforeTokens });

    const anchors = this.strategy.preserveAnchors(messages, this.params);
    const segments = this.strategy.planSegments(messages, anchors, this.params);

    if (segments.length === 0) {
      this.onCompact?.({ type: "skipped", reason: "no compactable segments", beforeTokens });
      return null;
    }

    const summaries = await summarizeSegments(
      segments, this.strategy, this.params,
      this.llmClient, this.signal, this.enableQualityCheck,
    );

    const { compactedIndices, resultMessages } = this.assembleMessages(messages, anchors, summaries, this.params);
    const afterTokens = countMessagesTokens(resultMessages);

    const result: CompactResult = {
      messages: resultMessages,
      summaries,
      compactedIndices,
      beforeTokens,
      afterTokens,
      segmentsCompacted: summaries.length,
      metadata: {
        strategy: this.strategy.constructor.name || "compact-strategy",
        removedMessageIds: compactedIndices.map((index) => `message-${index}`),
        preservedMessageIds: anchors.preservedIndices.map((index) => `message-${index}`),
        reclaimedTokens: Math.max(0, beforeTokens - afterTokens),
      },
    };

    this.onCompact?.({ type: "done", beforeTokens, afterTokens, segmentsCompacted: summaries.length });
    return result;
  }

  private assembleMessages(
    messages: RunnerMessage[],
    anchors: { preservedIndices: number[]; workingWindowStart: number; pinnedIndices: number[] },
    summaries: { message: RunnerMessage }[],
    params: CompactParams,
  ): { compactedIndices: number[]; resultMessages: RunnerMessage[] } {
    const isAppend = params.compactMode === 'append';
    const preserved = new Set(anchors.preservedIndices);
    const compactedIndices: number[] = [];
    for (let i = 0; i < messages.length; i++) {
      if (!preserved.has(i)) compactedIndices.push(i);
    }

    const resultMessages: RunnerMessage[] = [];

    if (isAppend) {
      // append 模式：保留所有原始消息，摘要追加到末尾
      // 先加入 pinned 消息（位于 working window 之前的）
      for (const idx of anchors.pinnedIndices) {
        if (idx < anchors.workingWindowStart) {
          resultMessages.push(messages[idx]);
        }
      }

      // 加入所有原始消息
      for (let i = 0; i < messages.length; i++) {
        resultMessages.push(messages[i]);
      }

      // 将摘要追加到末尾
      for (const s of summaries) {
        resultMessages.push(s.message);
      }
    } else {
      // replace 模式（现有行为）：用摘要替换被压缩的历史消息
      for (const idx of anchors.pinnedIndices) {
        if (idx < anchors.workingWindowStart) {
          resultMessages.push(messages[idx]);
        }
      }

      for (const s of summaries) {
        resultMessages.push(s.message);
      }

      for (let i = anchors.workingWindowStart; i < messages.length; i++) {
        resultMessages.push(messages[i]);
      }
    }

    return { compactedIndices, resultMessages };
  }
}
