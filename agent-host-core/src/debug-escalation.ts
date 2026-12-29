/**
 * 受控限时 DEBUG 提级控制器（platform-diagnostics-and-symbolication Task 2.3，design D4）。
 *
 * 安全红线：
 * - 物理上仅持有 RollingJsonlLogger 的日志级别控制权（info <-> debug），
 *   绝不持有或暴露 DevTools、Electron Fuses、--inspect 或 Redactor 绕过能力；
 * - release-protected 下手动或签名令牌提级单次上限严格 <= 30 分钟；
 * - 截止时间持久化于 <logsDir>/.debug-escalation.json，到期与重启过期自动清除并复位为 INFO；
 * - Ed25519 验签使用 Node 内置 node:crypto，支持多公钥轮换数组。
 */

import {
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  defaultLogLevelForProfile,
  type BuildFingerprint,
  type BuildProfile,
  type LogLevel,
  type RollingJsonlLogger,
} from "./diagnostics-logger.js";

export const MAX_DEBUG_ESCALATION_MINUTES = 30;
export const MAX_DEBUG_ESCALATION_MS = MAX_DEBUG_ESCALATION_MINUTES * 60_000;
export const DEBUG_ESCALATION_STATE_FILENAME = ".debug-escalation.json";

export type DebugEscalationSource = "default" | "manual" | "signed-token";

export interface DebugEscalationState {
  readonly active: boolean;
  readonly level: LogLevel;
  readonly profile: BuildProfile;
  readonly source: DebugEscalationSource;
  readonly expiresAt: string | null;
  readonly remainingMs: number;
  readonly tokenId?: string;
}

export interface SignedDebugTokenPayload {
  readonly product: string;
  readonly level: "debug";
  readonly expiresAt: string;
  readonly maxDurationMinutes: number;
  readonly buildId?: string;
  readonly issuedAt?: string;
  readonly tokenId?: string;
  readonly reason?: string;
}

export interface SignedDebugTokenEnvelope {
  /** 签名的原始 JSON 载荷字符串（避免键重排导致验签漂移） */
  readonly payload: string;
  /** Base64 或 Base64URL 编码的 Ed25519 签名 */
  readonly signature: string;
  /** 可选密钥标识 */
  readonly keyId?: string;
}

export interface DebugTokenActivationResult {
  readonly ok: boolean;
  readonly state: DebugEscalationState;
  readonly reason?: string;
}

export interface DebugEscalationControllerOptions {
  readonly logsDir: string;
  readonly fingerprint: BuildFingerprint;
  readonly logger: RollingJsonlLogger;
  /** Ed25519 验证公钥列表（PEM 或 KeyObject，支持多公钥轮换） */
  readonly publicKeys?: ReadonlyArray<string | KeyObject>;
  /** 可选时钟注入（单测用） */
  readonly now?: () => number;
  /** 状态变更回调（供 UI 刷新显示） */
  readonly onChange?: (state: DebugEscalationState) => void;
}

interface PersistedEscalationRecord {
  readonly source: "manual" | "signed-token";
  readonly expiresAt: string;
  readonly tokenId?: string;
}

function decodeBase64Flexible(input: string): Buffer {
  const normalized = input.trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, "base64");
}

