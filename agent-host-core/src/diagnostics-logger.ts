/**
 * 跨双产品统一滚动 JSONL 诊断日志器、崩溃捕获与 Renderer/Updater 适配器
 * （platform-diagnostics-and-symbolication Tasks 2.1 / 2.2，design D2）。
 *
 * 硬约束：严禁 import electron（由 electron-guard.ts 守护）；对 Electron App /
 * BrowserWindow / Worker 仅使用结构类型接口。
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { release as osRelease } from "node:os";
import { join } from "node:path";

export type BuildProfile = "dev" | "internal-diag" | "release-protected";

export type DiagnosticsChannel = "main" | "worker" | "renderer" | "updater" | "remote";

export const DIAGNOSTICS_CHANNELS: readonly DiagnosticsChannel[] = [
  "main",
  "worker",
  "renderer",
  "updater",
  "remote",
];

export type LogLevel = "debug" | "info" | "warn" | "error";

const LOG_LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export const DEFAULT_MAX_LOG_FILE_BYTES = 10 * 1024 * 1024; // 10MB
export const DEFAULT_MAX_LOG_FILES = 5; // current + .1 ~ .4
export const DEFAULT_RENDERER_MAX_PAYLOAD_BYTES = 16 * 1024; // 16KB
export const DEFAULT_RENDERER_RATE_LIMIT_MAX = 20;
export const DEFAULT_RENDERER_RATE_LIMIT_WINDOW_MS = 10_000;

export interface BuildFingerprint {
  readonly product: string;
  readonly version: string;
  readonly buildId: string;
  readonly gitSha: string;
  readonly electronVersion: string;
  readonly arch: string;
  readonly profile: BuildProfile;
  readonly os: string;
  readonly pid: number;
  readonly startedAt: string;
}

export type BuildFingerprintInput = Partial<BuildFingerprint> & Pick<BuildFingerprint, "product">;

export function createBuildFingerprint(input: BuildFingerprintInput): BuildFingerprint {
  const electronVer =
    input.electronVersion ??
    (typeof process.versions?.electron === "string" && process.versions.electron.length > 0
      ? process.versions.electron
      : "none");
  return {
    product: input.product,
    version: input.version ?? "0.0.0",
    buildId: input.buildId ?? "dev-local",
    gitSha: input.gitSha ?? "unknown",
    electronVersion: electronVer,
    arch: input.arch ?? process.arch,
    profile: input.profile ?? "dev",
    os: input.os ?? `${process.platform}-${osRelease()}`,
    pid: input.pid ?? process.pid,
    startedAt: input.startedAt ?? new Date().toISOString(),
  };
}

export function defaultLogLevelForProfile(profile: BuildProfile): LogLevel {
  return profile === "release-protected" ? "info" : "debug";
}

export interface SerializedError {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly code?: string;
}

export interface DiagnosticsLogRecord {
  readonly ts: string;
  readonly level: LogLevel;
  readonly channel: DiagnosticsChannel;
  readonly event: string;
  readonly buildId: string;
  readonly msg?: string;
  readonly error?: SerializedError;
  readonly correlation?: Record<string, string>;
  readonly meta?: Record<string, unknown>;
}

export interface FingerprintHeaderRecord extends BuildFingerprint {
  readonly kind: "fingerprint";
  readonly ts: string;
  readonly channel: DiagnosticsChannel;
}

export interface LogEntryOptions {
  readonly msg?: string;
  readonly error?: unknown;
  readonly correlation?: Record<string, string>;
  readonly meta?: Record<string, unknown>;
}

export interface RollingJsonlLoggerOptions {
  /** 日志目录（通常为 <dataRoot>/logs） */
  readonly logsDir: string;
  readonly fingerprint: BuildFingerprint;
  /** 强制双层脱敏函数（传入共享 redactor.redact） */
  readonly redact: (text: string) => string;
  /** 单文件滚动上限（字节），默认 10MB */
  readonly maxFileBytes?: number;
  /** 每通道保留文件总数（含当前活跃文件），默认 5（*.jsonl + *.jsonl.1 ~ .4） */
  readonly maxFiles?: number;
  /** 初始日志级别阈值，默认按 fingerprint.profile 推导 */
  readonly minLevel?: LogLevel;
  /** 可选时钟注入（单测用） */
  readonly now?: () => number;
}

