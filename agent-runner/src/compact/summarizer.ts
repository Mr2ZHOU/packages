import type { CompactSegment, CompactStrategy, CompactParams, SegmentSummary } from "@zero/agent-types";
import type { SummaryLlmClient } from "./types.js";
import { messageToText } from "./types.js";
import { SummaryQualityChecker } from "./summary-quality-checker.js";

export const SUMMARY_PREFIX = "[context_summary]";

const qualityChecker = new SummaryQualityChecker();

export async function summarizeSegment(
  segment: CompactSegment,
  strategy: CompactStrategy,
  params: CompactParams,
  llmClient: SummaryLlmClient,
  signal?: AbortSignal,
  enableQualityCheck = false,
): Promise<SegmentSummary> {
  const { system, user } = strategy.buildSummaryPrompt(segment, params);

  let summary: string;
  try {
    summary = await llmClient.complete(system, user, signal);
    summary = summary.trim();
    if (!summary) {
      summary = fallbackSummary(segment);
    }
  } catch (e) {
    summary = fallbackSummary(segment);
    console.warn("[compact] segment summary LLM call failed, using fallback:", e instanceof Error ? e.message : String(e));
  }

  const message = {
    role: "user" as const,
    content: SUMMARY_PREFIX + " (segment) " + summary + "\n",
  };

  const segmentSummary: SegmentSummary = {
    segmentIndex: segment.index,
    summary,
    message,
  };

  if (enableQualityCheck) {
    return await qualityChecker.verifyAndAmend(segment, segmentSummary);
  }

  return segmentSummary;
}

function fallbackSummary(segment: CompactSegment): string {
  const texts = segment.messages.map((m) => messageToText(m));
  const combined = texts.join("\n---\n");
  const maxChars = 2000;
  const truncated = combined.length > maxChars
    ? combined.slice(0, maxChars) + "...[truncated]"
    : combined;
  return "[fallback summary - LLM unavailable]\n" + truncated;
}

export async function summarizeSegments(
  segments: CompactSegment[],
  strategy: CompactStrategy,
  params: CompactParams,
  llmClient: SummaryLlmClient,
  signal?: AbortSignal,
  enableQualityCheck = false,
): Promise<SegmentSummary[]> {
  const results: SegmentSummary[] = [];
  for (const seg of segments) {
    if (signal?.aborted) break;
    const summary = await summarizeSegment(seg, strategy, params, llmClient, signal, enableQualityCheck);
    results.push(summary);
  }
  return results;
}
