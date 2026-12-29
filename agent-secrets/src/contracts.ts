/**
 * 契约类型与纯函数（自 index.ts 拆出，供子路径模块引用）。
 *
 * 拆出动机（agent-host-remote-packaging 真机 E2E 实证）：redactor.ts 引
 * ./index.js 形成包内循环——esbuild CJS bundle（agent-entry 打包）经
 * barrel tree-shaking 不彻底把 import-cli（top-level await）拖进图而崩。
 * 子路径消费方（@zero/agent-secrets/redactor、/file-store）只应依赖本模块。
 */

export type SecretScope = "global" | "project" | "remote-host" | "connector-account";

export const SECRET_SCOPES: readonly SecretScope[] = [
  "global",
  "project",
  "remote-host",
  "connector-account",
];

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

export interface SecretStoreChangeEvent {
  readonly action: "set" | "delete";
  readonly ref: SecretRef;
}

export type SecretStoreChangeListener = (event: SecretStoreChangeEvent) => void | Promise<void>;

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

/**
 * 通用 SecretStore 变更观察包装器：
 * 通过 Proxy 透明保留底层实现的所有附加属性/方法（如 FileSecretStore.filePath / setIfAbsent），
 * 并在 set / delete / setIfAbsent("created") 完成后同步等待触发 onChange 回调（吞掉观察者异常以不破坏主流程）。
 */
export function observeSecretStore<T extends SecretStore>(
  store: T,
  onChange: SecretStoreChangeListener,
): T {
  const notify = async (event: SecretStoreChangeEvent): Promise<void> => {
    try {
      await onChange(event);
    } catch {
      /* 观察者异常不阻断凭据读写 */
    }
  };

  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "set") {
        return async (ref: SecretRef, value: string, expiresAt?: string): Promise<void> => {
          await target.set(ref, value, expiresAt);
          await notify({ action: "set", ref });
        };
      }
      if (prop === "delete") {
        return async (ref: SecretRef): Promise<boolean> => {
          const existed = await target.delete(ref);
          if (existed) {
            await notify({ action: "delete", ref });
          }
          return existed;
        };
      }
      if (prop === "setIfAbsent") {
        const raw = Reflect.get(target, prop, target);
        if (typeof raw === "function") {
          return async (ref: SecretRef, value: string): Promise<unknown> => {
            const result = await raw.call(target, ref, value);
            if (result === "created") {
              await notify({ action: "set", ref });
            }
            return result;
          };
        }
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// L2 内置高置信凭证正则模式库
// ─────────────────────────────────────────────────────────────────────────────

const REDACTED = "[REDACTED]";

/** 多行 PEM 私钥块（含 OPENSSH / RSA / EC / PKCS8 等） */
const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

/** Bearer Token（保留 Bearer 前缀便于排障，不跨行） */
const BEARER_TOKEN_RE = /\b(Bearer[ \t]+)([A-Za-z0-9._~+/=-]{8,})/gi;

/** OpenAI / Anthropic 等 sk- 前缀密钥（至少 16 字符后缀，避免短字符串误伤） */
const SK_TOKEN_RE = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{16,}/g;

/** GitHub Personal Access Token（classic ghp_ 与 fine-grained github_pat_） */
const GITHUB_TOKEN_RE =
  /(?<![A-Za-z0-9_])(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g;

/** URL Basic Auth（保留 scheme:// 与 host，仅脱敏 user:pass 段） */
const URL_BASIC_AUTH_RE =
  /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@?#]+:[^/\s@?#]+)@(?=[^\s/@?#]+)/gi;

/** WPS 会话 Cookie / Query 参数 wps_sid=<value>（幂等跳过已脱敏值） */
const WPS_SID_RE = /\b(wps_sid=)(?!\[REDACTED\])([^;\s&"'<>]+)/gi;

/** L2：内置高置信凭证正则模式脱敏（幂等） */
export function redactCredentialPatterns(text: string): string {
  if (!text) return text;
  return text
    .replace(PEM_PRIVATE_KEY_RE, REDACTED)
    .replace(URL_BASIC_AUTH_RE, `$1${REDACTED}@`)
    .replace(BEARER_TOKEN_RE, `$1${REDACTED}`)
    .replace(SK_TOKEN_RE, REDACTED)
    .replace(GITHUB_TOKEN_RE, REDACTED)
    .replace(WPS_SID_RE, `$1${REDACTED}`);
}

/**
 * 双层日志/事件脱敏：
 * - L1：按长度降序精确替换长度 >= 8 的已知密钥明文，避免短子串抢先截断长密钥；
 * - L2：匹配常见高置信凭证正则模式（Bearer / sk-* / ghp_ / github_pat_ / PEM 私钥 / URL Basic Auth / wps_sid=）。
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  if (!text) return text;
  let result = text;
  if (secrets.length > 0) {
    const sorted = [...new Set(secrets.filter((s) => s.length >= 8))].sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      result = result.split(secret).join(REDACTED);
    }
  }
  return redactCredentialPatterns(result);
}
