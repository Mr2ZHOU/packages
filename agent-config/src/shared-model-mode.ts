import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseModelsConfig } from "./models-config.js";
import { stringify } from "yaml";
import type { SharedModelsConfigStore } from "./shared-model-config.js";
import type { ProductModelSelectionStore } from "./shared-model-selection.js";

export type ProductModelMode = "legacy" | "shared";
export type ProductModelModeSnapshot = { mode: ProductModelMode; revision: string };
const revision = (raw: string) => createHash("sha256").update(raw).digest("hex");

/** One mode file per product; a missing file means the existing legacy path. */
export class ProductModelModeStore {
  constructor(private readonly path: string) {}
  async snapshot(): Promise<ProductModelModeSnapshot> {
    let raw: string;
    try { raw = await readFile(this.path, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; raw = '{"mode":"legacy","generation":"initial"}'; }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).sort().join(",") !== "generation,mode" || ((parsed as { mode?: unknown }).mode !== "legacy" && (parsed as { mode?: unknown }).mode !== "shared") || typeof (parsed as { generation?: unknown }).generation !== "string" || !/^(initial|[a-f0-9-]{36})$/.test((parsed as { generation: string }).generation)) throw new Error("Invalid product model mode");
    return { mode: (parsed as { mode: ProductModelMode }).mode, revision: revision(raw) };
  }
  async save(mode: ProductModelMode, expectedRevision: string): Promise<ProductModelModeSnapshot> {
    if (mode !== "legacy" && mode !== "shared") throw new Error("Invalid product model mode");
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const lock = `${this.path}.lock`, temporary = `${this.path}.${randomUUID()}.tmp`;
    try { await mkdir(lock, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Product model mode is locked"); throw error; }
    try {
      if ((await this.snapshot()).revision !== expectedRevision) throw new Error("Product model mode changed; reload before saving");
      const raw = JSON.stringify({ mode, generation: randomUUID() });
      await writeFile(temporary, raw, { encoding: "utf8", flag: "wx", mode: 0o600 });
      await rename(temporary, this.path);
      return { mode, revision: revision(raw) };
    } finally { try { await rm(temporary, { force: true }); } finally { await rm(lock, { recursive: true, force: true }); } }
  }
}

/** Validate the exact catalog, independent selection and credential before switching a product. */
export async function activateSharedModelMode(
  catalog: SharedModelsConfigStore,
  selection: ProductModelSelectionStore,
  mode: ProductModelModeStore,
  expected: { catalogRevision: string; selectionRevision: string; modeRevision: string },
  credentialAvailable: (keyRef: string) => Promise<boolean>,
): Promise<ProductModelModeSnapshot> {
  return catalog.withLockedSnapshot(expected.catalogRevision, async snapshot => {
    const chosen = await selection.snapshot();
    if (chosen.revision !== expected.selectionRevision || !chosen.selection) throw new Error("Product selection changed or is unavailable");
    const parsed = parseModelsConfig(stringify(snapshot.config));
    const provider = parsed.providers.find(item => item.providerId === chosen.selection!.providerId);
    const model = parsed.models.find(item => item.providerId === chosen.selection!.providerId && item.modelId === chosen.selection!.modelId);
    if (!provider || !model || !model.capabilities.includes("text")) throw new Error("Selected model is unavailable");
    const ref = model.keyRef ?? provider.keyRef;
    if (!ref || !await credentialAvailable(ref)) throw new Error("Selected model credential is unavailable");
    if ((await selection.snapshot()).revision !== chosen.revision) throw new Error("Product selection changed during activation");
    return mode.save("shared", expected.modeRevision);
  });
}

/** Return to the retained product configuration without modifying the shared catalog. */
export async function rollbackSharedModelMode(mode: ProductModelModeStore, expectedRevision: string): Promise<ProductModelModeSnapshot> {
  const current = await mode.snapshot();
  if (current.revision !== expectedRevision || current.mode !== "shared") throw new Error("Product model mode changed or is not shared");
  return mode.save("legacy", expectedRevision);
}
