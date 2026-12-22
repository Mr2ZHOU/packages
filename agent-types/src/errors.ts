/**
 * LLM 调用层的结构化错误。
 *
 * Runner（Anthropic / OpenAI 等）在感知到 provider 报"模型不可用"时（quota 耗尽、
 * 计费失败、上游限流等），应抛出本文件的具体子类而不是字符串。chat / scheduler 这
 * 些上游 catch 时按 `instanceof` 分支处理：
 *
 * - `LlmQuotaError`：账户/计划级的配额耗尽（4xx + "exceeded quota / rate_limit / billing"），
 *   通常需要等待 reset 或升级套餐；前端应展示明确的"模型枯竭"提示而不是吞掉。
 * - `LlmProviderError`：其他 provider 侧失败（5xx、网络抖动、SDK 内部错误），可用
 *   于和"系统其他异常"区分开。
 *
 * 这两个类故意不依赖任何 provider SDK 类型，保证 `@zero/agent-types` 这层零依赖。
 */

export type LlmQuotaKind =
  | "rate_limit"      // 429 / 短时限流
  | "five_hour"       // claude.ai 5h 窗口
  | "seven_day"       // claude.ai 7d 窗口
  | "billing"         // 计费失败、信用额度耗尽
  | "overloaded"      // 上游过载（503-ish）
  | "unknown";

export interface LlmQuotaErrorInit {
  /** 触发 quota 的具体细分类型 */
  kind: LlmQuotaKind;
  /** provider 标识："anthropic" / "openai" / ... */
  provider: string;
  /** 原始 HTTP 状态码（如可知） */
  status?: number;
  /** quota 重置 ISO 时间（如 provider 在错误体里带了） */
  resetAt?: string;
  /** 上游回传的 request id，用于排查 */
  requestId?: string;
  /** provider 原始 raw 文本（debug 用，限 1KB） */
  rawMessage?: string;
}

/**
 * LLM 配额耗尽。被 Runner 抛出后，由调用方在 SSE / 接口响应里转译成对用户友好的提示。
 */
export class LlmQuotaError extends Error {
  readonly name = "LlmQuotaError";
  readonly kind: LlmQuotaKind;
  readonly provider: string;
  readonly status?: number;
  readonly resetAt?: string;
  readonly requestId?: string;
  readonly rawMessage?: string;

  constructor(message: string, init: LlmQuotaErrorInit) {
    super(message);
    this.kind = init.kind;
    this.provider = init.provider;
    if (init.status !== undefined) this.status = init.status;
    if (init.resetAt !== undefined) this.resetAt = init.resetAt;
    if (init.requestId !== undefined) this.requestId = init.requestId;
    if (init.rawMessage !== undefined) this.rawMessage = init.rawMessage.slice(0, 1024);
  }

  /** 序列化成可下发的 JSON 对象（不含 stack） */
  toJSON(): {
    name: string;
    kind: LlmQuotaKind;
    provider: string;
    message: string;
    status?: number;
    resetAt?: string;
    requestId?: string;
    rawMessage?: string;
  } {
    return {
      name: this.name,
      kind: this.kind,
      provider: this.provider,
      message: this.message,
      ...(this.status !== undefined ? { status: this.status } : {}),
      ...(this.resetAt !== undefined ? { resetAt: this.resetAt } : {}),
      ...(this.requestId !== undefined ? { requestId: this.requestId } : {}),
      ...(this.rawMessage !== undefined ? { rawMessage: this.rawMessage } : {}),
    };
  }
}

export interface LlmProviderErrorInit {
  provider: string;
  status?: number;
  requestId?: string;
  rawMessage?: string;
}

/** Provider 失败子类（用于前端展示不同提示文案） */
export type LlmProviderErrorKind =
  | "unsupported_media"
  | "invalid_request"
  | "auth"
  | "server"
  | "unknown";

const REQUEST_ID_RE = /request id:\s*(\S+)/i;

/** 从上游英文错误文案里抠 request id（Ark / Anthropic 常见格式）。 */
export function extractRequestId(text: string): string | undefined {
  const m = text.match(REQUEST_ID_RE);
  return m?.[1];
}

