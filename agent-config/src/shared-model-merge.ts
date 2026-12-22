import { isDeepStrictEqual } from "node:util";
import { stringify } from "yaml";
import { parseModelsConfig, validateUniqueModelIds, type ModelConfigEntry, type ModelsConfig, type ProviderConfigEntry } from "./models-config.js";
import type { SharedModelsConfig } from "./shared-model-config.js";

export type MergeSource = "shared" | "zero" | "studio";
export type MergeConflict = { id: string; kind: "provider" | "model" | "credential" | "selection"; providerId?: string; modelId?: string; product?: "zero" | "studio"; sources: MergeSource[] };
export type MergeDecisions = Record<string, MergeSource>;

/** Comparison only; the caller must still validate revisions and credential writes before saving. */
export async function previewSharedCatalogMerge(
  shared: SharedModelsConfig,
  zero: ModelsConfig,
  studio: ModelsConfig,
  decisions: MergeDecisions = {},
  compareCredential?: (left: MergeSource, right: MergeSource, ref: string) => Promise<"equal" | "different" | "unknown">,
): Promise<{ catalog: SharedModelsConfig | null; conflicts: MergeConflict[]; selections: { zero: string | null; studio: string | null } }> {
  const configs: Record<MergeSource, ModelsConfig> = { shared, zero, studio };
  const sources: MergeSource[] = ["shared", "zero", "studio"];
  for (const config of Object.values(configs)) { parseModelsConfig(stringify(config)); validateUniqueModelIds(config); }
  const conflicts: MergeConflict[] = [], used = new Set<string>();
  const pick = <T,>(kind: "provider" | "model", identity: string[], entries: Array<{ source: MergeSource; value: T }>): T | undefined => {
    const id = JSON.stringify([kind, ...identity]);
    if (entries.every(entry => isDeepStrictEqual(entry.value, entries[0]!.value))) return structuredClone(entries[0]!.value);
    const choice = decisions[id];
    if (choice !== undefined) {
      const selected = entries.find(entry => entry.source === choice);
      if (!selected) throw new Error("Invalid model merge resolution");
      used.add(id); return structuredClone(selected.value);
    }
    conflicts.push({ id, kind, providerId: identity[0], ...(identity[1] !== undefined ? { modelId: identity[1] } : {}), sources: entries.map(entry => entry.source) });
    return undefined;
  };
  const ids = new Set(sources.flatMap(source => configs[source].providers.map(provider => provider.providerId)));
  const providers: ProviderConfigEntry[] = [];
  for (const providerId of ids) {
    const entries = sources.flatMap(source => { const provider = configs[source].providers.find(p => p.providerId === providerId); return provider ? [{ source, provider }] : []; });
    const metadata = pick("provider", [providerId], entries.map(({ source, provider }) => { const { models: _models, ...value } = provider; return { source, value }; }));
    const modelIds = new Set(entries.flatMap(({ provider }) => (provider.models ?? []).map(model => model.modelId)));
    const models: ModelConfigEntry[] = [];
    for (const modelId of modelIds) {
      const values = entries.flatMap(({ source, provider }) => { const model = provider.models?.find(item => item.modelId === modelId); return model ? [{ source, value: model }] : []; });
      const model = pick("model", [providerId, modelId], values);
      if (model) models.push(model);
    }
    if (metadata) providers.push({ ...metadata, models });
  }
  for (const id of Object.keys(decisions)) if (!used.has(id)) throw new Error("Unknown or unnecessary model merge resolution");
  const refs = new Map<string, Set<MergeSource>>();
  for (const source of sources) for (const provider of configs[source].providers) for (const ref of [provider.keyRef, ...(provider.models ?? []).map(model => model.keyRef)]) {
    if (ref) { const owners = refs.get(ref) ?? new Set<MergeSource>(); owners.add(source); refs.set(ref, owners); }
  }
  for (const [ref, owners] of refs) {
    const values = [...owners];
    for (let i = 0; i < values.length; i++) for (let j = i + 1; j < values.length; j++) {
      const left = values[i]!, right = values[j]!;
      if (await compareCredential?.(left, right, ref) !== "equal") conflicts.push({ id: JSON.stringify(["credential", ref, left, right]), kind: "credential", sources: [left, right] });
    }
  }
  const selections = { zero: zero.defaultModel ?? null, studio: studio.defaultModel ?? null };
  for (const product of ["zero", "studio"] as const) {
    const selection = selections[product];
    if (selection && !providers.some(provider => provider.models?.some(model => `${provider.providerId}/${model.modelId}` === selection))) conflicts.push({ id: JSON.stringify(["selection", product]), kind: "selection", product, sources: [product] });
  }
  return { catalog: conflicts.length ? null : { providers }, conflicts, selections };
}
