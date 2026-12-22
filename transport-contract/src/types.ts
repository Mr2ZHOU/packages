/**
 * Transport Contract - 传输层双通道的统一抽象与契约
 *
 * 定义 TransportChannel 三原语（invoke / stream / subscribe）、
 * 请求/响应/事件信封、错误码枚举与两通道映射、流式五态对齐、取消语义。
 *
 * 这是 Service 层的唯一事实来源：IpcTransport 与 HttpTransport
 * 只做「信封 ↔ 原语」的序列化适配，不做二次业务转换。
 */

// ── 错误码枚举 ──

export enum TransportErrorCode {
  INVALID_REQUEST = "INVALID_REQUEST",
  NOT_FOUND = "NOT_FOUND",
  UNAUTHORIZED = "UNAUTHORIZED",
  FORBIDDEN = "FORBIDDEN",
  CONFLICT = "CONFLICT",
  RATE_LIMITED = "RATE_LIMITED",
  TIMEOUT = "TIMEOUT",
  CANCELLED = "CANCELLED",
  INTERNAL = "INTERNAL",
  SERVICE_UNAVAILABLE = "SERVICE_UNAVAILABLE",
}

export interface TransportError {
  code: TransportErrorCode;
  message: string;
  /** 介质特有信息（HTTP status / IPC 原始 stack 摘要），仅用于排查 */
  detail?: unknown;
}

// ── 请求 / 响应信封 ──

export interface InvokeRequest {
  /** UUID v4，用于取消与去重 */
  requestId: string;
  domain: string;
  action: string;
  params: unknown;
}

export type TransportResponse<T = unknown> =
  | { ok: true; requestId: string; data: T }
  | { ok: false; requestId: string; error: TransportError };

// ── 事件信封（subscribe 原语） ──

export interface TransportEvent<T = unknown> {
  /** {domain}:{action} */
  channel: string;
  payload: T;
  /** epoch ms，两通道按同一源生成 */
  ts: number;
}

// ── 流式五态事件（stream 原语） ──

export type StreamEvent<T = unknown> =
  | { type: "start"; requestId: string; streamId: string }
  | { type: "data"; requestId: string; streamId: string; payload: T }
  | { type: "end"; requestId: string; streamId: string }
  | { type: "error"; requestId: string; streamId: string; error: TransportError }
  | { type: "abort"; requestId: string; streamId: string };

export interface StreamHandle {
  streamId: string;
  /** 触发 abort 语义，等价 AbortController.abort() */
  cancel: () => void;
}

// ── 传输抽象 ──

/**
 * TransportChannel - provider-agnostic、transport-agnostic 传输抽象。
 *
 * 三种原语：
 * - invoke: 请求-响应
 * - stream: 单向流（请求驱动、一次性）
 * - subscribe: 事件订阅（持久、广播）
 *
 * 均接受 AbortSignal 取消语义。
 */
export interface TransportChannel {
  readonly kind: "ipc" | "http";

  invoke<T = unknown>(
    domain: string,
    action: string,
    params?: unknown,
    opts?: { signal?: AbortSignal },
  ): Promise<TransportResponse<T>>;

  stream<T = unknown>(
    domain: string,
    action: string,
    params?: unknown,
    opts?: { signal?: AbortSignal },
  ): Promise<AsyncIterable<StreamEvent<T>> & StreamHandle>;

  subscribe<T = unknown>(
    channel: string,
    handler: (ev: TransportEvent<T>) => void,
    opts?: { signal?: AbortSignal },
  ): () => void;
}