function redactValue(value: unknown, redact: (s: string) => string, seen: WeakSet<object>, depth: number): unknown {
  if (typeof value === "string") return redact(value);
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "symbol" || typeof value === "function") return String(value);
  if (depth > 8) return "[MaxDepth]";
  if (value instanceof Error) {
    return serializeError(value, redact);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Buffer.isBuffer(value)) {
    return `[Buffer ${value.byteLength}B]`;
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, redact, seen, depth + 1));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[redact(k)] = redactValue(v, redact, seen, depth + 1);
    }
    return out;
  }
  return redact(String(value));
}

export function serializeError(
  err: unknown,
  redact: (s: string) => string = (s) => s,
): SerializedError {
  if (err instanceof Error) {
    const codeRaw = (err as Error & { code?: unknown }).code;
    const code =
      typeof codeRaw === "string" || typeof codeRaw === "number"
        ? redact(String(codeRaw))
        : undefined;
    return {
      name: redact(err.name || "Error"),
      message: redact(err.message || ""),
      ...(typeof err.stack === "string" ? { stack: redact(err.stack) } : {}),
      ...(code !== undefined ? { code } : {}),
    };
  }
  if (err && typeof err === "object") {
    const obj = err as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name : "Error";
    const message =
      typeof obj.message === "string"
        ? obj.message
        : safeToString(err);
    const stack = typeof obj.stack === "string" ? obj.stack : undefined;
    const codeRaw = obj.code;
    const code =
      typeof codeRaw === "string" || typeof codeRaw === "number"
        ? redact(String(codeRaw))
        : undefined;
    return {
      name: redact(name),
      message: redact(message),
      ...(stack !== undefined ? { stack: redact(stack) } : {}),
      ...(code !== undefined ? { code } : {}),
    };
  }
  return {
    name: "Error",
    message: redact(safeToString(err)),
  };
}

function safeToString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function bestEffortChmod600(filePath: string): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(filePath, 0o600);
  } catch {
    /* ignore */
  }
}

/**
 * 跨双产品统一滚动 JSONL 文件日志器。
 * - 单文件 10MB × 5 滚动分片（*.jsonl + *.jsonl.1 ~ *.jsonl.4）
 * - 每个新建/轮转后的文件首行强写 kind: "fingerprint" 的 BuildFingerprint 头
 * - 所有写入强制经双层 redactor 脱敏
 * - 同步写盘防崩溃丢栈，任何写盘失败静默降级绝不阻塞主流程
 */
export class RollingJsonlLogger {
  readonly logsDir: string;
  readonly fingerprint: BuildFingerprint;
  readonly maxFileBytes: number;
  readonly maxFiles: number;
  private readonly redact: (text: string) => string;
  private readonly now: () => number;
  private minLevel: LogLevel;

  constructor(options: RollingJsonlLoggerOptions) {
    this.logsDir = options.logsDir;
    this.fingerprint = options.fingerprint;
    this.redact = options.redact;
    this.maxFileBytes = Math.max(256, Math.floor(options.maxFileBytes ?? DEFAULT_MAX_LOG_FILE_BYTES));
    this.maxFiles = Math.max(1, Math.floor(options.maxFiles ?? DEFAULT_MAX_LOG_FILES));
    this.minLevel = options.minLevel ?? defaultLogLevelForProfile(options.fingerprint.profile);
    this.now = options.now ?? (() => Date.now());
  }

  getLevel(): LogLevel {
    return this.minLevel;
  }

