/**
 * 双层脱敏引擎与 observeSecretStore 单元测试（platform-diagnostics-and-symbolication Task 1.4）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSecretStore } from "./file-store.js";
import {
  createRedactor,
  observeSecretStore,
  redactCredentialPatterns,
  redactSecrets,
} from "./redactor.js";
import type { SecretRef, SecretScope, SecretStore } from "./contracts.js";

test("L1 按长度降序替换且覆盖全作用域，避免短子串抢先截断长密钥", async () => {
  const dir = await mkdtemp(join(tmpdir(), "redactor-l1-"));
  try {
    const store = new FileSecretStore({ filePath: join(dir, "secrets.enc"), machineId: "m1" });
    await store.set({ key: "k.short", scope: "global" }, "customkey");
    await store.set({ key: "k.long", scope: "project", qualifier: "p1" }, "customkey-extended-secret-999");
    await store.set({ key: "k.remote", scope: "remote-host", qualifier: "h1" }, "remote-host-password-12345");
    await store.set({ key: "k.conn", scope: "connector-account", qualifier: "acc1" }, "connector-refresh-token-xyz");
    await store.set({ key: "k.tiny", scope: "global" }, "1234567"); // < 8 chars

    const redactor = createRedactor(store);
    await redactor.reload();

    const sample =
      "long=customkey-extended-secret-999 short=customkey remote=remote-host-password-12345 conn=connector-refresh-token-xyz tiny=1234567";
    const out = redactor.redact(sample);
    assert.equal(
      out,
      "long=[REDACTED] short=[REDACTED] remote=[REDACTED] conn=[REDACTED] tiny=1234567",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("L2 正则覆盖 Bearer / sk-* / ghp_ / github_pat_ / 多行 PEM / URL Basic Auth / wps_sid=", () => {
  const pem = [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB",
    "AAAAMwAAAAtzc2gtZWQyNTUxOQAAACB1234567890abcdef",
    "-----END OPENSSH PRIVATE KEY-----",
  ].join("\n");

  const input = [
    "HTTP 401 Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def",
    "openai=sk-proj-AbCdEfGhIjKlMnOpQrSt1234",
    "gh_classic=ghp_1234567890abcdefghij123456",
    "gh_fine=github_pat_11ABCDEFG_0123456789abcdefghij",
    "git=https://alice:s3cr3tPass@git.example.com/repo.git",
    "Cookie: a=1; wps_sid=V02Sabc123456789; b=2",
    "url=https://im.wps.cn/api?wps_sid=V02Sxyz987654321&ok=1",
    `key=${pem}`,
  ].join("\n");

  const out = redactCredentialPatterns(input);

  assert.ok(out.includes("HTTP 401 Authorization: Bearer [REDACTED]"), "Bearer 保留头上下文");
  assert.ok(!out.includes("eyJhbGciOi"), "Bearer token 被清除");
  assert.ok(out.includes("openai=[REDACTED]"), "sk-* 被脱敏");
  assert.ok(out.includes("gh_classic=[REDACTED]"), "ghp_ 被脱敏");
  assert.ok(out.includes("gh_fine=[REDACTED]"), "github_pat_ 被脱敏");
  assert.ok(out.includes("git=https://[REDACTED]@git.example.com/repo.git"), "URL Basic Auth 保留协议与主机");
  assert.ok(!out.includes("s3cr3tPass"), "URL 密码被清除");
  assert.ok(out.includes("Cookie: a=1; wps_sid=[REDACTED]; b=2"), "Cookie wps_sid 被脱敏");
  assert.ok(out.includes("url=https://im.wps.cn/api?wps_sid=[REDACTED]&ok=1"), "Query wps_sid 被脱敏");
  assert.ok(out.includes("key=[REDACTED]"), "多行 PEM 私钥块整体脱敏");
  assert.ok(!out.includes("OPENSSH PRIVATE KEY") && !out.includes("b3BlbnNzaC"), "PEM 无残留片段");

  // 幂等性：再次执行输出不变
  assert.equal(redactCredentialPatterns(out), out);
});

test("redactSecrets 同时执行 L1 字面量 + L2 正则双层脱敏", () => {
  const out = redactSecrets(
    "l1=my-internal-gateway-token bearer=Bearer abcd1234efgh5678",
    ["my-internal-gateway-token"],
  );
  assert.equal(out, "l1=[REDACTED] bearer=Bearer [REDACTED]");
});

test("observeSecretStore 包装任意 SecretStore 实现：保留属性且 set/delete/setIfAbsent 自动触发刷新", async () => {
  const dir = await mkdtemp(join(tmpdir(), "redactor-obs-"));
  try {
    const raw = new FileSecretStore({ filePath: join(dir, "secrets.enc"), machineId: "m2" });
    const events: string[] = [];
    const redactor = createRedactor(raw);
    const observed = observeSecretStore(raw, async (ev) => {
      events.push(`${ev.action}:${ev.ref.key}`);
      await redactor.reload();
    });

    // Proxy 保留底层 FileSecretStore 的 filePath 属性
    assert.equal((observed as unknown as { filePath: string }).filePath, join(dir, "secrets.enc"));

    const ref: SecretRef = { key: "model.custom.key", scope: "global" };
    await observed.set(ref, "internal-secret-alpha-001");
    assert.equal(redactor.redact("leaked internal-secret-alpha-001"), "leaked [REDACTED]");

    // setIfAbsent 创建时亦触发刷新
    const ref2: SecretRef = { key: "model.custom.key2", scope: "global" };
    assert.equal(await observed.setIfAbsent(ref2, "internal-secret-beta-002"), "created");
    assert.equal(redactor.redact("leaked internal-secret-beta-002"), "leaked [REDACTED]");

    // delete 存在条目触发刷新
    assert.equal(await observed.delete(ref), true);
    assert.equal(redactor.redact("after delete internal-secret-alpha-001"), "after delete internal-secret-alpha-001");
    // delete 不存在条目不重复触发
    assert.equal(await observed.delete(ref), false);

    assert.deepEqual(events, [
      "set:model.custom.key",
      "set:model.custom.key2",
      "delete:model.custom.key",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("observeSecretStore 对自定义内存 SecretStore 桩同样生效且吞掉观察者异常", async () => {
  const map = new Map<string, string>();
  const mockStore: SecretStore = {
    async get(ref) {
      const value = map.get(`${ref.scope}:${ref.key}`);
      return value ? { ref, value, updatedAt: new Date().toISOString() } : null;
    },
    async set(ref, value) {
      map.set(`${ref.scope}:${ref.key}`, value);
    },
    async delete(ref) {
      return map.delete(`${ref.scope}:${ref.key}`);
    },
    async list(scope: SecretScope) {
      return [...map.keys()]
        .filter((k) => k.startsWith(`${scope}:`))
        .map((k) => ({ scope, key: k.slice(scope.length + 1) }));
    },
    async refresh() {
      return null;
    },
  };

  let called = 0;
  const wrapped = observeSecretStore(mockStore, async () => {
    called++;
    throw new Error("observer boom");
  });
  await wrapped.set({ key: "k1", scope: "global" }, "value-12345678");
  assert.equal(called, 1);
  assert.equal((await wrapped.get({ key: "k1", scope: "global" }))?.value, "value-12345678");
});
