/**
 * 契约类型与纯函数（自 index.ts 拆出，供子路径模块引用）。
 *
 * 拆出动机（agent-host-remote-packaging 真机 E2E 实证）：redactor.ts 引
 * ./index.js 形成包内循环——esbuild CJS bundle（agent-entry 打包）经
 * barrel tree-shaking 不彻底把 import-cli（top-level await）拖进图而崩。
 * 子路径消费方（@zero/agent-secrets/redactor、/file-store）只应依赖本模块。
 */

export type SecretScope = "global" | "project" | "remote-host" | "connector-account";

export interface SecretRef {
  /** 逻辑名，如 "model.anthropic.key" / "connector.gmail.refresh" */
  readonly key: string;
  readonly scope: SecretScope;
  /** scope 限定符：项目 id / 远程主机 id / 账户 id */
  readonly qualifier?: string;
}

export interface SecretRecord {
  readonly ref: SecretRef;
  /** 明文只在内存中短暂存在，禁止写入日志 */
  readonly value: string;
  readonly updatedAt: string;
  /** 过期时间；OAuth refresh token 等可无过期 */
  readonly expiresAt?: string;
}

export interface TokenRefreshResult {
  readonly value: string;
  readonly expiresAt: string;
}

/**
 * SecretStore — 凭据读写与刷新。
 * 实现必须支持：脱敏展示、按 scope 隔离、删除。
 *
 * refresh 语义（2.4 修订）：OAuth 刷新由 connector 类调用方执行，
 * 成功后经 set() 写回；本方法仅作为「store 不支持刷新」的显式标记，
 * 实现应返回 null（FileSecretStore 即如此）。
 */
export interface SecretStore {
  get(ref: SecretRef): Promise<SecretRecord | null>;
  set(ref: SecretRef, value: string, expiresAt?: string): Promise<void>;
  delete(ref: SecretRef): Promise<boolean>;
  list(scope: SecretScope, qualifier?: string): Promise<SecretRef[]>;
  /** OAuth 类凭据刷新；不支持刷新的实现返回 null（刷新职责在 connector，见上） */
  refresh(ref: SecretRef): Promise<TokenRefreshResult | null>;
}

/** 日志/事件脱敏：把疑似密钥替换为占位符 */
export function redactSecrets(text: string, secrets: string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length >= 8) result = result.split(secret).join("[REDACTED]");
  }
  return result;
}
