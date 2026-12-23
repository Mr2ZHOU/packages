import type {
  AskUserBridge,
  RunnerMessage,
  RunnerProviderCapabilities,
  RunnerRoundEndInfo,
  RunnerUsage,
} from "./index.js";

const message: RunnerMessage = { role: "user", content: "types smoke" };
const bridge: AskUserBridge = { ask: async () => ({ status: "cancelled", reason: "smoke" }) };
const usage: RunnerUsage = { promptTokens: 10, completionTokens: 5, cachedTokens: 2, usageSource: "provider" };
const caps: RunnerProviderCapabilities = { supportsStreamIncludeUsage: true };
const roundEnd: RunnerRoundEndInfo = { round: 0, messages: [message], usage };
if (message.role !== "user" || typeof bridge.ask !== "function" || !caps.supportsStreamIncludeUsage || roundEnd.usage?.usageSource !== "provider") {
  throw new Error("agent-types contract smoke failed");
}
