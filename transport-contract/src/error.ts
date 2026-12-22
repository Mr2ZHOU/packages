/**
 * 错误序列化工具与 HTTP 状态码映射
 */

import { TransportErrorCode, type TransportError } from "./types.js";

// ── TransportErrorCode -> HTTP 状态码 ──

const ERROR_CODE_HTTP_STATUS: Record<TransportErrorCode, number> = {
  [TransportErrorCode.INVALID_REQUEST]: 400,
  [TransportErrorCode.UNAUTHORIZED]: 401,
  [TransportErrorCode.FORBIDDEN]: 403,
  [TransportErrorCode.NOT_FOUND]: 404,
  [TransportErrorCode.CONFLICT]: 409,
  [TransportErrorCode.RATE_LIMITED]: 429,
  [TransportErrorCode.CANCELLED]: 499,
  [TransportErrorCode.TIMEOUT]: 504,
  [TransportErrorCode.INTERNAL]: 500,
  [TransportErrorCode.SERVICE_UNAVAILABLE]: 503,
};

/** TransportErrorCode -> HTTP 状态码 */
export function errorCodeToHttpStatus(code: TransportErrorCode): number {
  return ERROR_CODE_HTTP_STATUS[code] ?? 500;
}

/** HTTP 状态码 -> TransportErrorCode */
export function httpStatusToErrorCode(status: number): TransportErrorCode {
  const entry = Object.entries(ERROR_CODE_HTTP_STATUS).find(
    ([, s]) => s === status,
  );
  if (entry) return entry[0] as TransportErrorCode;
  if (status >= 400 && status < 500) return TransportErrorCode.INVALID_REQUEST;
  return TransportErrorCode.INTERNAL;
}

// ── toTransportError: Error -> TransportError ──

/**
 * 将任意错误对象序列化为 TransportError。
 * 屏蔽堆栈与敏感路径，message 面向用户，detail 仅放排查摘要。
 */
export function toTransportError(err: unknown): TransportError {
  if (err instanceof Error) {
    const name = err.name;

    // AbortError / 取消
    if (name === "AbortError" || err.message.toLowerCase().includes("abort")) {
      return {
        code: TransportErrorCode.CANCELLED,
        message: "Request cancelled",
      };
    }

    // TimeoutError
    if (name === "TimeoutError" || err.message.toLowerCase().includes("timeout")) {
      return {
        code: TransportErrorCode.TIMEOUT,
        message: err.message,
      };
    }

    // 常见 NotFound
    if (
      name === "NotFoundError" ||
      err.message.toLowerCase().includes("not found")
    ) {
      return {
        code: TransportErrorCode.NOT_FOUND,
        message: err.message,
      };
    }

    // 常见 invalid / validation
    if (
      name === "TypeError" ||
      name === "ValidationError" ||
      err.message.toLowerCase().includes("invalid") ||
      err.message.toLowerCase().includes("required")
    ) {
      return {
        code: TransportErrorCode.INVALID_REQUEST,
        message: err.message,
      };
    }

    // 默认: 内部错误，不泄露堆栈
    return {
      code: TransportErrorCode.INTERNAL,
      message: err.message || "Internal error",
    };
  }

  if (typeof err === "string") {
    return { code: TransportErrorCode.INTERNAL, message: err };
  }

  if (err && typeof err === "object" && "code" in err) {
    // 已经是 TransportError 或类似结构
    const e = err as { code: string; message?: string };
    if (Object.values(TransportErrorCode).includes(e.code as TransportErrorCode)) {
      return {
        code: e.code as TransportErrorCode,
        message: e.message ?? "Unknown error",
      };
    }
  }

  return { code: TransportErrorCode.INTERNAL, message: "Unknown error" };
}
