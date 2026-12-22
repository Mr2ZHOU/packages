/**
 * SdkCallRecord —— SDK 调用飞行记录器
 *
 * 在 run() 全程累积 query 入参、工具调用链、事件流摘要，
 * 仅在异常出口（give_up / catch_error / no_events / empty_output / fatal_timeout）
 * 一次性 dump 到埋点日志。
 *
 * 正常完成路径零日志输出。
 */

const ERROR_TRUNCATE = 500;
const SYSTEM_PROMPT_TRUNCATE = 300;
const MESSAGE_PREVIEW_TRUNCATE = 150;

// ─── 类型定义 ────────────────────────────────────────────────

export type SdkExitPhase =
  | "give_up"
  | "catch_error"
  | "no_events"
  | "empty_output"
  | "fatal_timeout";

export interface SdkQuerySnapshot {
  model: string;
  baseUrl: string;
  maxTurns: number;
  askUserEnabled: boolean;
  builtinTools: string[];
  allowedTools: string[];      // 工具名列表
  toolAliasesCount: number;
  systemPromptLen: number;
  systemPromptPreview: string;
  messagesCount: number;
  messagesPreview: string[];
}

export interface SdkToolCallEntry {
  toolUseId: string;
  name: string;
  input: Record<string, unknown>;
  resultOk?: boolean;
  resultError?: string;
}

export interface SdkExitSnapshot {
  phase: SdkExitPhase;
  elapsed: number;
  numTurns?: number;
  finalTextLen: number;
  toolCallCount: number;
  aborted: boolean;
  pendingTodos: Array<{ id: string; content: string; status: string }>;
  /** 最后一条 SDK 消息类型（诊断：区分思考静默 vs 真正 hang） */
  lastEventType?: string;
  /** 最后一条事件距 startTime 的毫秒数 */
  lastEventAt?: number;
  /** 事件间最大间隔（毫秒） */
  maxEventGap?: number;
  errorType?: string;
  errorMessage?: string;
}

export interface SdkCallRecord {
  runId: string;
  startTime: number;

  query: SdkQuerySnapshot;
  toolCalls: SdkToolCallEntry[];
  eventCount: number;
  firstEventAt?: number;
  maxEventGap?: number;
  /** 最后一条 SDK 消息类型 */
  lastEventType?: string;
  /** 最后一条事件距 startTime 的毫秒数 */
  lastEventAt?: number;
  /** 各消息类型计数（stream_event / assistant / user / result / system …） */
  eventTypeCounts: Record<string, number>;
  exit?: SdkExitSnapshot;
}

// ─── 构造参数 ────────────────────────────────────────────────

export interface CreateSdkCallRecordOptions {
  model: string;
  baseUrl: string;
  maxTurns?: number;
  askUserEnabled: boolean;
  builtinTools: string[];
  allowedTools: string[];
  toolAliasesCount: number;
  systemPrompt: string;
  messagesPreview: string[];
  messagesCount: number;
}

// ─── 工厂函数 ────────────────────────────────────────────────

export function createSdkCallRecord(opts: CreateSdkCallRecordOptions): SdkCallRecord {
  return {
    runId: crypto.randomUUID(),
    startTime: Date.now(),
    query: {
      model: opts.model,
      baseUrl: opts.baseUrl,
      maxTurns: opts.maxTurns ?? 0,
      askUserEnabled: opts.askUserEnabled,
      builtinTools: opts.builtinTools,
      allowedTools: opts.allowedTools,
      toolAliasesCount: opts.toolAliasesCount,
      systemPromptLen: opts.systemPrompt.length,
      systemPromptPreview: opts.systemPrompt.slice(0, SYSTEM_PROMPT_TRUNCATE),
      messagesCount: opts.messagesCount,
      messagesPreview: opts.messagesPreview,
    },
    toolCalls: [],
    eventCount: 0,
    eventTypeCounts: {},
  };
}

