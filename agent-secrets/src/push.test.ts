/**
 * 推送协议单元测试：白名单最小化、幂等推送、hostId 校验、list 不回明文。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSecretStore } from "./file-store.js";
import { pushSecretsToHost, handleSecretsPush } from "./push.js";
import type { SecretsPutRequest, SecretsListRequest } from "./index.js";

async function tmpPath(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zero-secrets-push-"));
  return join(dir, name);
}

test("白名单最小化：只推 secretRefs 列出的 ref", async () => {
  const desktop = new FileSecretStore({ filePath: await tmpPath("desktop.enc"), machineId: "m" });
  await desktop.set({ key: "model.anthropic.key", scope: "global" }, "anthropic-secret-value");
  await desktop.set({ key: "model.openai.key", scope: "global" }, "openai-secret-value-xyz");

  const proxy = new FileSecretStore({ filePath: await tmpPath("proxy.enc"), machineId: "proxy-machine" });
  const seen: string[] = [];
  const result = await pushSecretsToHost({
    hostId: "gpu-box-01",
    secretRefs: ["model.anthropic.key"], // 白名单只含一个
    store: desktop,
    invoke: async (req) => {
      seen.push((req as SecretsPutRequest).key);
      return handleSecretsPush(req as SecretsPutRequest, { selfHostId: "gpu-box-01", store: proxy });
    },
  });

  assert.deepEqual(seen, ["model.anthropic.key"]);
  assert.deepEqual(result.pushed, ["model.anthropic.key"]);
  assert.equal(result.failed.length, 0);
  // 代理端只有白名单内的凭据
  const refs = await proxy.list("remote-host", "gpu-box-01");
  assert.equal(refs.length, 1);
  assert.equal(refs[0].key, "model.anthropic.key");
});

test("幂等推送：重复推送不产生重复条目", async () => {
  const desktop = new FileSecretStore({ filePath: await tmpPath("desktop.enc"), machineId: "m" });
  await desktop.set({ key: "model.anthropic.key", scope: "global" }, "secret-value-123");
  const proxy = new FileSecretStore({ filePath: await tmpPath("proxy.enc"), machineId: "pm" });
  const invoke = async (req: unknown) =>
    handleSecretsPush(req as SecretsPutRequest, { selfHostId: "h1", store: proxy });

  const opts = { hostId: "h1", secretRefs: ["model.anthropic.key"], store: desktop, invoke };
  await pushSecretsToHost(opts);
  await pushSecretsToHost(opts);
  const refs = await proxy.list("remote-host", "h1");
  assert.equal(refs.length, 1);
});

test("桌面端缺失的 ref 记入 failed 不中断", async () => {
  const desktop = new FileSecretStore({ filePath: await tmpPath("desktop.enc"), machineId: "m" });
  await desktop.set({ key: "model.anthropic.key", scope: "global" }, "exists-value-123");
  const proxy = new FileSecretStore({ filePath: await tmpPath("proxy.enc"), machineId: "pm" });
  const result = await pushSecretsToHost({
    hostId: "h1",
    secretRefs: ["model.anthropic.key", "tool.missing.key"],
    store: desktop,
    invoke: async (req) => handleSecretsPush(req as SecretsPutRequest, { selfHostId: "h1", store: proxy }),
  });
  assert.deepEqual(result.pushed, ["model.anthropic.key"]);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].key, "tool.missing.key");
  assert.match(result.failed[0].error, /not found/);
});

test("hostId 校验：不匹配拒绝", async () => {
  const proxy = new FileSecretStore({ filePath: await tmpPath("proxy.enc"), machineId: "pm" });
  const response = await handleSecretsPush(
    { op: "secrets.put", hostId: "other-host", key: "k", value: "v" },
    { selfHostId: "self-host", store: proxy },
  );
  assert.equal(response.ok, false);
  assert.match((response as { error?: string }).error ?? "", /mismatch/);
});

test("secrets.list 只返回 ref 不回明文", async () => {
  const proxy = new FileSecretStore({ filePath: await tmpPath("proxy.enc"), machineId: "pm" });
  await handleSecretsPush(
    { op: "secrets.put", hostId: "h1", key: "model.anthropic.key", value: "topsecret-value-999" },
    { selfHostId: "h1", store: proxy },
  );
  const response = await handleSecretsPush({ op: "secrets.list", hostId: "h1" }, { selfHostId: "h1", store: proxy });
  assert.equal(response.ok, true);
  const refs = (response as { refs?: string[] }).refs ?? [];
  assert.equal(refs.length, 1);
  assert.equal(refs[0], "remote-host:h1:model.anthropic.key");
  assert.ok(!JSON.stringify(response).includes("topsecret-value-999"), "list 响应不得含明文");
});
