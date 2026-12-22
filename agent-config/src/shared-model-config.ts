import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parse, stringify } from "yaml";
import { parseModelsConfig, validateUniqueModelIds, type ModelsConfig } from "./models-config.js";

/** Shared catalog contains no product-specific active model. */
export type SharedModelsConfig = Pick<ModelsConfig, "providers">;
export interface SharedModelsSnapshot { config: SharedModelsConfig; revision: string }

export class SharedModelsConflictError extends Error {
  constructor() { super("Shared model configuration changed; reload before saving"); this.name = "SharedModelsConflictError"; }
}

function revision(raw: string): string { return createHash("sha256").update(raw).digest("hex"); }
function validate(raw: string): SharedModelsConfig {
  parseModelsConfig(raw);
  const config = parse(raw) as ModelsConfig;
  validateUniqueModelIds(config);
  const unknown = Object.keys(config).filter(key => key !== "providers" && key !== "defaultModel");
  if (unknown.length) throw new Error(`Unsupported shared model configuration fields: ${unknown.join(", ")}`);
  if (config.defaultModel !== undefined) throw new Error("Shared model configuration cannot contain a product selection");
  return { providers: config.providers };
}
function isMissing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === "ENOENT"; }

/**
 * A local filesystem catalog. Every writer must use this class: the lock makes
 * the revision check and replacement one transaction across cooperating processes.
 * A lock left by a crashed process is not removed automatically; recovery must
 * verify the owner before removing it, avoiding accidental concurrent writers.
 */
export class SharedModelsConfigStore {
  constructor(private readonly path: string) {}

  async snapshot(): Promise<SharedModelsSnapshot> {
    let raw: string;
    try { raw = await readFile(this.path, "utf8"); }
    catch (error) { if (!isMissing(error)) throw error; raw = "providers: []\n"; }
    return { config: validate(raw), revision: revision(raw) };
  }

  async save(config: SharedModelsConfig, expectedRevision: string): Promise<SharedModelsSnapshot> {
    const raw = stringify(config);
    validate(raw);
    return this.withLockedSnapshot(expectedRevision, async () => {
      const temporary = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, raw, { encoding: "utf8", mode: 0o600, flag: "wx" });
        await rename(temporary, this.path);
        return { config: validate(raw), revision: revision(raw) };
      } finally { await rm(temporary, { force: true }); }
    });
  }

  /** Execute while catalog writers are excluded; callbacks must not re-enter this lock. */
  async withLockedSnapshot<T>(expectedRevision: string, action: (snapshot: SharedModelsSnapshot) => Promise<T>): Promise<T> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const lock = `${this.path}.lock`;
    const deadline = Date.now() + 2000;
    while (true) {
      try { await mkdir(lock, { mode: 0o700 }); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (Date.now() >= deadline) throw new Error("Shared model configuration is locked; check for an interrupted writer");
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    try {
      const current = await this.snapshot();
      if (current.revision !== expectedRevision) throw new SharedModelsConflictError();
      return await action(current);
    } finally { await rm(lock, { recursive: true, force: true }); }
  }
}
