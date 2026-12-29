/**
 * createRedactor — 双层快照式脱敏器（agent-secrets-impl 决策 6 + platform-diagnostics-and-symbolication D1）。
 *
 * L1：从 SecretStore 全作用域拉取长度 >= 8 的凭据明文，按长度降序精确替换为 [REDACTED]；
 * L2：叠加内置高置信凭证正则库（Bearer / sk-* / ghp_ / github_pat_ / 多行 PEM 私钥 / URL Basic Auth / wps_sid=）。
 *
 * 返回形状可直接赋给 DefaultPolicyEngineOptions.redact / RollingJsonlLogger / DefaultObservabilityStore。
 * 搭配 observeSecretStore(store, () => redactor.reload()) 可保证 set/delete 变更后实时刷新快照。
 */

import {
  SECRET_SCOPES,
  observeSecretStore,
  redactCredentialPatterns,
  redactSecrets,
  type SecretStore,
  type SecretStoreChangeEvent,
  type SecretStoreChangeListener,
} from "./contracts.js";

export {
  observeSecretStore,
  redactCredentialPatterns,
  redactSecrets,
  type SecretStoreChangeEvent,
  type SecretStoreChangeListener,
};

export interface SecretRedactor {
  /** 双层脱敏：L1 实时快照字面量替换（长度 >= 8 降序）+ L2 常见凭证正则模式替换 */
  redact(text: string): string;
  /** 重建 L1 快照（store 写入/删除后调用；并发调用自动串行保证最新态） */
  reload(): Promise<void>;
}

export function createRedactor(store: SecretStore): SecretRedactor {
  let snapshot: string[] = [];
  let inFlight: Promise<void> | null = null;
  let needsRerun = false;

  async function loadSnapshotOnce(): Promise<void> {
    const values = new Set<string>();
    for (const scope of SECRET_SCOPES) {
      const refs = await store.list(scope);
      for (const ref of refs) {
        const rec = await store.get(ref);
        if (rec && rec.value.length >= 8) {
          values.add(rec.value);
        }
      }
    }
    snapshot = [...values].sort((a, b) => b.length - a.length);
  }

  async function reload(): Promise<void> {
    if (inFlight) {
      needsRerun = true;
      await inFlight;
      return;
    }
    const run = (async () => {
      do {
        needsRerun = false;
        await loadSnapshotOnce();
      } while (needsRerun);
    })();
    inFlight = run;
    try {
      await run;
    } finally {
      if (inFlight === run) {
        inFlight = null;
      }
    }
  }

  return {
    redact(text: string): string {
      return redactSecrets(text, snapshot);
    },
    reload,
  };
}
