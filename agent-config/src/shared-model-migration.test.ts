import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyInitialSharedModelMigration, previewSharedModelMigration } from "./shared-model-migration.js";
import { SharedModelsConfigStore } from "./shared-model-config.js";
import type { ModelsConfig } from "./models-config.js";

const model = (modelId: string) => ({ modelId, contextWindowTokens: 128000 });
const config = (models: string[], defaultModel?: string): ModelsConfig => ({ providers: [{ providerId: "p", kind: "openai", keyRef: "model.p.key", models: models.map(model) }], ...(defaultModel ? { defaultModel } : {}) });

test("preview merges distinct models and keeps independent product selections", async () => {
  const zero = config(["a"], "p/a"), studio = config(["b"], "p/b");
  const before = structuredClone([zero, studio]);
  const preview = await previewSharedModelMigration(zero, studio, async () => "equal");
  assert.deepEqual(preview.selections, { zero: "p/a", studio: "p/b" });
  assert.deepEqual(preview.catalog?.providers[0]?.models?.map(m => m.modelId), ["a", "b"]);
  assert.deepEqual([zero, studio], before);
  assert.equal(preview.conflicts.length, 0);
});

test("preview refuses provider, model, credential and invalid selection conflicts", async () => {
  const zero = config(["a"], "p/missing"), studio = config(["a"], "p/a");
  studio.providers[0]!.models![0]!.contextWindowTokens = 64000;
  const preview = await previewSharedModelMigration(zero, studio);
  assert.equal(preview.catalog, null);
  assert.deepEqual(preview.conflicts.map(x => x.kind).sort(), ["credential", "model", "selection"]);
  studio.providers[0]!.baseUrl = "https://example.test";
  assert.ok((await previewSharedModelMigration(zero, studio, async () => "different")).conflicts.some(x => x.kind === "provider"));
});

test("preview rejects duplicate identifiers", async () => {
  const zero = config(["a", "a"]);
  await assert.rejects(previewSharedModelMigration(zero, { providers: [] }), /Duplicate model ID/);
});

test("matching credential references must be positively verified", async () => {
  const zero = config(["a"], "p/a"), studio = config(["a"], "p/a");
  for (const compare of [undefined, async () => "unknown" as const, async () => "different" as const]) {
    const result = await previewSharedModelMigration(zero, studio, compare);
    assert.equal(result.catalog, null);
    assert.deepEqual(result.conflicts, [{ kind: "credential", keyRef: "model.p.key" }]);
  }
  assert.notEqual((await previewSharedModelMigration(zero, studio, async () => "equal")).catalog, null);
});

test("preview rejects missing product credentials even when references do not overlap", async () => {
  const zero: ModelsConfig = { providers: [{ providerId: "z", kind: "openai", keyRef: "zero-key" }] };
  const studio: ModelsConfig = { providers: [{ providerId: "s", kind: "openai", keyRef: "studio-key" }] };
  const preview = await previewSharedModelMigration(zero, studio, undefined, async product => product === "studio");
  assert.equal(preview.catalog, null);
  assert.deepEqual(preview.conflicts, [{ kind: "credential", keyRef: "zero-key", product: "zero" }]);
  assert.ok((await previewSharedModelMigration(zero, studio, undefined, async () => true)).catalog);
});

test("missing shared credentials are reported per product without redundant comparison", async () => {
  let comparisons = 0;
  const preview = await previewSharedModelMigration(config(["a"]), config(["a"]), async () => { comparisons++; return "equal"; }, async () => false);
  assert.deepEqual(preview.conflicts.map(item => item.product), ["zero", "studio"]);
  assert.equal(comparisons, 0);
});

test("preview rejects invalid config without leaking credentials in conflict output", async () => {
  const zero = config(["a"]), studio = config(["a"]);
  const preview = await previewSharedModelMigration(zero, studio, async () => "different");
  assert.doesNotMatch(JSON.stringify(preview), /secret-value/);
  const invalid = { providers: [{ providerId: "p", kind: "openai", apiKey: "secret-value" }] } as unknown as ModelsConfig;
  await assert.rejects(previewSharedModelMigration(invalid, studio), /apiKey/);
});

test("preview rejects provider IDs that make model selections ambiguous", async () => {
  const ambiguous: ModelsConfig = { providers: [{ providerId: "p/q", kind: "openai", models: [model("m")] }], defaultModel: "p/q/m" };
  await assert.rejects(previewSharedModelMigration(ambiguous, { providers: [] }), /Provider ID must not contain/);
  const slashInModel: ModelsConfig = { providers: [{ providerId: "p", kind: "openai", models: [model("q/m")] }], defaultModel: "p/q/m" };
  const result = await previewSharedModelMigration(slashInModel, { providers: [] });
  assert.equal(result.selections.zero, "p/q/m");
  assert.notEqual(result.catalog, null);
});

test("initial migration requires an empty unchanged catalog and accessible credentials", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shared-migration-"));
  try {
    const store = new SharedModelsConfigStore(join(dir, "models.yaml"));
    const initial = await store.snapshot();
    const preview = await previewSharedModelMigration(config(["a"], "p/a"), { providers: [] });
    await assert.rejects(applyInitialSharedModelMigration(store, initial.revision, preview, async () => false), /credential is unavailable/);
    assert.deepEqual((await store.snapshot()).config.providers, []);
    const saved = await applyInitialSharedModelMigration(store, initial.revision, preview, async ref => ref === "model.p.key");
    assert.equal(saved.config.providers[0]?.models?.[0]?.modelId, "a");
    await assert.rejects(applyInitialSharedModelMigration(store, initial.revision, preview, async () => true), /changed or is not empty/);
    await assert.rejects(applyInitialSharedModelMigration(store, saved.revision, preview, async () => true), /changed or is not empty/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("migration does not overwrite a catalog changed while credentials are checked", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shared-migration-race-"));
  try {
    const path = join(dir, "models.yaml");
    const migrationStore = new SharedModelsConfigStore(path), otherStore = new SharedModelsConfigStore(path);
    const initial = await migrationStore.snapshot();
    const preview = await previewSharedModelMigration(config(["a"], "p/a"), { providers: [] });
    let ready!: () => void, resume!: () => void;
    const reached = new Promise<void>(resolve => { ready = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const migration = applyInitialSharedModelMigration(migrationStore, initial.revision, preview, async () => { ready(); await gate; return true; });
    await reached;
    const other = { providers: [{ providerId: "other", kind: "openai" as const }] };
    await otherStore.save(other, initial.revision);
    resume();
    await assert.rejects(migration, { name: "SharedModelsConflictError" });
    assert.deepEqual((await migrationStore.snapshot()).config, other);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
