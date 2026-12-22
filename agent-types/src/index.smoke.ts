import type { AskUserBridge, RunnerMessage } from "./index.js";

const message: RunnerMessage = { role: "user", content: "types smoke" };
const bridge: AskUserBridge = { ask: async () => ({ status: "cancelled", reason: "smoke" }) };
if (message.role !== "user" || typeof bridge.ask !== "function") throw new Error("agent-types contract smoke failed");
