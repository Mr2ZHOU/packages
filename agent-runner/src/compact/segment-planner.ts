/**
 * Segment planner.
 *
 * Responsibilities:
 * 1. Detect working window boundary (last N rounds preserved as-is)
 * 2. Mark pinned messages (user messages containing visual_context)
 * 3. Split compactable history messages by segmentSize rounds
 *
 * "Round" definition: one user message + the corresponding assistant response
 * (including tool call chain) counts as one round.
 * Segmentation is by round, not by message count, to ensure semantic completeness.
 */
import type { RunnerMessage, CompactParams, AnchorMark, CompactSegment, CompactStrategy } from "@zero/agent-types";
import { messageToText } from "./types.js";

function isPinnedMessage(msg: RunnerMessage): boolean {
  const text = messageToText(msg);
  return msg.role === "user" && text.includes("## visual context");
}

function isPreservationAnchor(msg: RunnerMessage, params: CompactParams): boolean {
  const rules = params.preservation;
  if (!rules) return false;
  const text = messageToText(msg);
  if (rules.preserveUserGoal && msg.role === "user" && /goal|目标|task|任务|要求/i.test(text)) return true;
  if (rules.preserveUserConstraints && /constraint|约束|限制|必须|禁止/i.test(text)) return true;
  if (rules.preservePendingTodos && /todo|待办|pending|in_progress|未完成/i.test(text)) return true;
  if (rules.preserveActiveToolState && /tool_use|tool_result|工具调用|工具结果/i.test(text)) return true;
  if (rules.preserveReferences && /(?:[A-Za-z]:[\\/]|\/(?:home|workspace|src|tmp)\/|\.(?:ts|js|json|md|py)\b)/.test(text)) return true;
  return false;
}

export function detectRoundBoundaries(messages: RunnerMessage[]): number[] {
  const boundaries: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "user") {
      boundaries.push(i);
    }
  }
  return boundaries;
}

export function defaultPreserveAnchors(
  messages: RunnerMessage[],
  params: CompactParams,
): AnchorMark {
  const roundStarts = detectRoundBoundaries(messages);
  const totalRounds = roundStarts.length;
  const workingRoundCount = Math.min(params.workingWindow, totalRounds);
  const workingWindowStartRound = Math.max(0, totalRounds - workingRoundCount);
  const workingWindowStart = workingRoundCount > 0
    ? roundStarts[workingWindowStartRound]
    : messages.length;

  const pinnedIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (isPinnedMessage(messages[i]) || isPreservationAnchor(messages[i], params)) {
      pinnedIndices.push(i);
    }
  }

  const preservedIndices = new Set<number>();
  for (let i = workingWindowStart; i < messages.length; i++) {
    preservedIndices.add(i);
  }
  for (const idx of pinnedIndices) {
    preservedIndices.add(idx);
  }

  return {
    preservedIndices: [...preservedIndices].sort((a, b) => a - b),
    workingWindowStart,
    pinnedIndices,
  };
}

export function defaultPlanSegments(
  messages: RunnerMessage[],
  anchors: AnchorMark,
  params: CompactParams,
): CompactSegment[] {
  const preserved = new Set(anchors.preservedIndices);
  const compactable: { idx: number; msg: RunnerMessage; roundIdx: number }[] = [];
  let currentRound = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "user") currentRound++;
    if (!preserved.has(i)) {
      compactable.push({ idx: i, msg: messages[i], roundIdx: Math.max(0, currentRound) });
    }
  }

  if (compactable.length === 0) return [];

  const segments: CompactSegment[] = [];
  let segStart = 0;
  let segStartRound = compactable[0].roundIdx;
  let segStartIdx = compactable[0].idx;

  for (let i = 1; i <= compactable.length; i++) {
    const item = compactable[i];
    const isLast = i === compactable.length;
    const roundDiff = isLast ? 0 : item.roundIdx - segStartRound;
    const shouldSplit = !isLast && roundDiff >= params.segmentSize;

    if (shouldSplit || isLast) {
      const segMessages = compactable.slice(segStart, i).map((c) => c.msg);
      const endIdx = isLast ? compactable[i - 1].idx + 1 : item.idx;
      segments.push({
        index: segments.length,
        messages: segMessages,
        startIdx: segStartIdx,
        endIdx,
        prevSegmentTail: undefined,
      });
      if (!isLast) {
        segStart = i;
        segStartRound = item.roundIdx;
        segStartIdx = item.idx;
      }
    }
  }

  for (let i = 1; i < segments.length; i++) {
    const prevMsgs = segments[i - 1].messages;
    const lastMsg = prevMsgs[prevMsgs.length - 1];
    if (lastMsg) {
      const tail = messageToText(lastMsg);
      segments[i].prevSegmentTail = tail.length > 200 ? tail.slice(0, 200) + "..." : tail;
    }
  }

  return segments;
}
