import type { AgentRunner, RunOptions, RunnerResult } from "@zero/agent-types";
import { LlmQuotaError } from "@zero/agent-types";
import type { OrchestratorRole } from "./role-contract.js";

export const DEFAULT_SWARM_MAX_CONCURRENT_LLM = 3;
export const DEFAULT_SWARM_BASE_BACKOFF_MS = 1_000;
export const DEFAULT_SWARM_MAX_BACKOFF_MS = 60_000;

export interface SwarmLlmGateBackoffEvent {
  provider: string;
  delayMs: number;
  backoffUntil: number;
  consecutiveRateLimits: number;
  reason: string;
}

export interface SwarmLlmGateOptions {
  /** Swarm-level default maximum concurrent in-flight LLM requests (default: 3). */
  maxConcurrentLlm?: number;
  /** Optional per-provider concurrency limits (overrides `maxConcurrentLlm` for named providers). */
  providerLimits?: Record<string, number>;
  /** Initial exponential backoff delay in ms when a 429/LlmQuotaError has no Retry-After (default: 1000). */
  baseBackoffMs?: number;
  /** Maximum backoff window in ms (default: 60000). */
  maxBackoffMs?: number;
  /** Optional jitter ratio in [0, 1] added to computed backoff (default: 0 for deterministic behavior). */
  jitterRatio?: number;
  /**
   * Optional automatic retry count inside `run()` when a call fails with 429 / LlmQuotaError
   * after triggering the global shared backoff window (default: 0 — rethrow to caller while
   * pausing all queued/subsequent workers).
   */
  maxRetries?: number;
  /** Callback fired whenever a global backoff window is triggered or extended. */
  onBackoff?: (event: SwarmLlmGateBackoffEvent) => void;
  /** Injectable clock for deterministic unit tests (default: `Date.now`). */
  now?: () => number;
  /** Injectable sleep for deterministic unit tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface SwarmLlmGateStats {
  provider: string;
  limit: number;
  activeCount: number;
  queuedCount: number;
  backoffUntil: number;
  isBackingOff: boolean;
  consecutiveRateLimits: number;
  totalAcquired: number;
  totalBackoffEvents: number;
}

interface GateWaiter {
  resolve: () => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

interface GateBucket {
  readonly provider: string;
  readonly limit: number;
  active: number;
  queue: GateWaiter[];
  backoffUntil: number;
  consecutiveRateLimits: number;
  totalAcquired: number;
  totalBackoffEvents: number;
}

const DEFAULT_BUCKET_KEY = "__default__";

function makeAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error(typeof signal?.reason === "string" ? signal.reason : "SwarmLlmGate wait aborted");
  err.name = "AbortError";
  return err;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(makeAbortError(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(makeAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function readRetryAfterHeader(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as Record<string, unknown>;
  const headers = record.headers;
  if (!headers || typeof headers !== "object") return undefined;
  if (typeof (headers as { get?: unknown }).get === "function") {
    const val = (headers as { get: (k: string) => string | null }).get("retry-after");
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  const obj = headers as Record<string, unknown>;
  const raw = obj["retry-after"] ?? obj["Retry-After"];
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return undefined;
}

export function isSwarmRateLimitError(err: unknown): boolean {
  if (err instanceof LlmQuotaError) return true;
  if (!err || typeof err !== "object") return false;
  const record = err as Record<string, unknown>;
  if (record.status === 429 || record.statusCode === 429) return true;
  const msg = typeof record.message === "string" ? record.message : "";
  if (/\b429\b|rate[ _-]?limit|too many requests|quota/i.test(msg)) return true;
  return false;
}

export function extractRetryAfterMs(err: unknown, nowMs: number): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as Record<string, unknown>;
  if (typeof record.retryAfterMs === "number" && Number.isFinite(record.retryAfterMs) && record.retryAfterMs > 0) {
    return record.retryAfterMs;
  }
  if (err instanceof LlmQuotaError && err.resetAt) {
    const parsed = Date.parse(err.resetAt);
    if (Number.isFinite(parsed) && parsed > nowMs) {
      return parsed - nowMs;
    }
  }
  const header = readRetryAfterHeader(err);
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.ceil(seconds * 1000);
    }
    const parsedDate = Date.parse(header);
    if (Number.isFinite(parsedDate) && parsedDate > nowMs) {
      return parsedDate - nowMs;
    }
  }
  return undefined;
}

/**
 * Swarm-level LLM concurrency semaphore and shared 429 / LlmQuotaError backoff gate.
 *
 * Prevents N concurrent Swarm workers sharing an API key from triggering RPM/TPM
 * resonance storms and thundering-herd retries.
 */
export class SwarmLlmGate {
  private readonly defaultLimit: number;
  private readonly providerLimits: Readonly<Record<string, number>>;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly jitterRatio: number;
  private readonly maxRetries: number;
  private readonly onBackoff?: (event: SwarmLlmGateBackoffEvent) => void;
  private readonly now: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly buckets = new Map<string, GateBucket>();

