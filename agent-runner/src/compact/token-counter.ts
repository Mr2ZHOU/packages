import type { RunnerMessage } from "@zero/agent-types";
import { messageToText } from "./types.js";

const CJK_TOKENS_PER_CHAR = 1.8;
const ASCII_CHARS_PER_TOKEN = 4.0;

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
  return Math.ceil(cjkChars * CJK_TOKENS_PER_CHAR + asciiChars / ASCII_CHARS_PER_TOKEN);
}

export function countMessageTokens(msg: RunnerMessage): number {
  return estimateTokens(messageToText(msg));
}

export function countMessagesTokens(messages: RunnerMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += countMessageTokens(msg) + 4;
    if (total > 2_000_000) return total;
  }
  return total;
}
