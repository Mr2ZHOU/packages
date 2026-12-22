/**
 * remote-host 凭据推送（agent-secrets-impl 决策 8）。
 *
 * 宿主侧：按远程主机配置的 secretRefs 白名单逐条 store.get → 经 transport
 * invoke 通道发 secrets.put；首次连接或 secretRefs 变更时触发。
 *
 * 代理侧：handleSecretsPush 处理 secrets.put / secrets.list 指令，写入本地
 * FileSecretStore（scope=remote-host，qualifier=hostId）。proxy-agent 实际
 * 接线随 2.13（本模块只提供可复用的 handler 与推送器，不依赖 transport 包）。
 */

import type { SecretRef, SecretStore, SecretsListRequest, SecretsListResponse, SecretsPutRequest, SecretsPutResponse } from "./index.js";
import { compositeKey } from "./file-store.js";

// ─────────────────────────────────────────────────────────────────────────────
// 宿主侧推送器
// ─────────────────────────────────────────────────────────────────────────────

/** transport invoke 通道的最小抽象（宿主注入实际通道实现） */
export type InvokeFn = (request: unknown) => Promise<unknown>;

export interface SecretPusherOptions {
  /** 目标主机 id（须与代理端自身 id 一致） */
  hostId: string;
  /** 远程主机配置的 secretRefs 白名单（global scope 逻辑名） */
  secretRefs: string[];
  /** 桌面端 store（凭据来源） */
  store: SecretStore;
  /** transport invoke 通道 */
  invoke: InvokeFn;
}

export interface SecretPushResult {
  pushed: string[];
  failed: Array<{ key: string; error: string }>;
}

/**
 * 按白名单推送凭据到代理端。白名单最小化：只推 secretRefs 列出的 ref；
 * 桌面端不存在的 ref 记入 failed（不中断其余条目）。幂等：代理端按复合键覆盖。
 */
export async function pushSecretsToHost(options: SecretPusherOptions): Promise<SecretPushResult> {
  const { hostId, secretRefs, store, invoke } = options;
  const pushed: string[] = [];
  const failed: SecretPushResult["failed"] = [];

  for (const key of secretRefs) {
    const ref: SecretRef = { key, scope: "global" };
    try {
      const record = await store.get(ref);
      if (!record) {
        failed.push({ key, error: "not found in desktop store" });
        continue;
      }
      const request: SecretsPutRequest = {
        op: "secrets.put",
        hostId,
        key,
        value: record.value,
        ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
      };
      const response = (await invoke(request)) as SecretsPutResponse;
      if (response.ok && response.storedRef) pushed.push(key);
      else failed.push({ key, error: response.error ?? "proxy rejected" });
    } catch (err) {
      failed.push({ key, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { pushed, failed };
}

// ─────────────────────────────────────────────────────────────────────────────
// 代理侧 handler（proxy-agent 2.13 接线用）
// ─────────────────────────────────────────────────────────────────────────────

export interface SecretsProxyHandlerOptions {
  /** 代理端自身主机 id（hostId 校验） */
  selfHostId: string;
  /** 代理端本地 store（remote-host scope 权威存储） */
  store: SecretStore;
}

/** 处理推送指令；返回形状与 SecretsPushResponse 对齐（供 invoke handler 注册） */
export async function handleSecretsPush(
  request: SecretsPutRequest | SecretsListRequest,
  options: SecretsProxyHandlerOptions,
): Promise<SecretsPutResponse | SecretsListResponse> {
  const { selfHostId, store } = options;
  if (request.hostId !== selfHostId) {
    return { ok: false, error: `hostId mismatch: ${request.hostId} != ${selfHostId}` };
  }

  if (request.op === "secrets.put") {
    const ref: SecretRef = { key: request.key, scope: "remote-host", qualifier: request.hostId };
    try {
      await store.set(ref, request.value, request.expiresAt);
      return { ok: true, storedRef: compositeKey(ref) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // secrets.list：只返回 ref 复合键，不返回明文
  const refs = await store.list("remote-host", request.hostId);
  return { ok: true, refs: refs.map((r) => compositeKey(r)) };
}
