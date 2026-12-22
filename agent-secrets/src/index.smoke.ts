import { redactSecrets } from "./index.js";
import { FileSecretStore } from "./file-store.js";
import { createRedactor } from "./redactor.js";
import type { SecretStore } from "./index.js";

const store: SecretStore = {
  get: async () => null,
  set: async () => {},
  delete: async () => true,
  list: async () => [],
  refresh: async () => null,
};
if (redactSecrets("key=supersecretvalue", ["supersecretvalue"]) !== "key=[REDACTED]") {
  throw new Error("secrets contract smoke failed");
}

// FileSecretStore + createRedactor 冒烟：临时文件写读回环 + 脱敏
const tmp = `${process.env.TMPDIR ?? "/tmp"}/zero-secrets-smoke-${process.pid}-${Date.now()}.enc`;
const fileStore = new FileSecretStore({ filePath: tmp, machineId: "smoke-machine" });
await fileStore.set({ key: "model.anthropic.key", scope: "global" }, "sk-smoke-secret-123");
const rec = await fileStore.get({ key: "model.anthropic.key", scope: "global" });
if (!rec || rec.value !== "sk-smoke-secret-123") throw new Error("FileSecretStore roundtrip failed");

const redactor = createRedactor(fileStore);
await redactor.reload();
if (redactor.redact("used sk-smoke-secret-123 here") !== "used [REDACTED] here") {
  throw new Error("createRedactor smoke failed");
}
console.log("secrets smoke ok");
void store;
