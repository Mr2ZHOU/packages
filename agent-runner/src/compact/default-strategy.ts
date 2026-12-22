/**
 * DefaultCompactStrategy -- Default compression strategy implementation.
 */
import type { RunnerMessage, CompactParams, AnchorMark, CompactSegment, CompactStrategy } from "@zero/agent-types";
import { defaultPreserveAnchors, defaultPlanSegments } from "./segment-planner.js";

const DEFAULT_SUMMARY_SYSTEM = "You are a dialogue summarization assistant. Your task is to compress multi-round conversations into concise summaries while preserving core semantic points.\n\nRequirements:\n1. Preserve the user's key intent and requirements (do not lose original task goals)\n2. Preserve key decisions and conclusions (what the team decided)\n3. Preserve important tool outputs (file paths, code snippets, search results)\n4. Preserve unresolved issues or pending items\n5. Discard redundant intermediate steps, repeated tool calls, large code/text outputs\n6. If a previous segment tail is provided, ensure the summary connects semantically\n7. Use concise bullet points, do not re-state the original text\n\nOutput format: directly output the summary text, no headers or prefixes. Keep within 500 characters.";

export class DefaultCompactStrategy implements CompactStrategy {
  shouldCompact(messages: RunnerMessage[], tokenEstimate: number, params: CompactParams) {
    return tokenEstimate > params.threshold;
  }
  preserveAnchors(messages: RunnerMessage[], params: CompactParams) {
    return defaultPreserveAnchors(messages, params);
  }
  planSegments(messages: RunnerMessage[], anchors: AnchorMark, params: CompactParams) {
    return defaultPlanSegments(messages, anchors, params);
  }
  buildSummaryPrompt(segment: CompactSegment, _params: CompactParams) {
    const dialogText = segment.messages.map((m) => {
      const role = m.role === "assistant" ? "[assistant]" : "[user]";
      const content = typeof m.content === "string" ? m.content : m.content.map((b) => {
        if (b.type === "text") return b.text;
        if (b.type === "tool_use") return "[tool: " + b.name + "]";
        if (b.type === "tool_result") return "[result: " + b.content.slice(0, 200) + "]";
        return "[image]";
      }).join("\n");
      return "<" + role + "> " + content;
    }).join("\n\n");
    const user = segment.prevSegmentTail
      ? "## Previous segment tail\n" + segment.prevSegmentTail + "\n\n## Current segment\n" + dialogText + "\n\nPlease generate a summary of this segment, connecting with the previous one."
      : "## Current segment\n" + dialogText + "\n\nPlease generate a summary of this segment.";
    return { system: DEFAULT_SUMMARY_SYSTEM, user };
  }
}