  setLevel(level: LogLevel): void {
    this.minLevel = level;
  }

  isLevelEnabled(level: LogLevel): boolean {
    return LOG_LEVEL_WEIGHT[level] >= LOG_LEVEL_WEIGHT[this.minLevel];
  }

  getChannelPath(channel: DiagnosticsChannel): string {
    return join(this.logsDir, `${channel}.jsonl`);
  }

  /** 返回某通道（或全部通道）现存的日志文件绝对路径（活跃文件在前，分片按序） */
  listChannelFiles(channel?: DiagnosticsChannel): string[] {
    const channels = channel ? [channel] : DIAGNOSTICS_CHANNELS;
    const out: string[] = [];
    for (const ch of channels) {
      const base = this.getChannelPath(ch);
      if (existsSync(base)) out.push(base);
      for (let i = 1; i < this.maxFiles; i++) {
        const rotated = `${base}.${i}`;
        if (existsSync(rotated)) out.push(rotated);
      }
    }
    return out;
  }

  debug(channel: DiagnosticsChannel, event: string, options?: LogEntryOptions): boolean {
    return this.log(channel, "debug", event, options);
  }

  info(channel: DiagnosticsChannel, event: string, options?: LogEntryOptions): boolean {
    return this.log(channel, "info", event, options);
  }

  warn(channel: DiagnosticsChannel, event: string, options?: LogEntryOptions): boolean {
    return this.log(channel, "warn", event, options);
  }

  error(channel: DiagnosticsChannel, event: string, options?: LogEntryOptions): boolean {
    return this.log(channel, "error", event, options);
  }

  /**
   * 写入一条结构化脱敏 JSONL 日志。
   * 级别被过滤或底层写盘异常时静默返回 false，绝不抛异常。
   */
  log(
    channel: DiagnosticsChannel,
    level: LogLevel,
    event: string,
    options: LogEntryOptions = {},
  ): boolean {
    if (!this.isLevelEnabled(level)) return false;
    try {
      const seen = new WeakSet<object>();
      const record: DiagnosticsLogRecord = {
        ts: new Date(this.now()).toISOString(),
        level,
        channel,
        event: this.redact(event),
        buildId: this.fingerprint.buildId,
        ...(options.msg !== undefined ? { msg: this.redact(options.msg) } : {}),
        ...(options.error !== undefined ? { error: serializeError(options.error, this.redact) } : {}),
        ...(options.correlation && Object.keys(options.correlation).length > 0
          ? { correlation: redactValue(options.correlation, this.redact, seen, 0) as Record<string, string> }
          : {}),
        ...(options.meta && Object.keys(options.meta).length > 0
          ? { meta: redactValue(options.meta, this.redact, seen, 0) as Record<string, unknown> }
          : {}),
      };
      const line = this.serializeSafeLine(record);
      this.appendLine(channel, line);
      return true;
    } catch {
      /* 写盘或序列化失败静默降级，绝不阻塞主流程 */
      return false;
    }
  }

  private serializeSafeLine(obj: object): string {
    const raw = JSON.stringify(obj);
    // 二次防线：对整行序列化文本再过一遍 redactor，防止跨字段拼接漏网
    const redacted = this.redact(raw);
    if (redacted === raw) return `${raw}\n`;
    try {
      JSON.parse(redacted);
      return `${redacted}\n`;
    } catch {
      return `${JSON.stringify({ ts: new Date(this.now()).toISOString(), redactedLine: redacted })}\n`;
    }
  }

  private buildFingerprintLine(channel: DiagnosticsChannel): string {
    const header: FingerprintHeaderRecord = {
      kind: "fingerprint",
      ts: new Date(this.now()).toISOString(),
      channel,
      ...this.fingerprint,
    };
    return this.serializeSafeLine(header);
  }

