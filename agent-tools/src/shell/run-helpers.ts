import {
  combineOutput,
  formatProgressFooter,
  type ManagedProcessResult,
} from "../shared/run-process.js";
import type { ExecResult } from "./types.js";

export function formatTimeoutHints(
  output: string,
  r: Pick<ManagedProcessResult, "idleTimedOut" | "timedOut" | "overflowed">,
  idleTimeoutMs: number,
  timeoutMs: number,
): string {
  let next = output;
  if (r.idleTimedOut) {
    next +=
      (next ? "\n" : "") +
      `[idle-timeout] No output for ${(idleTimeoutMs / 1000).toFixed(0)}s; command was likely stuck — sent SIGTERM (SIGKILL in 2s)`;
  } else if (r.timedOut) {
    next +=
      (next ? "\n" : "") +
      `[timeout] Reached max ${(timeoutMs / 1000).toFixed(0)}s; sent SIGTERM (SIGKILL in 2s)`;
  }
  if (r.overflowed) {
    next += (next ? "\n" : "") + "[overflow] Output exceeded 1MiB, process killed";
  }
  return next;
}

export function toExecResult(
  r: ManagedProcessResult,
  idleTimeoutMs: number,
  timeoutMs: number,
): ExecResult {
  const output = formatTimeoutHints(combineOutput(r), r, idleTimeoutMs, timeoutMs);
  return {
    success: r.success,
    output: output.trim() || "(no output)",
    exitCode: r.exitCode,
    signal: r.signal,
    timedOut: r.timedOut,
    idleTimedOut: r.idleTimedOut,
    spawnError: r.spawnError,
    progressFooter: formatProgressFooter(r),
  };
}