function parseEnvelope(rawToken: string): SignedDebugTokenEnvelope | null {
  const trimmed = rawToken.trim();
  if (!trimmed) return null;

  // 形态 1：JSON 信封 { payload, signature, keyId? }
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof parsed.payload === "string" && typeof parsed.signature === "string") {
        return {
          payload: parsed.payload,
          signature: parsed.signature,
          ...(typeof parsed.keyId === "string" ? { keyId: parsed.keyId } : {}),
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  // 形态 2：紧凑格式 <base64url(payload)>.<base64url(signature)>
  const parts = trimmed.split(".");
  if (parts.length === 2 && parts[0] && parts[1]) {
    try {
      const payload = decodeBase64Flexible(parts[0]).toString("utf8");
      return { payload, signature: parts[1] };
    } catch {
      return null;
    }
  }

  return null;
}

function normalizePublicKey(key: string | KeyObject): KeyObject {
  return typeof key === "string" ? createPublicKey(key) : key;
}

/**
 * 使用 Ed25519 私钥签发短期诊断令牌（产出紧凑 <b64url(payload)>.<b64url(sig)> 或 JSON 信封）。
 */
export function signDebugEscalationToken(
  payload: SignedDebugTokenPayload,
  privateKey: string | KeyObject,
  options: { format?: "compact" | "json"; keyId?: string } = {},
): string {
  const payloadStr = JSON.stringify(payload);
  const sig = cryptoSign(null, Buffer.from(payloadStr, "utf8"), privateKey);
  if (options.format === "json") {
    const envelope: SignedDebugTokenEnvelope = {
      payload: payloadStr,
      signature: sig.toString("base64url"),
      ...(options.keyId ? { keyId: options.keyId } : {}),
    };
    return JSON.stringify(envelope);
  }
  return `${Buffer.from(payloadStr, "utf8").toString("base64url")}.${sig.toString("base64url")}`;
}

export interface VerifyDebugTokenOptions {
  readonly rawToken: string;
  readonly publicKeys: ReadonlyArray<string | KeyObject>;
  readonly expectedProduct: string;
  readonly expectedBuildId?: string;
  readonly nowMs: number;
}

export type VerifyDebugTokenResult =
  | { readonly ok: true; readonly payload: SignedDebugTokenPayload; readonly effectiveExpiresAtMs: number }
  | { readonly ok: false; readonly reason: string };

/** 纯函数：校验 Ed25519 诊断令牌签名、有效期、产品/buildId 绑定与 <= 30 分钟硬上限 */
export function verifyDebugEscalationToken(options: VerifyDebugTokenOptions): VerifyDebugTokenResult {
  if (!options.publicKeys || options.publicKeys.length === 0) {
    return { ok: false, reason: "no_public_keys_configured" };
  }
  const envelope = parseEnvelope(options.rawToken);
  if (!envelope) {
    return { ok: false, reason: "malformed_token" };
  }

  const payloadBytes = Buffer.from(envelope.payload, "utf8");
  const sigBytes = decodeBase64Flexible(envelope.signature);
  if (sigBytes.length !== 64) {
    return { ok: false, reason: "invalid_signature_length" };
  }

  let verified = false;
  for (const key of options.publicKeys) {
    try {
      const keyObj = normalizePublicKey(key);
      if (cryptoVerify(null, payloadBytes, keyObj, sigBytes)) {
        verified = true;
        break;
      }
    } catch {
      /* 尝试下一把公钥 */
    }
  }
  if (!verified) {
    return { ok: false, reason: "invalid_signature" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(envelope.payload);
  } catch {
    return { ok: false, reason: "invalid_payload_json" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "invalid_payload_shape" };
  }

  const p = parsed as Record<string, unknown>;
  if (p.level !== "debug") {
    return { ok: false, reason: "unsupported_level" };
  }
  if (typeof p.product !== "string" || p.product !== options.expectedProduct) {
    return { ok: false, reason: "product_mismatch" };
  }
  if (p.buildId !== undefined) {
    if (typeof p.buildId !== "string" || p.buildId !== options.expectedBuildId) {
      return { ok: false, reason: "build_id_mismatch" };
    }
  }
  if (
    typeof p.maxDurationMinutes !== "number" ||
    !Number.isFinite(p.maxDurationMinutes) ||
    p.maxDurationMinutes <= 0 ||
    p.maxDurationMinutes > MAX_DEBUG_ESCALATION_MINUTES
  ) {
    return { ok: false, reason: "duration_exceeds_limit" };
  }
  if (typeof p.expiresAt !== "string") {
    return { ok: false, reason: "missing_expires_at" };
  }
  const tokenExpiresAtMs = Date.parse(p.expiresAt);
  if (!Number.isFinite(tokenExpiresAtMs) || tokenExpiresAtMs <= options.nowMs) {
    return { ok: false, reason: "token_expired" };
  }

  const effectiveExpiresAtMs = Math.min(
    tokenExpiresAtMs,
    options.nowMs + Math.floor(p.maxDurationMinutes * 60_000),
    options.nowMs + MAX_DEBUG_ESCALATION_MS,
  );

  return {
    ok: true,
    payload: {
      product: p.product,
      level: "debug",
      expiresAt: p.expiresAt,
      maxDurationMinutes: p.maxDurationMinutes,
      ...(typeof p.buildId === "string" ? { buildId: p.buildId } : {}),
      ...(typeof p.issuedAt === "string" ? { issuedAt: p.issuedAt } : {}),
      ...(typeof p.tokenId === "string" ? { tokenId: p.tokenId } : {}),
      ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
    },
    effectiveExpiresAtMs,
  };
}

export class DebugEscalationController {
  readonly stateFilePath: string;
  private readonly logsDir: string;
  private readonly fingerprint: BuildFingerprint;
  private readonly logger: RollingJsonlLogger;
  private readonly publicKeys: ReadonlyArray<string | KeyObject>;
  private readonly now: () => number;
  private readonly onChange?: (state: DebugEscalationState) => void;
  private readonly defaultLevel: LogLevel;

  private activeSource: DebugEscalationSource = "default";
  private expiresAtMs: number | null = null;
  private tokenId?: string;
  private resetTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: DebugEscalationControllerOptions) {
    this.logsDir = options.logsDir;
    this.stateFilePath = join(options.logsDir, DEBUG_ESCALATION_STATE_FILENAME);
    this.fingerprint = options.fingerprint;
    this.logger = options.logger;
    this.publicKeys = options.publicKeys ?? [];
    this.now = options.now ?? (() => Date.now());
    this.onChange = options.onChange;
    this.defaultLevel = defaultLogLevelForProfile(options.fingerprint.profile);

    this.restoreFromDisk();
  }

  /** 读取当前提级状态；若已过截止时间则立即自动复位并清除持久化状态 */
  getState(): DebugEscalationState {
    const t = this.now();
    if (this.expiresAtMs !== null && t >= this.expiresAtMs) {
      this.resetToDefault(true, "expired");
    }
    const active = this.expiresAtMs !== null && this.expiresAtMs > t;
    return {
      active,
      level: this.logger.getLevel(),
      profile: this.fingerprint.profile,
      source: active ? this.activeSource : "default",
      expiresAt: active && this.expiresAtMs !== null ? new Date(this.expiresAtMs).toISOString() : null,
      remainingMs: active && this.expiresAtMs !== null ? Math.max(0, this.expiresAtMs - t) : 0,
      ...(active && this.tokenId ? { tokenId: this.tokenId } : {}),
    };
  }

  /**
   * 手动限时开启 DEBUG 日志（单次上限强制 <= 30 分钟，到期自动复位）。
   * 仅在 release-protected 下需持久化提级窗口；dev / internal-diag 默认即为 DEBUG。
   */
  activateManual(durationMinutes = MAX_DEBUG_ESCALATION_MINUTES): DebugEscalationState {
    if (typeof durationMinutes !== "number" || !Number.isFinite(durationMinutes) || durationMinutes <= 0) {
      throw new Error("durationMinutes must be a positive number");
    }
    if (this.fingerprint.profile !== "release-protected") {
      this.logger.setLevel("debug");
      return this.getState();
    }
    const clampedMinutes = Math.min(durationMinutes, MAX_DEBUG_ESCALATION_MINUTES);
    const expiresAtMs = this.now() + Math.floor(clampedMinutes * 60_000);
    this.applyEscalation("manual", expiresAtMs);
    this.logger.info("main", "diagnostics.debugEscalation.activated", {
      msg: `Temporary DEBUG logging enabled manually for ${clampedMinutes} minute(s)`,
      meta: { source: "manual", expiresAt: new Date(expiresAtMs).toISOString(), durationMinutes: clampedMinutes },
    });
    return this.getState();
  }

  /**
   * 导入并校验发布者 Ed25519 签名诊断令牌以限时激活 DEBUG 日志。
   * 签名无效、篡改、过期、产品/buildId 不匹配或 maxDurationMinutes > 30 均拒绝生效并写警告。
   */
  activateWithToken(rawToken: string): DebugTokenActivationResult {
    const verification = verifyDebugEscalationToken({
      rawToken,
      publicKeys: this.publicKeys,
      expectedProduct: this.fingerprint.product,
      expectedBuildId: this.fingerprint.buildId,
      nowMs: this.now(),
    });
    if (!verification.ok) {
      this.logger.warn("main", "diagnostics.debugToken.rejected", {
        msg: `Rejected diagnostic token: ${verification.reason}`,
        meta: { reason: verification.reason },
      });
      return { ok: false, reason: verification.reason, state: this.getState() };
    }

    this.applyEscalation("signed-token", verification.effectiveExpiresAtMs, verification.payload.tokenId);
    this.logger.info("main", "diagnostics.debugEscalation.activated", {
      msg: "Temporary DEBUG logging enabled via signed diagnostic token",
      meta: {
        source: "signed-token",
        expiresAt: new Date(verification.effectiveExpiresAtMs).toISOString(),
        ...(verification.payload.tokenId ? { tokenId: verification.payload.tokenId } : {}),
      },
    });
    return { ok: true, state: this.getState() };
  }

  /** 手动立即关闭限时 DEBUG，删除持久化文件并复位默认级别 */
  deactivate(): DebugEscalationState {
    this.resetToDefault(true, "manual_deactivated");
    return this.getState();
  }

  /** 进程退出前释放定时器（保留未过期持久化状态供下次启动恢复或自动过期清理） */
  dispose(): void {
    if (this.resetTimer) {
      clearTimeout(this.resetTimer);
      this.resetTimer = null;
    }
  }

  private applyEscalation(
    source: "manual" | "signed-token",
    expiresAtMs: number,
    tokenId?: string,
  ): void {
    this.activeSource = source;
    this.expiresAtMs = expiresAtMs;
    this.tokenId = tokenId;
    this.logger.setLevel("debug");
    this.persistToDisk({
      source,
      expiresAt: new Date(expiresAtMs).toISOString(),
      ...(tokenId ? { tokenId } : {}),
    });
    this.scheduleReset();
    this.notifyChange();
  }

  private restoreFromDisk(): void {
    this.logger.setLevel(this.defaultLevel);
    if (!existsSync(this.stateFilePath)) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.stateFilePath, "utf8"));
    } catch {
      this.removeStateFile();
      return;
    }

    const rec = parsed as Partial<PersistedEscalationRecord> | null;
    if (
      !rec ||
      (rec.source !== "manual" && rec.source !== "signed-token") ||
      typeof rec.expiresAt !== "string"
    ) {
      this.removeStateFile();
      return;
    }

    const t = this.now();
    const expMs = Date.parse(rec.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= t) {
      // 重启检测到已过期截止时间戳：自动清除并保持默认 INFO 级别
      this.removeStateFile();
      this.logger.setLevel(this.defaultLevel);
      return;
    }

    if (this.fingerprint.profile !== "release-protected") {
      // 非生产构型默认即 DEBUG，清理冗余状态文件
      this.removeStateFile();
      this.logger.setLevel(this.defaultLevel);
      return;
    }

    // 防本地篡改延长：最大不超过 now + 30 分钟
    const clampedExp = Math.min(expMs, t + MAX_DEBUG_ESCALATION_MS);
    this.activeSource = rec.source;
    this.expiresAtMs = clampedExp;
    this.tokenId = typeof rec.tokenId === "string" ? rec.tokenId : undefined;
    this.logger.setLevel("debug");
    this.scheduleReset();
  }

  private scheduleReset(): void {
    if (this.resetTimer) {
      clearTimeout(this.resetTimer);
      this.resetTimer = null;
    }
    if (this.expiresAtMs === null) return;
    const delay = Math.max(0, this.expiresAtMs - this.now());
    this.resetTimer = setTimeout(() => {
      this.resetToDefault(true, "expired");
    }, delay);
    this.resetTimer.unref?.();
  }

  private resetToDefault(deleteDiskState: boolean, reason: string): void {
    const wasActive = this.expiresAtMs !== null;
    if (this.resetTimer) {
      clearTimeout(this.resetTimer);
      this.resetTimer = null;
    }
    this.activeSource = "default";
    this.expiresAtMs = null;
    this.tokenId = undefined;
    this.logger.setLevel(this.defaultLevel);
    if (deleteDiskState) {
      this.removeStateFile();
    }
    if (wasActive) {
      this.logger.info("main", "diagnostics.debugEscalation.reset", {
        msg: `Temporary DEBUG logging reset to ${this.defaultLevel} (${reason})`,
        meta: { reason, level: this.defaultLevel },
      });
      this.notifyChange();
    }
  }

  private persistToDisk(record: PersistedEscalationRecord): void {
    try {
      mkdirSync(this.logsDir, { recursive: true, mode: 0o700 });
      writeFileSync(this.stateFilePath, JSON.stringify(record, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      if (process.platform !== "win32") {
        try {
          chmodSync(this.stateFilePath, 0o600);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* 持久化失败不阻断当前会话日志提级 */
    }
  }

  private removeStateFile(): void {
    try {
      if (existsSync(this.stateFilePath)) {
        unlinkSync(this.stateFilePath);
      }
    } catch {
      /* ignore */
    }
  }

  private notifyChange(): void {
    if (!this.onChange) return;
    try {
      this.onChange(this.getState());
    } catch {
      /* ignore callback errors */
    }
  }
}
