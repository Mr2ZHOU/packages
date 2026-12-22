// Lightweight CJK-aware token estimator from agent-runner's compact module.
// Duplicated here to keep agent-orchestrator provider-agnostic (no dependency on agent-runner).

function isCJK(cp: number): boolean {
  return (
    (cp >= 0x4E00 && cp <= 0x9FFF) ||
    (cp >= 0x3400 && cp <= 0x4DBF) ||
    (cp >= 0x20000 && cp <= 0x2A6DF) ||
    (cp >= 0xF900 && cp <= 0xFAFF) ||
    (cp >= 0x3000 && cp <= 0x303F) ||
    (cp >= 0xFF00 && cp <= 0xFFEF) ||
    (cp >= 0x3040 && cp <= 0x309F) ||
    (cp >= 0x30A0 && cp <= 0x30FF) ||
    (cp >= 0xAC00 && cp <= 0xD7AF)
  );
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkChars = 0;
  let asciiChars = 0;
  for (let i = 0; i < text.length; i++) {
    const cp = text.codePointAt(i)!;
    if (isCJK(cp)) {
      cjkChars++;
      if (cp > 0xFFFF) i++;
    } else {
      asciiChars++;
    }
  }
  return Math.ceil(cjkChars * 1.8 + asciiChars / 4.0);
}