// ─── 累积方法 ────────────────────────────────────────────────

export function recordToolUse(
  record: SdkCallRecord,
  toolUseId: string,
  name: string,
  input: Record<string, unknown>,
): void {
  record.toolCalls.push({ toolUseId, name, input });
}

export function recordToolResult(
  record: SdkCallRecord,
  toolUseId: string,
  isError: boolean,
  errorText?: string,
): void {
  const entry = findEntry(record, toolUseId);
  if (!entry) return;
  entry.resultOk = !isError;
  if (isError && errorText) {
    entry.resultError = errorText.length > ERROR_TRUNCATE
      ? errorText.slice(0, ERROR_TRUNCATE)
      : errorText;
  }
}

export function recordEvent(record: SdkCallRecord, elapsed: number, gap: number, msgType?: string): void {
  record.eventCount++;
  if (record.firstEventAt === undefined) {
    record.firstEventAt = elapsed;
  }
  if (gap > (record.maxEventGap ?? 0)) {
    record.maxEventGap = gap;
  }
  record.lastEventAt = elapsed;
  if (msgType) {
    record.lastEventType = msgType;
    record.eventTypeCounts[msgType] = (record.eventTypeCounts[msgType] ?? 0) + 1;
  }
}

// ─── Dump 函数 ───────────────────────────────────────────────

export interface DumpOptions {
  phase: SdkExitPhase;
  numTurns?: number;
  finalTextLen: number;
  aborted: boolean;
  pendingTodos: Array<{ id: string; content: string; status: string }>;
  /** observability sink（agent-observability-impl）：注入时 emit run.exit 事件而非 console.log */
  observability?: import("@zero/agent-observability").ObservabilityStore;
  error?: unknown;
}

export function dumpSdkCallRecord(record: SdkCallRecord, opts: DumpOptions): void {
  const exit: SdkExitSnapshot = {
    phase: opts.phase,
    elapsed: Date.now() - record.startTime,
    numTurns: opts.numTurns,
    finalTextLen: opts.finalTextLen,
    toolCallCount: record.toolCalls.length,
    aborted: opts.aborted,
    pendingTodos: opts.pendingTodos,
    lastEventType: record.lastEventType,
    lastEventAt: record.lastEventAt,
    maxEventGap: record.maxEventGap,
  };

  if (opts.error) {
    exit.errorType = opts.error instanceof Error ? opts.error.constructor.name : typeof opts.error;
    exit.errorMessage = opts.error instanceof Error ? opts.error.message : String(opts.error);
  }

  record.exit = exit;

  // observability 接线（agent-observability-impl）：有 sink 时 emit run.exit
  // 事件（correlation { runId }，payload = 完整飞行记录）；emit 失败不阻塞
  // 异常出口路径。无 sink 保持 console.log dump（零回归）。
  if (opts.observability) {
    void opts.observability
      .emit({
        eventId: crypto.randomUUID(),
        kind: "run.exit",
        at: new Date().toISOString(),
        correlation: { runId: record.runId },
        payload: record,
      })
      .catch(() => {
        /* 审计写入失败不阻塞异常出口 */
      });
    return;
  }

  try {
    console.log(JSON.stringify({ _sdk_record: record }));
  } catch (serializeErr) {
    console.log(JSON.stringify({
      _sdk_record_error: `JSON serialization failed: ${serializeErr instanceof Error ? serializeErr.message : String(serializeErr)}`,
    }));
  }
}

// ─── 内部工具 ────────────────────────────────────────────────

function findEntry(record: SdkCallRecord, toolUseId: string): SdkToolCallEntry | undefined {
  // 从尾部搜索：tool_result 通常在对应 tool_use 后很快到达
  for (let i = record.toolCalls.length - 1; i >= 0; i--) {
    if (record.toolCalls[i].toolUseId === toolUseId) return record.toolCalls[i];
  }
  return undefined;
}
