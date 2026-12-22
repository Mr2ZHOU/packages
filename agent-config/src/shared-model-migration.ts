import { isDeepStrictEqual } from "node:util";
import { stringify } from "yaml";
import { parseModelsConfig, validateUniqueModelIds, type ModelsConfig, type ProviderConfigEntry } from "./models-config.js";
import { SharedModelsConfigStore, type SharedModelsConfig, type SharedModelsSnapshot } from "./shared-model-config.js";

export interface ModelMigrationConflict {
  readonly kind: "provider" | "model" | "credential" | "selection";
  readonly providerId?: string;
  readonly modelId?: string;
  readonly keyRef?: string;
  readonly product?: "zero" | "studio";
}
export interface ModelMigrationPreview {
  /** No catalog is offered while any conflict remains unresolved. */
  readonly catalog: SharedModelsConfig | null;
  readonly selections: { readonly zero: string | null; readonly studio: string | null };
  readonly conflicts: readonly ModelMigrationConflict[];
}
/**
 * Compares credential references without returning secrets. An absent result is
 * deliberately treated as unknown, never as proof that credentials match.
 */
export type CredentialComparison = (keyRef: string) => Promise<"equal" | "different" | "unknown">;
/** Check a referenced credential without revealing its value. */
export type CredentialAvailability = (product: "zero" | "studio", keyRef: string) => Promise<boolean>;

function checkConfig(config: ModelsConfig): void {
  parseModelsConfig(stringify(config));
  validateUniqueModelIds(config);
}
function references(config: ModelsConfig): Set<string> {
  const refs = new Set<string>();
  for (const p of config.providers) {
    if (p.keyRef) refs.add(p.keyRef);
    for (const m of p.models ?? []) if (m.keyRef) refs.add(m.keyRef);
  }
  return refs;
}
function validSelection(config: ModelsConfig): boolean {
  if (config.defaultModel === undefined) return true;
  return config.providers.some(p => (p.models ?? []).some(m => `${p.providerId}/${m.modelId}` === config.defaultModel));
}

/** Read-only preview: callers must resolve all conflicts before any migration. */
export async function previewSharedModelMigration(
  zero: ModelsConfig,
  studio: ModelsConfig,
  compareCredentials?: CredentialComparison,
  credentialAvailable?: CredentialAvailability,
): Promise<ModelMigrationPreview> {
  checkConfig(zero); checkConfig(studio);
  const conflicts: ModelMigrationConflict[] = [];
  const selections = { zero: zero.defaultModel ?? null, studio: studio.defaultModel ?? null };
  if (!validSelection(zero)) conflicts.push({ kind: "selection", product: "zero" });
  if (!validSelection(studio)) conflicts.push({ kind: "selection", product: "studio" });
  const providers = new Map<string, ProviderConfigEntry>();
  for (const provider of zero.providers) providers.set(provider.providerId, structuredClone(provider));
  for (const provider of studio.providers) {
    const existing = providers.get(provider.providerId);
    if (!existing) { providers.set(provider.providerId, structuredClone(provider)); continue; }
    const { models: leftModels = [], ...left } = existing;
    const { models: rightModels = [], ...right } = provider;
    if (!isDeepStrictEqual(left, right)) {
      conflicts.push({ kind: "provider", providerId: provider.providerId });
      continue;
    }
    const merged = new Map(leftModels.map(model => [model.modelId, model]));
    for (const model of rightModels) {
      const previous = merged.get(model.modelId);
      if (previous && !isDeepStrictEqual(previous, model)) conflicts.push({ kind: "model", providerId: provider.providerId, modelId: model.modelId });
      else if (!previous) merged.set(model.modelId, structuredClone(model));
    }
    providers.set(provider.providerId, { ...left, models: [...merged.values()] });
  }
  const studioRefs = references(studio);
  const zeroRefs = references(zero);
  const missing = new Set<string>();
  if (credentialAvailable) {
    for (const [product, refs] of [["zero", zeroRefs], ["studio", studioRefs]] as const) {
      for (const keyRef of refs) if (!await credentialAvailable(product, keyRef)) { missing.add(keyRef); conflicts.push({ kind: "credential", keyRef, product }); }
    }
  }
  for (const ref of zeroRefs) {
    if (studioRefs.has(ref) && !missing.has(ref) && (await compareCredentials?.(ref)) !== "equal") conflicts.push({ kind: "credential", keyRef: ref });
  }
  return { catalog: conflicts.length ? null : { providers: [...providers.values()] }, selections, conflicts };
}

/** Apply only to an empty shared catalog after all referenced credentials are verified accessible. */
export async function applyInitialSharedModelMigration(
  store: SharedModelsConfigStore,
  expectedRevision: string,
  preview: ModelMigrationPreview,
  credentialAvailable: (keyRef: string) => Promise<boolean>,
): Promise<SharedModelsSnapshot> {
  if (!preview.catalog || preview.conflicts.length) throw new Error("Model migration has unresolved conflicts");
  const catalog = structuredClone(preview.catalog);
  const snapshot = await store.snapshot();
  if (snapshot.revision !== expectedRevision || snapshot.config.providers.length) throw new Error("Shared model catalog changed or is not empty");
  for (const ref of references({ providers: catalog.providers })) {
    if (!await credentialAvailable(ref)) throw new Error(`Shared credential is unavailable: ${ref}`);
  }
  return store.save(catalog, expectedRevision);
}
