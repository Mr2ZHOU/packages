import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProductModelSelectionStore, resolveProductModelSelection, saveProductModelSelection, snapshotProductModelForTask } from "./shared-model-selection.js";
import { SharedModelsConfigStore } from "./shared-model-config.js";

test("product selections remain independent and reject stale or missing models", async () => {
  const dir = await mkdtemp(join(tmpdir(), "model-selection-"));
  try {
    const zero = new ProductModelSelectionStore(join(dir, "zero.json"));
    const studio = new ProductModelSelectionStore(join(dir, "studio.json"));
    const catalog = { providers: [{ providerId: "p", kind: "openai" as const, models: [{ modelId: "a", contextWindowTokens: 8192 }, { modelId: "b", contextWindowTokens: 8192 }] }] };
    const z = await zero.snapshot(), s = await studio.snapshot();
    await zero.save({ providerId: "p", modelId: "a" }, catalog, z.revision);
    await studio.save({ providerId: "p", modelId: "b" }, catalog, s.revision);
    assert.equal((await zero.snapshot()).selection?.modelId, "a");
    assert.equal((await studio.snapshot()).selection?.modelId, "b");
    await assert.rejects(zero.save(null, catalog, z.revision), /changed/);
    await assert.rejects(studio.save({ providerId: "p", modelId: "missing" }, catalog, (await studio.snapshot()).revision), /unavailable/);
    assert.equal((await studio.snapshot()).selection?.modelId, "b");
    await writeFile(join(dir, "zero.json"), "invalid");
    await assert.rejects(zero.snapshot());
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("resolution preserves a task snapshot and refuses deleted selections", async () => {
  const dir = await mkdtemp(join(tmpdir(), "model-resolution-"));
  try {
    const catalog = new SharedModelsConfigStore(join(dir, "catalog.yaml"));
    const selection = new ProductModelSelectionStore(join(dir, "studio.json"));
    const config = { providers: [{ providerId: "p", kind: "openai" as const, models: [{ modelId: "a", contextWindowTokens: 8192 }, { modelId: "b", contextWindowTokens: 8192 }] }] };
    const initial = await catalog.save(config, (await catalog.snapshot()).revision);
    await selection.save({ providerId: "p", modelId: "a" }, config, (await selection.snapshot()).revision);
    const running = await resolveProductModelSelection(catalog, selection);
    await catalog.save({ providers: [{ ...config.providers[0]!, models: [config.providers[0]!.models[1]!] }] }, initial.revision);
    await assert.rejects(resolveProductModelSelection(catalog, selection), /Selected model is unavailable/);
    assert.equal(running.model.model.modelId, "a");
    assert.equal((await selection.snapshot()).selection?.modelId, "a");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("selection save excludes concurrent catalog changes until selection is committed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "model-selection-race-"));
  try {
    const catalog = new SharedModelsConfigStore(join(dir, "catalog.yaml"));
    const selection = new ProductModelSelectionStore(join(dir, "studio.json"));
    const config = { providers: [{ providerId: "p", kind: "openai" as const, models: [{ modelId: "a", contextWindowTokens: 8192 }] }] };
    const initial = await catalog.save(config, (await catalog.snapshot()).revision);
    const selected = await selection.snapshot();
    let ready!: () => void, release!: () => void;
    const reached = new Promise<void>(resolve => { ready = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = selection.save.bind(selection);
    selection.save = async (...args) => { ready(); await gate; return original(...args); };
    const saving = saveProductModelSelection(catalog, selection, { providerId: "p", modelId: "a" }, initial.revision, selected.revision);
    await reached;
    let changed = false;
    const deleting = catalog.save({ providers: [] }, initial.revision).then(() => { changed = true; });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(changed, false);
    release(); await saving; await deleting;
    await assert.rejects(resolveProductModelSelection(catalog, selection), /unavailable/);
    await assert.rejects(saveProductModelSelection(catalog, selection, { providerId: "p", modelId: "a" }, initial.revision, (await selection.snapshot()).revision), { name: "SharedModelsConflictError" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("task snapshot requires credentials and rejects configuration changes during credential lookup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "model-task-snapshot-"));
  try {
    const catalog = new SharedModelsConfigStore(join(dir, "catalog.yaml"));
    const product = new ProductModelSelectionStore(join(dir, "studio.json"));
    const config = { providers: [{ providerId: "p", kind: "openai" as const, keyRef: "provider-key", models: [{ modelId: "a", keyRef: "model-key", contextWindowTokens: 8192 }] }] };
    const initial = await catalog.save(config, (await catalog.snapshot()).revision);
    await saveProductModelSelection(catalog, product, { providerId: "p", modelId: "a" }, initial.revision, (await product.snapshot()).revision);
    await assert.rejects(snapshotProductModelForTask(catalog, product, async () => null), /credential is unavailable/);
    const captured = await snapshotProductModelForTask(catalog, product, async ref => ref === "model-key" ? "secret" : null);
    let ready!: () => void, release!: () => void;
    const reached = new Promise<void>(resolve => { ready = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const pending = snapshotProductModelForTask(catalog, product, async () => { ready(); await gate; return "secret"; });
    await reached;
    await catalog.save({ providers: [] }, initial.revision);
    release();
    await assert.rejects(pending, /configuration changed/);
    assert.equal(captured.selection.model.modelId, "a");
    assert.equal(captured.authToken, "secret");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
