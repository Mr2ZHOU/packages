/**
 * 迁移与消费方收敛测试（agent-secrets-impl 任务 5.4）。
 * 覆盖：迁移幂等、迁移后 store 条目与清单一致、消费方经 secretRef 取值路径、
 * 明文 deprecation 警告、secretRef 缺失 fail-closed。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSecretStore } from "./file-store.js";
import { importPlaintextSecrets, skillAuthRef, EMBEDDING_KEY_REF } from "./import-cli.js";
import { resolveSkillAuthValue, resolveSkillAuthValues } from "./auth-resolver.js";
import type { SkillAuthEntry } from "./auth-types.js";

async function makeTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "zero-secrets-import-"));
}

test("skillAuthRef 命名符合三族规范", () => {
  assert.equal(skillAuthRef("github", "token"), "tool.github.token");
  assert.equal(EMBEDDING_KEY_REF, "model.embedding.key");
});

test("迁移：扫描 skill auth.json → 写入 store → 清单一致", async () => {
  const dir = await makeTempDir();
  try {
    const skillDir = join(dir, "skills", "github");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "auth.json"),
      JSON.stringify([{ key: "token", value: "ghp_supersecret123", secret: true }]),
    );
    const storePath = join(dir, "secrets.enc");
    const result = await importPlaintextSecrets({ skillRoots: [join(dir, "skills")], storePath, machineId: "m1" });

    assert.equal(result.imported, 1);
    assert.equal(result.findings[0].ref, "tool.github.token");
    assert.equal(result.findings[0].imported, true);

    const store = new FileSecretStore({ filePath: storePath, machineId: "m1" });
    const rec = await store.get({ key: "tool.github.token", scope: "global" });
    assert.ok(rec);
    assert.equal(rec.value, "ghp_supersecret123");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("迁移幂等：重复执行条目数量不变", async () => {
  const dir = await makeTempDir();
  try {
    const skillDir = join(dir, "skills", "github");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "auth.json"),
      JSON.stringify([{ key: "token", value: "ghp_supersecret123", secret: true }]),
    );
    const storePath = join(dir, "secrets.enc");
    const opts = { skillRoots: [join(dir, "skills")], storePath, machineId: "m1" };
    await importPlaintextSecrets(opts);
    const second = await importPlaintextSecrets(opts);

    assert.equal(second.imported, 1); // 覆盖写，不产生重复
    const store = new FileSecretStore({ filePath: storePath, machineId: "m1" });
    const refs = await store.list("global");
    assert.equal(refs.filter((r) => r.key === "tool.github.token").length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ide-config 旧明文 embedding.apiKey 迁移", async () => {
  const dir = await makeTempDir();
  try {
    const cfg = join(dir, "ide-config.yaml");
    await writeFile(
      cfg,
      ["indexing:", "  embedding:", "    provider: openai", "    apiKey: sk-embed-9999", "    model: text-3"].join("\n"),
    );
    const storePath = join(dir, "secrets.enc");
    const result = await importPlaintextSecrets({ ideConfigPath: cfg, storePath, machineId: "m1" });

    assert.equal(result.imported, 1);
    assert.equal(result.findings[0].ref, EMBEDDING_KEY_REF);
    assert.equal(result.findings[0].line, 4);

    const store = new FileSecretStore({ filePath: storePath, machineId: "m1" });
    const rec = await store.get({ key: EMBEDDING_KEY_REF, scope: "global" });
    assert.ok(rec);
    assert.equal(rec.value, "sk-embed-9999");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("消费方：secretRef 优先经 store 取值", async () => {
  const dir = await makeTempDir();
  try {
    const storePath = join(dir, "secrets.enc");
    const store = new FileSecretStore({ filePath: storePath, machineId: "m1" });
    await store.set({ key: "tool.github.token", scope: "global" }, "ghp_from_store");

    const entry: SkillAuthEntry = { key: "token", value: "ghp_plaintext_old", secret: true, secretRef: "tool.github.token" };
    const resolved = await resolveSkillAuthValue(entry, store, () => {});
    assert.equal(resolved.source, "store");
    assert.equal(resolved.value, "ghp_from_store");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("消费方：明文 value 打 deprecation 警告", async () => {
  const warnings: string[] = [];
  const entry: SkillAuthEntry = { key: "token", value: "ghp_plaintext_old", secret: true };
  const resolved = await resolveSkillAuthValue(entry, undefined, (m) => warnings.push(m));
  assert.equal(resolved.source, "plaintext");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /deprecated/);
});

test("消费方：secretRef 在 store 中缺失时 fail-closed", async () => {
  const dir = await makeTempDir();
  try {
    const store = new FileSecretStore({ filePath: join(dir, "secrets.enc"), machineId: "m1" });
    const entry: SkillAuthEntry = { key: "token", value: "x", secret: true, secretRef: "tool.missing.ref" };
    await assert.rejects(() => resolveSkillAuthValue(entry, store, () => {}), /不存在/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("消费方：批量解析 + 非 secret 条目直通", async () => {
  const dir = await makeTempDir();
  try {
    const store = new FileSecretStore({ filePath: join(dir, "secrets.enc"), machineId: "m1" });
    await store.set({ key: "tool.a.key", scope: "global" }, "value_a_12345");
    const entries: SkillAuthEntry[] = [
      { key: "plain", value: "not-secret", secret: false },
      { key: "a", value: "", secret: true, secretRef: "tool.a.key" },
    ];
    const resolved = await resolveSkillAuthValues(entries, store, () => {});
    assert.equal(resolved[0].source, "plaintext");
    assert.equal(resolved[0].value, "not-secret");
    assert.equal(resolved[1].source, "store");
    assert.equal(resolved[1].value, "value_a_12345");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
