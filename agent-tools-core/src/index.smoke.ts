import { ProviderRegistry } from "./index.js";

const registry = new ProviderRegistry();
registry.register({ id: "smoke", list: () => [], build: () => null });
if (registry.listAll().length !== 0) throw new Error("empty provider list expected");
