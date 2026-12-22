import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SharedModelsConfigStore } from "./shared-model-config.js";
import { ProductModelSelectionStore, saveProductModelSelection } from "./shared-model-selection.js";
import { ProductModelModeStore, activateSharedModelMode, rollbackSharedModelMode } from "./shared-model-mode.js";

test("activation requires a valid selection and credential; rollback leaves catalog intact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shared-mode-"));
  try {
    const catalog = new SharedModelsConfigStore(join(dir, "catalog.yaml")), selection = new ProductModelSelectionStore(join(dir, "selected.json")), mode = new ProductModelModeStore(join(dir, "mode.json"));
    const config = { providers: [{ providerId: "p", kind: "openai" as const, keyRef: "key", models: [{ modelId: "m", contextWindowTokens: 8192 }] }] };
    const saved = await catalog.save(config, (await catalog.snapshot()).revision);
    const selected = await saveProductModelSelection(catalog, selection, { providerId: "p", modelId: "m" }, saved.revision, (await selection.snapshot()).revision);
    const legacy = await mode.snapshot(), expected = { catalogRevision: saved.revision, selectionRevision: selected.revision, modeRevision: legacy.revision };
    await assert.rejects(activateSharedModelMode(catalog, selection, mode, expected, async () => false), /credential/);
    assert.equal((await mode.snapshot()).mode, "legacy");
    const shared = await activateSharedModelMode(catalog, selection, mode, expected, async key => key === "key");
    assert.equal(shared.mode, "shared");
    await assert.rejects(rollbackSharedModelMode(mode, legacy.revision), /changed/);
    const restored = await rollbackSharedModelMode(mode, shared.revision);
    assert.equal(restored.mode, "legacy");
    assert.notEqual(restored.revision, legacy.revision);
    await assert.rejects(mode.save("shared", legacy.revision), /changed/);
    assert.deepEqual((await catalog.snapshot()).config, config); assert.equal((await selection.snapshot()).selection?.modelId, "m");
    assert.doesNotMatch(await readFile(join(dir, "mode.json"), "utf8"), /key/);
    await writeFile(join(dir, "mode.json"), '{"mode":["shared"]}');
    await assert.rejects(mode.snapshot(), /Invalid/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("concurrent mode writes cannot silently overwrite each other", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shared-mode-concurrent-"));
  try {
    const first = new ProductModelModeStore(join(dir, "mode.json")), second = new ProductModelModeStore(join(dir, "mode.json"));
    const initial = await first.snapshot();
    const results = await Promise.allSettled([first.save("shared", initial.revision), second.save("legacy", initial.revision)]);
    assert.equal(results.filter(item => item.status === "fulfilled").length, 1);
    assert.equal(results.filter(item => item.status === "rejected").length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("activation locks the catalog and rejects a changed selection during credential check", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shared-mode-race-"));
  try {
    const catalog = new SharedModelsConfigStore(join(dir, "catalog.yaml")), selection = new ProductModelSelectionStore(join(dir, "selected.json")), mode = new ProductModelModeStore(join(dir, "mode.json"));
    const config = { providers: [{ providerId: "p", kind: "openai" as const, keyRef: "key", models: [{ modelId: "a", contextWindowTokens: 8192 }, { modelId: "b", contextWindowTokens: 8192 }] }] };
    const saved = await catalog.save(config, (await catalog.snapshot()).revision);
    const selected = await selection.save({ providerId: "p", modelId: "a" }, config, (await selection.snapshot()).revision);
    let ready!: () => void, release!: () => void;
    const reached = new Promise<void>(resolve => { ready = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    const pending = activateSharedModelMode(catalog, selection, mode, { catalogRevision: saved.revision, selectionRevision: selected.revision, modeRevision: (await mode.snapshot()).revision }, async () => { ready(); await gate; return true; });
    await reached;
    await selection.save({ providerId: "p", modelId: "b" }, config, selected.revision);
    release(); await assert.rejects(pending, /selection changed/);
    assert.equal((await mode.snapshot()).mode, "legacy");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
