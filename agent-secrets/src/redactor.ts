/**
 * createRedactor — 快照式脱敏器（agent-secrets-impl 决策 6）。
 *
 * 构建时从 store 拉取全部凭据明文形成快照；redact(text) 将快照中
 * 长度 ≥8 的明文替换为 [REDACTED]（复用 redactSecrets）；reload() 重建快照。
 * 返回形状可直接赋给 DefaultPolicyEngineOptions.redact（(text) => string）。
 *
 * 明文只在内存快照中短暂驻留；store 每次 set/delete 后由调用方（或
 * FileSecretStore 的 onChange 实现层回调）触发 reload 重建快照。
 */

import { redactSecrets, type SecretStore } from "./contracts.js";

export interface SecretRedactor {
  /** 脱敏：快照中长度 ≥8 的明文替换为 [REDACTED] */
  redact(text: string): string;
  /** 重建快照（store 写入/删除后调用） */
  reload(): Promise<void>;
}

export function createRedactor(store: SecretStore): SecretRedactor {
  let snapshot: string[] = [];

  async function reload(): Promise<void> {
    const values: string[] = [];
    for (const scope of ["global", "project", "remote-host", "connector-account"] as const) {
      const refs = await store.list(scope);
      for (const ref of refs) {
        const rec = await store.get(ref);
        if (rec) values.push(rec.value);
      }
    }
    snapshot = values;
  }

  return {
    redact(text: string): string {
      return redactSecrets(text, snapshot);
    },
    reload,
  };
}
