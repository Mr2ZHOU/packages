import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseModelsConfig } from "./models-config.js";
import { stringify } from "yaml";
import type { ModelSelection } from "@zero/agent-models";
import type { SharedModelsConfig, SharedModelsConfigStore } from "./shared-model-config.js";

export type ProductModelSelection = { providerId: string; modelId: string } | null;
export type ProductModelSelectionSnapshot = { selection: ProductModelSelection; revision: string };
const revision = (raw: string) => createHash("sha256").update(raw).digest("hex");

/** Each product uses its own path; selections never enter the shared catalog. */
export class ProductModelSelectionStore {
  constructor(private readonly path: string) {}

  async snapshot(): Promise<ProductModelSelectionSnapshot> {
    let raw: string;
    try { raw = await readFile(this.path, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; raw = "null"; }
    const selection: unknown = JSON.parse(raw);
    if (selection !== null && (!selection || typeof selection !== "object" || Array.isArray(selection) || Object.keys(selection).sort().join(",") !== "modelId,providerId" || typeof (selection as ProductModelSelection & {}).providerId !== "string" || !(selection as ProductModelSelection & {}).providerId || typeof (selection as ProductModelSelection & {}).modelId !== "string" || !(selection as ProductModelSelection & {}).modelId)) throw new Error("Invalid product model selection");
    return { selection: selection as ProductModelSelection, revision: revision(raw) };
  }

  async save(selection: ProductModelSelection, catalog: SharedModelsConfig, expectedRevision: string): Promise<ProductModelSelectionSnapshot> {
    if (selection && !catalog.providers.some(provider => provider.providerId === selection.providerId && provider.models?.some(model => model.modelId === selection.modelId))) throw new Error("Selected model is unavailable");
    const raw = JSON.stringify(selection);
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const lock = `${this.path}.lock`;
    try { await mkdir(lock, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Product model selection is locked"); throw error; }
    const temp = `${this.path}.${randomUUID()}.tmp`;
    try {
      if ((await this.snapshot()).revision !== expectedRevision) throw new Error("Product model selection changed; reload before saving");
      await writeFile(temp, raw, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await rename(temp, this.path);
      return { selection: structuredClone(selection), revision: revision(raw) };
    } finally { try { await rm(temp, { force: true }); } finally { await rm(lock, { recursive: true, force: true }); } }
  }
}

/** Serialize a selection change with catalog writes by taking catalog then product lock. */
export async function saveProductModelSelection(catalog: SharedModelsConfigStore, product: ProductModelSelectionStore, selection: ProductModelSelection, expectedCatalogRevision: string, expectedSelectionRevision: string): Promise<ProductModelSelectionSnapshot> {
  return catalog.withLockedSnapshot(expectedCatalogRevision, snapshot => product.save(selection, snapshot.config, expectedSelectionRevision));
}

/** Resolve only the explicitly selected model, returning detached task data and observed revisions. */
export async function resolveProductModelSelection(catalog: SharedModelsConfigStore, product: ProductModelSelectionStore): Promise<{ model: ModelSelection; catalogRevision: string; selectionRevision: string }> {
  const chosen = await product.snapshot();
  if (!chosen.selection) throw new Error("No model selected");
  const snapshot = await catalog.snapshot();
  const confirmed = await product.snapshot();
  if (chosen.revision !== confirmed.revision) throw new Error("Product model selection changed; retry");
  const parsed = parseModelsConfig(stringify(snapshot.config));
  const provider = parsed.providers.find(item => item.providerId === chosen.selection!.providerId);
  const model = parsed.models.find(item => item.providerId === chosen.selection!.providerId && item.modelId === chosen.selection!.modelId);
  if (!provider || !model) throw new Error("Selected model is unavailable");
  return { model: structuredClone({ provider, model }), catalogRevision: snapshot.revision, selectionRevision: chosen.revision };
}

/** Capture credentials for one task; never serialize this result into configuration or logs. */
export async function snapshotProductModelForTask(
  catalog: SharedModelsConfigStore,
  product: ProductModelSelectionStore,
  getCredential: (keyRef: string) => Promise<string | null | undefined>,
): Promise<{ selection: ModelSelection; authToken: string }> {
  const resolved = await resolveProductModelSelection(catalog, product);
  const keyRef = resolved.model.model.keyRef ?? resolved.model.provider.keyRef;
  if (!keyRef) throw new Error("Selected model has no credential reference");
  const authToken = await getCredential(keyRef);
  if (!authToken) throw new Error("Selected model credential is unavailable");
  const [currentCatalog, currentSelection] = await Promise.all([catalog.snapshot(), product.snapshot()]);
  if (currentCatalog.revision !== resolved.catalogRevision || currentSelection.revision !== resolved.selectionRevision) throw new Error("Model configuration changed while resolving credentials; retry");
  return { selection: resolved.model, authToken };
}
