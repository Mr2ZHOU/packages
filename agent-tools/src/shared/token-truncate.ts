/**
 * Token-aware output truncation.
 *
 * Replaces fixed-byte truncation with configurable strategies:
 *  - "head": keep the first N chars (default, for file reads)
 *  - "tail": keep the last N chars (for logs where the end matters)
 *  - "head-tail": keep head + tail with a truncation notice in between
 *    (for command output where errors appear at the end)
 */

export interface TruncationConfig {
  /** Soft limit in characters */
  maxChars: number;
  /** Truncation strategy */
  strategy: "head" | "tail" | "head-tail";
  /** For head-tail strategy: number of lines to preserve at the end */
  tailLines?: number;
}

/**
 * Truncate text according to the configured strategy.
 * If text fits within maxChars, returns it unchanged.
 */
export function smartTruncate(text: string, config: TruncationConfig): string {
  if (text.length <= config.maxChars) return text;

  if (config.strategy === "tail") {
    return "... [earlier output truncated]\n" + text.slice(-config.maxChars);
  }

  if (config.strategy === "head-tail") {
    const tailLines = config.tailLines ?? 20;
    const lines = text.split("\n");
    const tailPart = lines.slice(-tailLines).join("\n");

    // Reserve space for tail + separator
    const headBudget = config.maxChars - tailPart.length - 200;
    if (headBudget <= 0) {
      // Tail alone exceeds budget; just truncate tail
      return "... [output truncated]\n" + tailPart.slice(-config.maxChars);
    }

    const headPart = text.slice(0, headBudget);
    const truncatedCount = lines.length - tailLines;
    return (
      headPart +
      `\n... [${truncatedCount} lines truncated] ...\n\n` +
      tailPart
    );
  }

  // Default: head
  return text.slice(0, config.maxChars) + "\n... [truncated]";
}