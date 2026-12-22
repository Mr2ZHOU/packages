import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SharedModelsConfigStore, SharedModelsConflictError } from "./shared-model-config.js";

test("shared model writes detect competing revisions and survive reopening", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shared-models-"));
  try {
    const path = join(dir, "models.yaml");
    const a = new SharedModelsConfigStore(path), b = new SharedModelsConfigStore(path);
    const initial = await a.snapshot();
    const config = { providers: [{ providerId: "p", kind: "openai" as const, models: [{ modelId: "m", contextWindowTokens: 128000 }] }] };
    const outcomes = await Promise.allSettled([a.save(config, initial.revision), b.save({ providers: [] }, initial.revision)]);
    assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
    const rejected = outcomes.find(result => result.status === "rejected");
    assert.ok(rejected && rejected.status === "rejected" && rejected.reason instanceof SharedModelsConflictError);
    const reopened = await new SharedModelsConfigStore(path).snapshot();
    assert.equal(reopened.revision, (await a.snapshot()).revision);
    assert.doesNotMatch(await readFile(path, "utf8"), /defaultModel/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("shared model catalog rejects product selections and plaintext API keys", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shared-models-"));
  try {
    const store = new SharedModelsConfigStore(join(dir, "models.yaml"));
    const { revision } = await store.snapshot();
    await assert.rejects(store.save({ providers: [], defaultModel: "p/m" } as never, revision), /product selection/);
    await assert.rejects(store.save({ providers: [{ providerId: "p", kind: "openai", apiKey: "secret" }] } as never, revision), /apiKey/);
    assert.equal((await store.snapshot()).revision, revision);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("independent processes cannot both save the same revision", async () => {
  const { spawn } = await import("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "shared-models-process-"));
  try {
    const path = join(dir, "models.yaml");
    const initial = await new SharedModelsConfigStore(path).snapshot();
    const moduleUrl = new URL("./shared-model-config.js", import.meta.url).href;
    const script = `import { SharedModelsConfigStore } from ${JSON.stringify(moduleUrl)}; const store = new SharedModelsConfigStore(process.argv[1]); try { await store.save({ providers: [{ providerId: process.argv[3], kind: 'openai' }] }, process.argv[2]); process.exitCode = 0; } catch (e) { process.exitCode = e.name === 'SharedModelsConflictError' ? 3 : 4; }`;
    const run = (id: string) => new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, path, initial.revision, id], { stdio: "ignore" });
      child.on("error", reject); child.on("exit", resolve);
    });
    const results = await Promise.all([run("first"), run("second")]);
    assert.deepEqual(results.sort(), [0, 3]);
    assert.equal((await new SharedModelsConfigStore(path).snapshot()).config.providers.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});


test("invalid existing configuration is preserved on read and save", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shared-models-corrupt-"));
  try {
    const path = join(dir, "models.yaml");
    const store = new SharedModelsConfigStore(path);
    const initial = await store.snapshot();
    const broken = "providers: [\n";
    await writeFile(path, broken);
    await assert.rejects(store.snapshot());
    await assert.rejects(store.save({ providers: [] }, initial.revision));
    assert.equal(await readFile(path, "utf8"), broken);
    await writeFile(path, "providers: []\n");
    await store.save({ providers: [] }, (await store.snapshot()).revision);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("an existing lock blocks writes without removing the lock or overwriting data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shared-models-lock-"));
  try {
    const path = join(dir, "models.yaml");
    const store = new SharedModelsConfigStore(path);
    const original = await store.save({ providers: [{ providerId: "p", kind: "openai" }] }, (await store.snapshot()).revision);
    await mkdir(path + ".lock");
    await assert.rejects(store.save({ providers: [] }, original.revision), /locked/);
    assert.equal((await store.snapshot()).revision, original.revision);
    await assert.rejects(mkdir(path + ".lock"), { code: "EEXIST" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("shared catalog rejects duplicate provider and model identities", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shared-models-duplicates-"));
  try {
    const store = new SharedModelsConfigStore(join(dir, "models.yaml"));
    const { revision } = await store.snapshot();
    await assert.rejects(store.save({ providers: [{ providerId: "p", kind: "openai" }, { providerId: "p", kind: "anthropic" }] }, revision), /Duplicate provider ID/);
    await assert.rejects(store.save({ providers: [{ providerId: "p", kind: "openai", models: [{ modelId: "m", contextWindowTokens: 100 }, { modelId: "m", contextWindowTokens: 200 }] }] }, revision), /Duplicate model ID/);
    assert.equal((await store.snapshot()).revision, revision);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("unknown root fields are not silently dropped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shared-models-unknown-"));
  try {
    const path = join(dir, "models.yaml");
    const raw = "providers: []\nmetadata:\n  revision: 123\n";
    await writeFile(path, raw);
    const store = new SharedModelsConfigStore(path);
    await assert.rejects(store.snapshot(), /Unsupported shared model configuration fields/);
    assert.equal(await readFile(path, "utf8"), raw);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
