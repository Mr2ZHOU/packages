import type { OrchestratorRole } from "./role-contract.js";
import {
  checkTokenBudget,
  ScopedTodoStore,
  SwarmLlmGate,
  SwarmBudgetLedger,
  runReadOnlySwarm,
} from "./index.js";

const role: OrchestratorRole = {
  name: "smoke", displayName: "Smoke", description: "smoke", persona: "smoke",
  tools: [], skills: [], rules: [], canDelegate: false, canBeDelegated: true,
  canHandoff: [], canAskUser: false,
};
if (role.name !== "smoke" || role.canDelegate) throw new Error("orchestrator role smoke failed");

const check = checkTokenBudget("sys", "hello", role, 10_000);
if (check.level !== "ok") throw new Error("checkTokenBudget smoke failed");

const todos = new ScopedTodoStore();
todos.set("w1", [{ id: "1", content: "step", status: "pending" }]);
if (todos.get("w2").length !== 0 || todos.get("w1").length !== 1) throw new Error("ScopedTodoStore smoke failed");

const gate = new SwarmLlmGate({ maxConcurrentLlm: 3 });
if (gate.getStats().limit !== 3) throw new Error("SwarmLlmGate smoke failed");

const ledger = new SwarmBudgetLedger({ maxTotalTokens: 1000 });
if (ledger.getTier() !== "normal" || typeof runReadOnlySwarm !== "function") {
  throw new Error("SwarmBudgetLedger / runReadOnlySwarm smoke failed");
}