export function detectProviderErrorKind(message: string): LlmProviderErrorKind {
  const lower = message.toLowerCase();
  if (lower.includes("only support text input") || lower.includes("unsupported image")) {
    return "unsupported_media";
  }
  if (lower.includes("auth") || /\b401\b/.test(message)) return "auth";
  if (/\b400\b/.test(message) || lower.includes("invalid")) return "invalid_request";
  if (/\b5\d{2}\b/.test(message) || lower.includes("server error")) return "server";
  return "unknown";
}

/** 面向用户的简短说明（英文 raw 文案保留在 message / rawMessage 里供排障）。 */
export function providerErrorUserMessage(kind: LlmProviderErrorKind, fallback: string): string {
  switch (kind) {
    case "unsupported_media":
      return "当前模型不支持图片输入。请移除附件，或切换到支持多模态的模型。";
    case "auth":
      return "模型鉴权失败，请检查 API Token / Base URL 配置。";
    case "invalid_request":
      return fallback || "模型拒绝了本次请求（参数或内容不合法）。";
    case "server":
      return "模型服务暂时不可用，请稍后重试。";
    default:
      return fallback || "模型调用失败，本轮对话已中断。";
  }
}

/**
 * Provider 侧的"其他失败"（5xx / 网络 / SDK 异常）。和 LlmQuotaError 互斥。
 */
export class LlmProviderError extends Error {
  readonly name = "LlmProviderError";
  readonly provider: string;
  readonly status?: number;
  readonly requestId?: string;
  readonly rawMessage?: string;

  constructor(message: string, init: LlmProviderErrorInit) {
    super(message);
    this.provider = init.provider;
    if (init.status !== undefined) this.status = init.status;
    const rid = init.requestId ?? extractRequestId(message);
    if (rid !== undefined) this.requestId = rid;
    if (init.rawMessage !== undefined) this.rawMessage = init.rawMessage.slice(0, 1024);
  }

  /** 序列化成可下发的 JSON 对象（不含 stack） */
  toJSON(): {
    name: string;
    kind: LlmProviderErrorKind;
    provider: string;
    message: string;
    userMessage: string;
    status?: number;
    requestId?: string;
    rawMessage?: string;
  } {
    const kind = detectProviderErrorKind(this.message);
    return {
      name: this.name,
      kind,
      provider: this.provider,
      message: this.message,
      userMessage: providerErrorUserMessage(kind, this.message),
      ...(this.status !== undefined ? { status: this.status } : {}),
      ...(this.requestId !== undefined ? { requestId: this.requestId } : {}),
      ...(this.rawMessage !== undefined ? { rawMessage: this.rawMessage } : {}),
    };
  }
}

/**
 * 启发式识别 quota 类错误：用于 OpenAI SDK 抛出的 APIError（status=429）
 * 或上游裸 fetch 返回的 message 文本。如果命中返回结构化 init，否则 null。
 *
 * 不要在 sdk-runner 中复用此函数 —— 那条轨在 SDK 消息层就能拿到 typed error 字段，
 * 不需要正则猜测。
 */
export function detectQuotaFromText(
  text: string,
): { kind: LlmQuotaKind; resetAt?: string } | null {
  if (!text) return null;
  const lower = text.toLowerCase();

  // 429 + quota / usage limit / rate limit
  const looksQuota =
    /\b429\b/.test(text) ||
    lower.includes("exceeded the 5-hour") ||
    lower.includes("usage quota") ||
    lower.includes("rate limit") ||
    lower.includes("rate-limit") ||
    lower.includes("rate_limit") ||
    lower.includes("request rejected") ||
    lower.includes("overload") ||
    lower.includes("quota");
  if (!looksQuota) return null;

  let kind: LlmQuotaKind = "rate_limit";
  if (lower.includes("5-hour") || lower.includes("five_hour")) kind = "five_hour";
  else if (lower.includes("7-day") || lower.includes("seven_day")) kind = "seven_day";
  else if (lower.includes("billing") || lower.includes("credit")) kind = "billing";
  else if (lower.includes("overload")) kind = "overloaded";

  // 尝试抠 ISO 时间："reset at 2026-06-25 01:16:23 +0800 CST"
  let resetAt: string | undefined;
  const m = text.match(/(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\s*[+\-]\d{2}:?\d{2})?)/);
  if (m) resetAt = m[1];

  return resetAt ? { kind, resetAt } : { kind };
}