  private appendLine(channel: DiagnosticsChannel, line: string): void {
    mkdirSync(this.logsDir, { recursive: true, mode: 0o700 });
    const filePath = this.getChannelPath(channel);
    const lineBytes = Buffer.byteLength(line, "utf8");

    let currentSize = 0;
    let existed = false;
    try {
      const st = statSync(filePath);
      if (st.isFile()) {
        existed = true;
        currentSize = st.size;
      }
    } catch {
      existed = false;
    }

    if (!existed || currentSize === 0) {
      const header = this.buildFingerprintLine(channel);
      writeFileSync(filePath, header + line, { encoding: "utf8", mode: 0o600 });
      bestEffortChmod600(filePath);
      return;
    }

    if (currentSize + lineBytes > this.maxFileBytes) {
      this.rotate(filePath);
      const header = this.buildFingerprintLine(channel);
      writeFileSync(filePath, header + line, { encoding: "utf8", mode: 0o600 });
      bestEffortChmod600(filePath);
      return;
    }

    appendFileSync(filePath, line, { encoding: "utf8", mode: 0o600 });
  }

  private rotate(filePath: string): void {
    if (this.maxFiles <= 1) {
      try {
        unlinkSync(filePath);
      } catch {
        /* ignore */
      }
      return;
    }
    const oldest = `${filePath}.${this.maxFiles - 1}`;
    try {
      unlinkSync(oldest);
    } catch {
      /* ignore */
    }
    for (let i = this.maxFiles - 1; i >= 2; i--) {
      const src = `${filePath}.${i - 1}`;
      const dst = `${filePath}.${i}`;
      if (existsSync(src)) {
        try {
          renameSync(src, dst);
        } catch {
          /* ignore */
        }
      }
    }
    if (existsSync(filePath)) {
      try {
        renameSync(filePath, `${filePath}.1`);
      } catch {
        /* ignore */
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 全进程 / Electron 宿主 / Worker 崩溃捕获绑定（零 electron 直接依赖）
// ─────────────────────────────────────────────────────────────────────────────

export interface EventTargetLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface BrowserWindowLike extends EventTargetLike {
  readonly id?: number;
}

export interface ProcessCrashBindingOptions {
  readonly logger: RollingJsonlLogger;
  /** 可选 Node process 对象（默认 globalThis.process，测试可注入 EventEmitter 桩） */
  readonly proc?: EventTargetLike;
  /** 可选 Electron app 实例（结构兼容，不依赖 electron 类型包） */
  readonly app?: EventTargetLike;
}

export interface ProcessCrashBindingHandle {
  /** 绑定窗口级 unresponsive 事件，返回解绑函数 */
  attachWindow(win: BrowserWindowLike, label?: string): () => void;
  /** 解除所有已注册监听器 */
  dispose(): void;
}

function detachListener(target: EventTargetLike, event: string, listener: (...args: unknown[]) => void): void {
  if (typeof target.off === "function") {
    target.off(event, listener);
  } else if (typeof target.removeListener === "function") {
    target.removeListener(event, listener);
  }
}

/**
 * 统一绑定主进程与 Electron 生命周期异常捕获至 main.jsonl：
 * - process: uncaughtExceptionMonitor, unhandledRejection
 * - app: render-process-gone, child-process-gone
 * - window: unresponsive（经返回的 attachWindow 绑定）
 */
export function attachProcessCrashHandlers(
  options: ProcessCrashBindingOptions,
): ProcessCrashBindingHandle {
  const { logger } = options;
  const proc: EventTargetLike = options.proc ?? (process as unknown as EventTargetLike);
  const cleanups: Array<() => void> = [];

  const onUncaughtException = (error: unknown, origin?: unknown): void => {
    logger.error("main", "process.uncaughtException", {
      error,
      meta: typeof origin === "string" ? { origin } : undefined,
    });
  };
  const onUnhandledRejection = (reason: unknown): void => {
    logger.error("main", "process.unhandledRejection", {
      error: reason,
    });
  };

  proc.on("uncaughtExceptionMonitor", onUncaughtException);
  proc.on("unhandledRejection", onUnhandledRejection);
  cleanups.push(() => {
    detachListener(proc, "uncaughtExceptionMonitor", onUncaughtException);
    detachListener(proc, "unhandledRejection", onUnhandledRejection);
  });

  if (options.app) {
    const app = options.app;
    const onRenderProcessGone = (_event: unknown, webContents: unknown, details: unknown): void => {
      const wc = webContents as { id?: unknown } | null | undefined;
      const info = (details && typeof details === "object" ? details : {}) as Record<string, unknown>;
      logger.error("main", "app.render-process-gone", {
        msg: typeof info.reason === "string" ? `Renderer process gone: ${info.reason}` : "Renderer process gone",
        meta: {
          ...(typeof wc?.id === "number" ? { webContentsId: wc.id } : {}),
          ...(typeof info.reason === "string" ? { reason: info.reason } : {}),
          ...(typeof info.exitCode === "number" ? { exitCode: info.exitCode } : {}),
        },
      });
    };
    const onChildProcessGone = (_event: unknown, details: unknown): void => {
      const info = (details && typeof details === "object" ? details : {}) as Record<string, unknown>;
      logger.error("main", "app.child-process-gone", {
        msg: typeof info.reason === "string" ? `Child process gone: ${info.reason}` : "Child process gone",
        meta: {
          ...(typeof info.type === "string" ? { type: info.type } : {}),
          ...(typeof info.reason === "string" ? { reason: info.reason } : {}),
          ...(typeof info.exitCode === "number" ? { exitCode: info.exitCode } : {}),
          ...(typeof info.serviceName === "string" ? { serviceName: info.serviceName } : {}),
          ...(typeof info.name === "string" ? { name: info.name } : {}),
        },
      });
    };
    app.on("render-process-gone", onRenderProcessGone);
    app.on("child-process-gone", onChildProcessGone);
    cleanups.push(() => {
      detachListener(app, "render-process-gone", onRenderProcessGone);
      detachListener(app, "child-process-gone", onChildProcessGone);
    });
  }

  function attachWindow(win: BrowserWindowLike, label?: string): () => void {
    const onUnresponsive = (): void => {
      logger.warn("main", "window.unresponsive", {
        msg: label ? `Window unresponsive: ${label}` : "Window unresponsive",
        meta: {
          ...(typeof win.id === "number" ? { windowId: win.id } : {}),
          ...(label ? { label } : {}),
        },
      });
    };
    win.on("unresponsive", onUnresponsive);
    const detach = () => detachListener(win, "unresponsive", onUnresponsive);
    cleanups.push(detach);
    return detach;
  }

  return {
    attachWindow,
    dispose() {
      for (const fn of cleanups.splice(0)) {
        try {
          fn();
        } catch {
          /* ignore */
        }
      }
    },
  };
}

export interface AttachWorkerDiagnosticsOptions {
  readonly logger: RollingJsonlLogger;
  readonly workerName: string;
  readonly correlation?: Record<string, string>;
}

/**
 * 为 worker_threads Worker 实例绑定 error 与非零 exit 诊断落盘至 worker.jsonl。
 * 返回解绑函数。
 */
export function attachWorkerDiagnostics(
  worker: EventTargetLike,
  options: AttachWorkerDiagnosticsOptions,
): () => void {
  const { logger, workerName, correlation } = options;
  const onError = (error: unknown): void => {
    logger.error("worker", "worker.error", {
      error,
      correlation,
      meta: { workerName },
    });
  };
  const onExit = (code: unknown): void => {
    const exitCode = typeof code === "number" ? code : Number(code);
    if (Number.isFinite(exitCode) && exitCode !== 0) {
      logger.error("worker", "worker.exit", {
        msg: `Worker ${workerName} exited with code ${exitCode}`,
        correlation,
        meta: { workerName, exitCode },
      });
    } else {
      logger.debug("worker", "worker.exit", {
        msg: `Worker ${workerName} exited cleanly`,
        correlation,
        meta: { workerName, exitCode: 0 },
      });
    }
  };
  worker.on("error", onError);
  worker.on("exit", onExit);
  return () => {
    detachListener(worker, "error", onError);
    detachListener(worker, "exit", onExit);
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// electron-updater autoUpdater.logger 适配器
// ─────────────────────────────────────────────────────────────────────────────

/** 与 electron-updater Logger 接口完全结构兼容 */
export interface AutoUpdaterLogger {
  info(message?: unknown): void;
  warn(message?: unknown): void;
  error(message?: unknown): void;
  debug(message?: unknown): void;
}

export function createAutoUpdaterLogger(logger: RollingJsonlLogger): AutoUpdaterLogger {
  const emit = (level: LogLevel, message: unknown): void => {
    if (message instanceof Error) {
      logger.log("updater", level, "updater.log", { msg: message.message, error: message });
      return;
    }
    const text = message === undefined ? "" : safeToString(message);
    logger.log("updater", level, "updater.log", { msg: text });
  };
  return {
    info: (message?: unknown) => emit("info", message),
    warn: (message?: unknown) => emit("warn", message),
    error: (message?: unknown) => emit("error", message),
    debug: (message?: unknown) => emit("debug", message),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Renderer 受控限流 + 16KB 截断错误上报处理器（供双产品 Preload/IPC 直接复用）
// ─────────────────────────────────────────────────────────────────────────────

export interface RendererErrorPayload {
  readonly kind: string;
  readonly message: string;
  readonly stack?: string;
  readonly componentStack?: string;
  readonly url?: string;
  readonly line?: number;
  readonly col?: number;
  readonly windowId?: string | number;
}

export interface RendererErrorReporterOptions {
  readonly logger: RollingJsonlLogger;
  /** 单窗口时间窗内最大接收条数，默认 20 */
  readonly maxPerWindow?: number;
  /** 令牌桶时间窗（ms），默认 10_000 (10s) */
  readonly windowMs?: number;
  /** 单条 payload 最大 UTF-8 字节上限，默认 16KB */
  readonly maxPayloadBytes?: number;
  /** 可选时钟注入（单测用） */
  readonly now?: () => number;
}

export interface RendererErrorReportResult {
  readonly accepted: boolean;
  readonly reason?: "invalid-payload" | "rate-limited";
  readonly truncated?: boolean;
}

export interface RendererErrorReporter {
  report(rawPayload: unknown, windowKey?: string | number): RendererErrorReportResult;
}

function truncateJsonUtf8(str: string, maxJsonBytes: number): { value: string; truncated: boolean } {
  if (Buffer.byteLength(JSON.stringify(str), "utf8") <= maxJsonBytes) {
    return { value: str, truncated: false };
  }
  const suffix = "...[truncated]";
  // 留出 JSON 外层引号 + 后缀字节
  const budget = Math.max(0, maxJsonBytes - Buffer.byteLength(JSON.stringify(suffix), "utf8"));
  // 按码点切分并按 JSON 序列化字节计数（防止 \n / 引号转义导致超预算）
  let out = "";
  let used = 0;
  for (const ch of str) {
    const encodedLen = Buffer.byteLength(JSON.stringify(ch), "utf8") - 2;
    if (used + encodedLen > budget) break;
    out += ch;
    used += encodedLen;
  }
  return { value: out + suffix, truncated: true };
}

export function createRendererErrorReporter(
  options: RendererErrorReporterOptions,
): RendererErrorReporter {
  const { logger } = options;
  const maxPerWindow = Math.max(1, Math.floor(options.maxPerWindow ?? DEFAULT_RENDERER_RATE_LIMIT_MAX));
  const windowMs = Math.max(100, Math.floor(options.windowMs ?? DEFAULT_RENDERER_RATE_LIMIT_WINDOW_MS));
  const maxPayloadBytes = Math.max(512, Math.floor(options.maxPayloadBytes ?? DEFAULT_RENDERER_MAX_PAYLOAD_BYTES));
  const now = options.now ?? (() => Date.now());

  const buckets = new Map<string, { windowStart: number; count: number; warned: boolean }>();

  return {
    report(rawPayload: unknown, windowKey?: string | number): RendererErrorReportResult {
      if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
        return { accepted: false, reason: "invalid-payload" };
      }
      const p = rawPayload as Record<string, unknown>;
      if (typeof p.kind !== "string" || p.kind.trim().length === 0 || typeof p.message !== "string") {
        return { accepted: false, reason: "invalid-payload" };
      }

      const key = String(
        windowKey ??
          (typeof p.windowId === "string" || typeof p.windowId === "number" ? p.windowId : "default"),
      );
      const t = now();
      let bucket = buckets.get(key);
      if (!bucket || t - bucket.windowStart >= windowMs) {
        bucket = { windowStart: t, count: 0, warned: false };
        buckets.set(key, bucket);
      }
      if (bucket.count >= maxPerWindow) {
        if (!bucket.warned) {
          bucket.warned = true;
          logger.warn("renderer", "renderer.error.rate_limited", {
            msg: `Renderer error reporting rate-limited (>${maxPerWindow} per ${windowMs}ms)`,
            meta: { windowId: key, maxPerWindow, windowMs },
          });
        }
        return { accepted: false, reason: "rate-limited" };
      }
      bucket.count += 1;

      let truncated = false;
      const kind = p.kind.trim().slice(0, 64);
      const urlRaw = typeof p.url === "string" ? p.url : undefined;
      const line = typeof p.line === "number" && Number.isFinite(p.line) ? p.line : undefined;
      const col = typeof p.col === "number" && Number.isFinite(p.col) ? p.col : undefined;

      // 预算分配：按 JSON 序列化后字节数严格控顶，确保整条 JSONL 落盘 <= maxPayloadBytes
      const envelopeReserve = Math.min(512, Math.floor(maxPayloadBytes * 0.2));
      const payloadBudget = Math.max(256, maxPayloadBytes - envelopeReserve);
      const urlBudget = Math.min(512, Math.floor(payloadBudget * 0.08));
      const msgBudget = Math.floor(payloadBudget * 0.22);
      const stackBudget = Math.floor(payloadBudget * 0.42);
      const compBudget = Math.max(128, payloadBudget - urlBudget - msgBudget - stackBudget);

      const msgRes = truncateJsonUtf8(p.message, msgBudget);
      truncated ||= msgRes.truncated;

      let stack: string | undefined;
      if (typeof p.stack === "string" && p.stack.length > 0) {
        const sRes = truncateJsonUtf8(p.stack, stackBudget);
        stack = sRes.value;
        truncated ||= sRes.truncated;
      }

      let componentStack: string | undefined;
      if (typeof p.componentStack === "string" && p.componentStack.length > 0) {
        const cRes = truncateJsonUtf8(p.componentStack, compBudget);
        componentStack = cRes.value;
        truncated ||= cRes.truncated;
      }

      let url: string | undefined;
      if (urlRaw !== undefined) {
        const uRes = truncateJsonUtf8(urlRaw, urlBudget);
        url = uRes.value;
        truncated ||= uRes.truncated;
      }

      logger.error("renderer", `renderer.${kind}`, {
        error: {
          name: kind,
          message: msgRes.value,
          ...(stack !== undefined ? { stack } : {}),
        },
        correlation: { windowId: key },
        meta: {
          ...(componentStack !== undefined ? { componentStack } : {}),
          ...(url !== undefined ? { url } : {}),
          ...(line !== undefined ? { line } : {}),
          ...(col !== undefined ? { col } : {}),
          ...(truncated ? { truncated: true } : {}),
        },
      });

      return { accepted: true, ...(truncated ? { truncated: true } : {}) };
    },
  };
}
