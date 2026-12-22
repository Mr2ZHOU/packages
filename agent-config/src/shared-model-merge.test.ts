import { test } from "node:test";
import { strict as assert } from "node:assert";
import { previewSharedCatalogMerge } from "./shared-model-merge.js";
import type { ModelsConfig } from "./models-config.js";

const config = (baseUrl: string, id: string): ModelsConfig => ({ providers: [{ providerId: "p", kind: "openai", baseUrl, models: [{ modelId: id, contextWindowTokens: 8192 }] }] });

test("three-way merge refuses conflicting metadata until a source is explicitly selected", async () => {
  const shared = config("https://old.test", "a"), zero = config("https://new.test", "b"), studio = config("https://old.test", "c");
  const initial = await previewSharedCatalogMerge(shared, zero, studio);
  assert.equal(initial.catalog, null);
  const conflict = initial.conflicts.find(item => item.kind === "provider")!;
  assert.deepEqual(conflict.sources, ["shared", "zero", "studio"]);
  const resolved = await previewSharedCatalogMerge(shared, zero, studio, { [conflict.id]: "zero" });
  assert.equal(resolved.catalog?.providers[0]?.baseUrl, "https://new.test");
  assert.deepEqual(resolved.catalog?.providers[0]?.models?.map(model => model.modelId), ["a", "b", "c"]);
  await assert.rejects(previewSharedCatalogMerge(shared, zero, studio, { unknown: "zero" }), /resolution/);
});

test("credential comparisons require proof and never include credential values", async () => {
  const zero = config("https://p.test", "m"), studio = structuredClone(zero);
  zero.providers[0]!.keyRef = "key"; studio.providers[0]!.keyRef = "key";
  const result = await previewSharedCatalogMerge({ providers: [] }, zero, studio);
  assert.equal(result.catalog, null); assert.ok(result.conflicts.some(item => item.kind === "credential"));
  const resolved = await previewSharedCatalogMerge({ providers: [] }, zero, studio, {}, async () => "equal");
  assert.ok(resolved.catalog);
});

test("independent selections stay valid and slash-containing model IDs remain unambiguous", async () => {
  const zero = config("https://p.test", "x/y"), studio = config("https://p.test", "z");
  zero.defaultModel = "p/x/y"; studio.defaultModel = "p/z";
  const result = await previewSharedCatalogMerge({ providers: [] }, zero, studio);
  assert.deepEqual(result.selections, { zero: "p/x/y", studio: "p/z" }); assert.ok(result.catalog);
  studio.defaultModel = "p/missing";
  assert.ok((await previewSharedCatalogMerge({ providers: [] }, zero, studio)).conflicts.some(item => item.kind === "selection"));
});
