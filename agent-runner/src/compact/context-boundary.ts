export interface CompactionBoundaryOptions {
  /**
   * When compacting an in-progress turn with multiple completed tool batches,
   * keep up to this many most-recent completed tool batches verbatim in `tail`.
   * Defaults to 0 (compact the entire in-progress turn into `prefix`).
   */
  keepRecentToolBatches?: number;
  /**
   * Optional predicate inspected on the candidate preserved `tail` of an
   * in-progress turn. Returning `true` drops the tail into `prefix` (tail=[])
   * so duplicate or dead-prefix-poisoned batches are never carried verbatim
   * across compaction boundaries.
   */
  shouldDropTail?: (
    tail: readonly Record<string, unknown>[],
    prefix: readonly Record<string, unknown>[],
  ) => boolean;
}

function hasValidToolPairs(span: readonly Record<string, unknown>[]): boolean {
  const calls = new Set<string>(), results = new Set<string>();
  for (const message of span) {
    if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (!call || typeof call !== "object" || typeof (call as { id?: unknown }).id !== "string") return false;
        const id = (call as { id: string }).id;
        if (calls.has(id)) return false;
        calls.add(id);
      }
    }
    if (message.role === "tool") {
      if (typeof message.tool_call_id !== "string" || !calls.has(message.tool_call_id) || results.has(message.tool_call_id)) return false;
      results.add(message.tool_call_id);
    }
  }
  return calls.size === results.size && ![...calls].some(id => !results.has(id));
}

/** Select complete past turns, or a complete in-progress tool sequence when needed. */
export function selectCompactionBoundary(
  messages: readonly Record<string, unknown>[],
  options?: CompactionBoundaryOptions,
): { prefix: Record<string, unknown>[]; tail: Record<string, unknown>[] } | null {
  let lastUser = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]!.role === "user") { lastUser = index; break; }
  }
  const compactCurrent = lastUser >= 0 && messages.slice(lastUser + 1).some(message => message.role === "tool");
  if (lastUser < 0 || (lastUser === 0 && !compactCurrent)) return null;

  const fullPrefix = compactCurrent ? messages : messages.slice(0, lastUser);
  if (!hasValidToolPairs(fullPrefix)) return null;

  if (!compactCurrent) {
    return { prefix: [...fullPrefix], tail: [...messages.slice(lastUser)] };
  }

  const keepBatches = Math.max(0, Math.floor(options?.keepRecentToolBatches ?? 0));
  if (keepBatches > 0) {
    const batchStarts: number[] = [];
    for (let i = lastUser + 1; i < messages.length; i++) {
      const message = messages[i]!;
      if (message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
        batchStarts.push(i);
      }
    }
    if (batchStarts.length > keepBatches) {
      const splitAt = batchStarts[batchStarts.length - keepBatches]!;
      const prefix = messages.slice(0, splitAt);
      const tail = messages.slice(splitAt);
      if (hasValidToolPairs(prefix) && hasValidToolPairs(tail) && !options?.shouldDropTail?.(tail, prefix)) {
        return { prefix: [...prefix], tail: [...tail] };
      }
    } else if (lastUser > 0) {
      const prefix = messages.slice(0, lastUser);
      const tail = messages.slice(lastUser);
      if (hasValidToolPairs(prefix) && hasValidToolPairs(tail) && !options?.shouldDropTail?.(tail, prefix)) {
        return { prefix: [...prefix], tail: [...tail] };
      }
    }
  }

  return { prefix: [...messages], tail: [] };
}
