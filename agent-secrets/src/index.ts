/**
 * Secret store contracts — 凭据管理公共契约。
 *
 * 公共包定义接口与脱敏规则；具体存储由宿主实现：
 * Windows Credential Manager / macOS Keychain / Linux Secret Service /
 * Electron safeStorage / Unix Proxy 加密文件。
 *
 * 本包附带 FileSecretStore（加密文件后端）与 createRedactor 实现，
 * 见 ./file-store.js 与 ./redactor.js。
 *
 * 契约类型与 redactSecrets 纯函数实现在 ./contracts.js（本文件 re-export）——
 * 子路径模块（redactor/file-store）依赖 contracts 而非 index，避免包内循环
 * （esbuild CJS bundle 实证：循环经 barrel 把 import-cli 拖进图而崩）。
 */

export {
  SECRET_SCOPES,
  type SecretScope,
  type SecretRef,
  type SecretRecord,
  type TokenRefreshResult,
  type SecretStore,
  type SecretStoreChangeEvent,
  type SecretStoreChangeListener,
  observeSecretStore,
  redactCredentialPatterns,
  redactSecrets,
} from "./contracts.js";

// ─────────────────────────────────────────────────────────────────────────────
// keyRef 命名规范（四族，2.7 / 2.10 / host-dual-mode 引用依据）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * keyRef 四族命名规范（写入配置的引用名，scope 由消费方决定）：
 *
 * - `model.<provider>.key`        — 模型/网关密钥，如 model.anthropic.key、
 *                                   model.openai.key、model.embedding.key
 * - `tool.<tool-id>.<field>`      — 工具/技能密钥，如 tool.github.token、
 *                                   tool.google-cse.key
 * - `connector.<id>.<accountId>.<refresh|access>` — 连接器 OAuth 凭据（2.10 预留），
 *                                   如 connector.gmail.acc1.refresh
 * - `ssh.<profileId>.<password|passphrase>` — SSH 连接凭据（host-dual-mode），
 *                                   如 ssh.office.password、ssh.office.passphrase；
 *                                   keyPath 为文件路径非秘密，明文存 agent-config
 *                                   profile，不入 store
 *
 * 非目标（不入 store）：proxy 会话 token（生命周期随进程）、用户身份登录态（宿主层职责）。
 * （host-dual-mode 修订：SSH 凭据从「归 ssh-agent」改为入 store 第四族——
 * password 认证与加密私钥口令需要跨平台托管，ssh-agent 不覆盖 Windows password 场景。）
 */

// ─────────────────────────────────────────────────────────────────────────────
// remote-host 凭据推送协议（transport invoke 通道指令形状）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 桌面端 → 代理端的凭据推送指令（经 transport invoke 通道，Bearer 认证承载）。
 * 推送时机：首次连接或远程主机配置的 secretRefs 变更时；任务运行期取用不经过网络。
 */

/** secrets.put — 推送单条凭据（代理端写入本地加密文件，scope=remote-host） */
export interface SecretsPutRequest {
  readonly op: "secrets.put";
  /** 目标主机 id（代理端校验与自身 id 一致） */
  readonly hostId: string;
  readonly key: string;
  readonly value: string;
  readonly expiresAt?: string;
}

export interface SecretsPutResponse {
  readonly ok: boolean;
  /** 代理端存储后的复合键（scope:qualifier:key） */
  readonly storedRef?: string;
  readonly error?: string;
}

/** secrets.list — 查询代理端已存的 remote-host 凭据 ref（不返回明文） */
export interface SecretsListRequest {
  readonly op: "secrets.list";
  readonly hostId: string;
}

export interface SecretsListResponse {
  readonly ok: boolean;
  readonly refs?: string[];
  readonly error?: string;
}

export type SecretsPushRequest = SecretsPutRequest | SecretsListRequest;
export type SecretsPushResponse = SecretsPutResponse | SecretsListResponse;

// ── 实现导出（FileSecretStore / redactor / 推送协议 / 迁移与消费辅助） ──
export { FileSecretStore, compositeKey, resolveMachineId, type FileSecretStoreOptions } from "./file-store.js";
export { createRedactor, type SecretRedactor } from "./redactor.js";
export {
  pushSecretsToHost,
  handleSecretsPush,
  type InvokeFn,
  type SecretPusherOptions,
  type SecretPushResult,
  type SecretsProxyHandlerOptions,
} from "./push.js";
export { resolveSkillAuthValue, resolveSkillAuthValues, type ResolvedSkillAuth } from "./auth-resolver.js";
export { skillAuthRef, EMBEDDING_KEY_REF, importPlaintextSecrets, type PlaintextFinding, type ImportResult } from "./import-cli.js";
