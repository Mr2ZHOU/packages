import type { CompactSegment, SegmentSummary } from "@zero/agent-types";

export interface KeyInfoItem {
  type: "file-path" | "url" | "statistic" | "task-status" | "role-name" | "decision" | "error";
  value: string;
  context: string;
}

const EXTRACTION_RULES: Array<{ type: KeyInfoItem["type"]; pattern: RegExp }> = [
  { type: "file-path", pattern: /[a-zA-Z]:\[\w\s.-]+(?:\[\w\s.-]+)*\.[a-zA-Z]{2,}/g },
  { type: "url", pattern: /https?:\/\/[^\s)"'\]]+/g },
  { type: "statistic", pattern: /\d+[.%]\s*(?:success|fail|error|complete|rate|accuracy|coverage|score)/gi },
  { type: "statistic", pattern: /(?:success|fail|error|complete|rate)\s*:?\s*\d+[.%]/gi },
  { type: "task-status", pattern: /\b(?:pending|in_progress|completed|blocked|failed|cancelled)\b/gi },
  { type: "role-name", pattern: /\b(?:ceo|researcher|writer|analyst|reviewer|miner|agent)\b/gi },
  { type: "decision", pattern: /(?:decided|chosen|selected|opted for|went with)\s+[^.]+/gi },
  { type: "error", pattern: /(?:error|exception|fail|timeout|rejected|denied):?\s+[^.]+/gi },
];

export class SummaryQualityChecker {
  extractKeyInfo(segment: CompactSegment): KeyInfoItem[] {
    const items: KeyInfoItem[] = [];
    const seen = new Set<string>();

    for (const msg of segment.messages) {
      const text = typeof msg.content === "string" ? msg.content : msg.content.map((b) => {
        if (b.type === "text") return b.text;
        return "";
      }).join(" ");

      for (const rule of EXTRACTION_RULES) {
        rule.pattern.lastIndex = 0;
        let match;
        while ((match = rule.pattern.exec(text)) !== null) {
          const key = rule.type + ":" + match[0].slice(0, 50);
          if (!seen.has(key)) {
            seen.add(key);
            const start = Math.max(0, match.index - 30);
            const end = Math.min(text.length, match.index + match[0].length + 30);
            items.push({
              type: rule.type,
              value: match[0],
              context: (start > 0 ? "..." : "") + text.slice(start, end) + (end < text.length ? "..." : ""),
            });
          }
        }
      }
    }

    return items;
  }

  checkCompleteness(keyInfo: KeyInfoItem[], summary: string): string[] {
    const missing: string[] = [];
    for (const item of keyInfo) {
      if (!summary.includes(item.value.slice(0, 30))) {
        missing.push(item.value);
      }
    }
    return missing.slice(0, 5);
  }

  amendSummary(summary: string, missingItems: string[]): string {
    if (missingItems.length === 0) return summary;
    return summary + "\n\n[additional context] " + missingItems.join("; ");
  }

  verifyAndAmend(segment: CompactSegment, segmentSummary: SegmentSummary): SegmentSummary {
    const keyInfo = this.extractKeyInfo(segment);
    const missing = this.checkCompleteness(keyInfo, segmentSummary.summary);
    if (missing.length > 0) {
      const amended = this.amendSummary(segmentSummary.summary, missing);
      return {
        ...segmentSummary,
        summary: amended,
        message: {
          role: "user" as const,
          content: "[context_summary] (quality-checked) " + amended + "\n",
        },
      };
    }
    return segmentSummary;
  }
}
