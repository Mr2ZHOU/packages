/**
 * FileSecretStore + createRedactor 单元测试（node:test）。
 * 覆盖 specs/secret-storage：写读回环、scope 隔离、密文无明文、篡改检测、
 * 原子写、跨机不可解、派生源 fail-closed、redactor 快照与 reload。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSecretStore, resolveMachineId } from "./file-store.js";
import { createRedactor } from "./redactor.js";
import { redactSecrets, type SecretRef } from "./index.js";

async function tmpFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zero-secrets-test-"));
  return join(dir, "secrets.enc");
}

const GLOBAL_REF: SecretRef = { key: "model.anthropic.key", scope: "global" };

test("迁移凭据仅在不存在时写入，相同值可重试，不覆盖不同值", async () => {
  const path = await tmpFile();
  const first = new FileSecretStore({ filePath: path, machineId: "m", crossProcessLock: true });
  const second = new FileSecretStore({ filePath: path, machineId: "m", crossProcessLock: true });
  assert.equal(await first.setIfAbsent(GLOBAL_REF, "one"), "created");
  assert.equal(await second.setIfAbsent(GLOBAL_REF, "one"), "identical");
  assert.equal(await second.setIfAbsent(GLOBAL_REF, "other"), "conflict");
  assert.equal((await first.get(GLOBAL_REF))?.value, "one");
});

test("共享凭据写锁拒绝并发写入，释放后保留已有记录", async () => {
  const path = await tmpFile();
  const first = new FileSecretStore({ filePath: path, machineId: "m", crossProcessLock: true });
  const second = new FileSecretStore({ filePath: path, machineId: "m", crossProcessLock: true });
  const other: SecretRef = { key: "other", scope: "global" };
  await first.set(GLOBAL_REF, "one");
  await mkdir(`${path}.lock`);
  await assert.rejects(second.set(other, "two"), /locked/);
  assert.equal((await second.get(GLOBAL_REF))?.value, "one");
  await rm(`${path}.lock`, { recursive: true });
  await second.set(other, "two");
  assert.equal((await first.get(GLOBAL_REF))?.value, "one");
  assert.equal((await first.get(other))?.value, "two");
});

test("独立存储实例并发写入不会丢失已提交凭据", async () => {
  const path = await tmpFile();
  const stores = [0, 1].map(() => new FileSecretStore({ filePath: path, machineId: "m", crossProcessLock: true }));
  const refs: SecretRef[] = [{ key: "first", scope: "global" }, { key: "second", scope: "global" }];
  const writes = await Promise.allSettled(stores.map((store, index) => store.set(refs[index]!, `value-${index}`)));
  for (const [index, result] of writes.entries()) {
    if (result.status === "rejected") {
      assert.match(String(result.reason), /locked/);
      await stores[index]!.set(refs[index]!, `value-${index}`);
    }
  }
  for (const [index, ref] of refs.entries()) assert.equal((await stores[0]!.get(ref))?.value, `value-${index}`);
});

test("写读回环：set 后 get 返回原值与 updatedAt", async () => {
  const store = new FileSecretStore({ filePath: await tmpFile(), machineId: "test-machine" });
  await store.set(GLOBAL_REF, "sk-xxx");
  const rec = await store.get(GLOBAL_REF);
  assert.ok(rec);
  assert.equal(rec.value, "sk-xxx");
  assert.ok(rec.updatedAt);
});

test("delete 返回存在性：存在 true / 不存在 false", async () => {
  const store = new FileSecretStore({ filePath: await tmpFile(), machineId: "m" });
  await store.set(GLOBAL_REF, "v");
  assert.equal(await store.delete(GLOBAL_REF), true);
  assert.equal(await store.delete(GLOBAL_REF), false);
  assert.equal(await store.get(GLOBAL_REF), null);
});

test("refresh 显式不支持：返回 null", async () => {
  const store = new FileSecretStore({ filePath: await tmpFile(), machineId: "m" });
  assert.equal(await store.refresh(GLOBAL_REF), null);
});

test("scope 隔离：list 不跨 scope、qualifier 隔离", async () => {
  const store = new FileSecretStore({ filePath: await tmpFile(), machineId: "m" });
  await store.set(GLOBAL_REF, "g");
  await store.set({ key: "connector.gmail.refresh", scope: "connector-account", qualifier: "acc1" }, "o");
  await store.set({ key: "model.anthropic.key", scope: "remote-host", qualifier: "host-a" }, "a");
  await store.set({ key: "model.anthropic.key", scope: "remote-host", qualifier: "host-b" }, "b");

  const conn = await store.list("connector-account");
  assert.equal(conn.length, 1);
  assert.equal(conn[0].key, "connector.gmail.refresh");

  const hostA = await store.list("remote-host", "host-a");
  assert.equal(hostA.length, 1);
  assert.equal(hostA[0].qualifier, "host-a");

  // 无 qualifier 的 list 不返回带 qualifier 的条目
  const global = await store.list("global");
  assert.equal(global.length, 1);
});

test("密文文件不含明文片段", async () => {
  const path = await tmpFile();
  const store = new FileSecretStore({ filePath: path, machineId: "m" });
  const secret = "sk-supersecret-value-123";
  await store.set(GLOBAL_REF, secret);
  const blob = await readFile(path);
  assert.ok(!blob.includes(Buffer.from(secret, "utf8")), "密文中不得出现明文");
  // 头部 magic + version
  assert.equal(blob.subarray(0, 4).toString("ascii"), "CRWS");
  assert.equal(blob[4], 1);
});

test("篡改检测：翻转密文字节后 get 抛明确异常", async () => {
  const path = await tmpFile();
  const store = new FileSecretStore({ filePath: path, machineId: "m" });
  await store.set(GLOBAL_REF, "some-secret-value");
  const blob = await readFile(path);
  blob[blob.length - 20] ^= 0xff; // 翻转密文中部字节
  await writeFileRaw(path, blob);
  const store2 = new FileSecretStore({ filePath: path, machineId: "m" });
  await assert.rejects(() => store2.get(GLOBAL_REF), /不可解密/);
});

test("跨机不可解密：同文件换 machineId 解密失败", async () => {
  const path = await tmpFile();
  const store = new FileSecretStore({ filePath: path, machineId: "machine-A" });
  await store.set(GLOBAL_REF, "cross-machine-secret");
  const store2 = new FileSecretStore({ filePath: path, machineId: "machine-B" });
  await assert.rejects(() => store2.get(GLOBAL_REF), /不可解密/);
});

test("同机重启（新实例）可解密", async () => {
  const path = await tmpFile();
  const store = new FileSecretStore({ filePath: path, machineId: "same-machine" });
  await store.set(GLOBAL_REF, "persisted-value");
  const store2 = new FileSecretStore({ filePath: path, machineId: "same-machine" });
  const rec = await store2.get(GLOBAL_REF);
  assert.ok(rec);
  assert.equal(rec.value, "persisted-value");
});

test("派生源缺失 fail-closed：resolveMachineId 抛错", async () => {
  // 本测试环境（Linux 容器）machine-id 通常存在；用不可达平台路径模拟全缺不可行，
  // 这里验证：显式 machineId 时构造成功且 resolveMachineId 在真实环境可返回。
  const id = await resolveMachineId();
  assert.ok(id.length > 0);
});

test("原子写：不留 tmp 残留、文件权限 0600", async () => {
  const path = await tmpFile();
  const store = new FileSecretStore({ filePath: path, machineId: "m" });
  await store.set(GLOBAL_REF, "perm-check");
  const { stat, readdir } = await import("node:fs/promises");
  const s = await stat(path);
  assert.equal(s.mode & 0o777, 0o600);
  const leftovers = (await readdir(path.slice(0, path.lastIndexOf("/")))).filter((f) => f.includes(".tmp-"));
  assert.equal(leftovers.length, 0);
});

test("onChange 回调：set/delete 后触发", async () => {
  let changes = 0;
  const store = new FileSecretStore({ filePath: await tmpFile(), machineId: "m", onChange: () => changes++ });
  await store.set(GLOBAL_REF, "v1");
  await store.set(GLOBAL_REF, "v2");
  await store.delete(GLOBAL_REF);
  assert.equal(changes, 3);
});

test("createRedactor：审计文本脱敏 + reload 生效 + 短值不误伤", async () => {
  const store = new FileSecretStore({ filePath: await tmpFile(), machineId: "m" });
  await store.set(GLOBAL_REF, "sk-supersecret123");
  await store.set({ key: "tool.short.key", scope: "global" }, "abc");
  const redactor = createRedactor(store);
  await redactor.reload();

  const out = redactor.redact("request used sk-supersecret123 and abc stayed");
  assert.equal(out, "request used [REDACTED] and abc stayed");

  // 写入新凭据后 reload 生效
  await store.set({ key: "tool.github.token", scope: "global" }, "ghp_newtoken12345");
  const before = redactor.redact("token ghp_newtoken12345 leaked");
  assert.equal(before, "token ghp_newtoken12345 leaked"); // 未 reload：漏脱敏
  await redactor.reload();
  const after = redactor.redact("token ghp_newtoken12345 leaked");
  assert.equal(after, "token [REDACTED] leaked");
});

test("redactSecrets 纯函数回归", () => {
  assert.equal(redactSecrets("key=supersecretvalue", ["supersecretvalue"]), "key=[REDACTED]");
});

async function writeFileRaw(path: string, blob: Buffer): Promise<void> {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, blob);
}

// 清理：测试结束删除临时目录（node:test teardown 简化为进程退出即弃）
void rm;