  constructor(opts: SwarmLlmGateOptions = {}) {
    this.defaultLimit = Math.max(1, Math.floor(opts.maxConcurrentLlm ?? DEFAULT_SWARM_MAX_CONCURRENT_LLM));
    this.providerLimits = opts.providerLimits ? { ...opts.providerLimits } : {};
    this.baseBackoffMs = Math.max(1, opts.baseBackoffMs ?? DEFAULT_SWARM_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, opts.maxBackoffMs ?? DEFAULT_SWARM_MAX_BACKOFF_MS);
    this.jitterRatio = Math.min(1, Math.max(0, opts.jitterRatio ?? 0));
    this.maxRetries = Math.max(0, Math.floor(opts.maxRetries ?? 0));
    this.onBackoff = opts.onBackoff;
    this.now = opts.now ?? (() => Date.now());
    this.sleepFn = opts.sleep ?? defaultSleep;
  }

  private getBucket(provider?: string): GateBucket {
    const key =
      provider && Object.prototype.hasOwnProperty.call(this.providerLimits, provider)
        ? provider
        : DEFAULT_BUCKET_KEY;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      const rawLimit = key === DEFAULT_BUCKET_KEY ? this.defaultLimit : this.providerLimits[key]!;
      bucket = {
        provider: key,
        limit: Math.max(1, Math.floor(rawLimit)),
        active: 0,
        queue: [],
        backoffUntil: 0,
        consecutiveRateLimits: 0,
        totalAcquired: 0,
        totalBackoffEvents: 0,
      };
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  private drain(bucket: GateBucket): void {
    while (bucket.active < bucket.limit && bucket.queue.length > 0) {
      const next = bucket.queue.shift();
      if (!next) break;
      next.cleanup();
      next.resolve();
      // Wake one waiter per available slot; it will re-check backoff & acquire.
      return;
    }
  }

  private waitForSlot(bucket: GateBucket, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(makeAbortError(signal));
    return new Promise<void>((resolve, reject) => {
      const waiter: GateWaiter = {
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };
      const onAbort = (): void => {
        const idx = bucket.queue.indexOf(waiter);
        if (idx >= 0) bucket.queue.splice(idx, 1);
        waiter.cleanup();
        reject(makeAbortError(signal));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      bucket.queue.push(waiter);
    });
  }

  /**
   * Manually trigger or extend the shared backoff window for a Swarm/provider bucket.
   */
  triggerBackoff(delayMs: number, opts?: { provider?: string; reason?: string }): number {
    const bucket = this.getBucket(opts?.provider);
    const nowMs = this.now();
    const clampedDelay = Math.min(this.maxBackoffMs, Math.max(1, Math.ceil(delayMs)));
    const targetUntil = nowMs + clampedDelay;
    bucket.backoffUntil = Math.max(bucket.backoffUntil, targetUntil);
    bucket.consecutiveRateLimits++;
    bucket.totalBackoffEvents++;
    this.onBackoff?.({
      provider: opts?.provider ?? bucket.provider,
      delayMs: clampedDelay,
      backoffUntil: bucket.backoffUntil,
      consecutiveRateLimits: bucket.consecutiveRateLimits,
      reason: opts?.reason ?? "rate_limit",
    });
    return bucket.backoffUntil;
  }

  /**
   * Record a rate-limit / quota error and activate the shared backoff window.
   */
  recordRateLimitError(err: unknown, provider?: string): number {
    const bucket = this.getBucket(provider);
    const nowMs = this.now();
    const explicitMs = extractRetryAfterMs(err, nowMs);
    const expMs = this.baseBackoffMs * Math.pow(2, bucket.consecutiveRateLimits);
    let delayMs = explicitMs ?? expMs;
    if (this.jitterRatio > 0 && explicitMs === undefined) {
      delayMs = delayMs * (1 + Math.random() * this.jitterRatio);
    }
    const reason = err instanceof Error ? err.message : String(err);
    return this.triggerBackoff(delayMs, { provider, reason });
  }

  /**
   * Acquire a concurrency permit, waiting for any active global backoff window first.
   * Caller MUST invoke the returned release function in a `finally` block.
   */
  async acquire(opts?: { provider?: string; signal?: AbortSignal }): Promise<() => void> {
    const bucket = this.getBucket(opts?.provider);
    while (true) {
      if (opts?.signal?.aborted) {
        throw makeAbortError(opts.signal);
      }
      const remaining = bucket.backoffUntil - this.now();
      if (remaining > 0) {
        await this.sleepFn(remaining, opts?.signal);
        continue;
      }
      if (bucket.active < bucket.limit) {
        bucket.active++;
        bucket.totalAcquired++;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          bucket.active = Math.max(0, bucket.active - 1);
          this.drain(bucket);
        };
      }
      await this.waitForSlot(bucket, opts?.signal);
    }
  }

  /**
   * Execute an async LLM operation guarded by the concurrency semaphore and
   * global shared backoff gate.
   */
  async run<T>(
    fn: () => Promise<T>,
    opts?: { provider?: string; signal?: AbortSignal; maxRetries?: number },
  ): Promise<T> {
    const maxRetries = opts?.maxRetries ?? this.maxRetries;
    let attempt = 0;
    while (true) {
      const release = await this.acquire({ provider: opts?.provider, signal: opts?.signal });
      try {
        const result = await fn();
        const bucket = this.getBucket(opts?.provider);
        if (this.now() >= bucket.backoffUntil) {
          bucket.consecutiveRateLimits = 0;
        }
        return result;
      } catch (err) {
        if (isSwarmRateLimitError(err)) {
          this.recordRateLimitError(err, opts?.provider);
          if (attempt < maxRetries && !opts?.signal?.aborted) {
            attempt++;
            continue;
          }
        }
        throw err;
      } finally {
        release();
      }
    }
  }

  /**
   * Wrap an `AgentRunner` so every `runner.run()` call passes through this gate.
   */
  wrapRunner(runner: AgentRunner, opts?: { provider?: string; maxRetries?: number }): AgentRunner {
    const provider = opts?.provider ?? runner.name;
    return {
      name: runner.name,
      run: (runOpts: RunOptions): Promise<RunnerResult> =>
        this.run(() => runner.run(runOpts), {
          provider,
          signal: runOpts.signal,
          maxRetries: opts?.maxRetries,
        }),
    };
  }

  /**
   * Wrap an `OrchestratorOpts["runnerFactory"]` so every runner produced for the
   * Swarm automatically shares this concurrency semaphore and backoff gate.
   */
  wrapRunnerFactory(
    factory: (role: OrchestratorRole) => AgentRunner | Promise<AgentRunner>,
    opts?: {
      resolveProvider?: (role: OrchestratorRole) => string | undefined;
      maxRetries?: number;
    },
  ): (role: OrchestratorRole) => Promise<AgentRunner> {
    return async (role: OrchestratorRole): Promise<AgentRunner> => {
      const runner = await factory(role);
      const provider = opts?.resolveProvider ? opts.resolveProvider(role) : runner.name;
      return this.wrapRunner(runner, { provider, maxRetries: opts?.maxRetries });
    };
  }

  /** Return current gate statistics for the default or named provider bucket. */
  getStats(provider?: string): SwarmLlmGateStats {
    const bucket = this.getBucket(provider);
    const nowMs = this.now();
    return {
      provider: bucket.provider,
      limit: bucket.limit,
      activeCount: bucket.active,
      queuedCount: bucket.queue.length,
      backoffUntil: bucket.backoffUntil,
      isBackingOff: bucket.backoffUntil > nowMs,
      consecutiveRateLimits: bucket.consecutiveRateLimits,
      totalAcquired: bucket.totalAcquired,
      totalBackoffEvents: bucket.totalBackoffEvents,
    };
  }
}
