/**
 * Generic retry utility with exponential backoff.
 *
 * Used to wrap network-dependent tool executions (web_search, github_search)
 * that may encounter transient failures (429, timeout, ECONNRESET).
 */

export interface RetryOptions {
  maxAttempts: number;
  backoffMs: number;
  backoffMultiplier: number;
  retryOn: (error: string) => boolean;
}

/**
 * Execute `fn` with retry. On failure, if `retryOn(error)` returns true
 * and attempts remain, waits (exponential backoff) and retries.
 *
 * @throws the last error if all attempts are exhausted or retryOn returns false.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: RetryOptions,
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt < opts.maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastError = e;
      const errorStr = e instanceof Error ? e.message : String(e);

      if (!opts.retryOn(errorStr) || attempt === opts.maxAttempts - 1) {
        throw e;
      }

      const delay = opts.backoffMs * Math.pow(opts.backoffMultiplier, attempt);
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  throw lastError;
}

/**
 * Default retry predicate for HTTP-like errors.
 * Matches common transient failure patterns.
 */
export function isTransientError(error: string): boolean {
  return (
    error.includes("429") ||
    error.includes("timeout") ||
    error.includes("ECONNRESET") ||
    error.includes("ECONNREFUSED") ||
    error.includes("ETIMEDOUT") ||
    error.includes("ENETUNREACH") ||
    error.includes("socket hang up") ||
    error.includes("503") ||
    error.includes("502")
  );
}