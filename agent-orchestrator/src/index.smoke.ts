import type { OrchestratorRole } from "./role-contract.js";

const role: OrchestratorRole = {
  name: "smoke", displayName: "Smoke", description: "smoke", persona: "smoke",
  tools: [], skills: [], rules: [], canDelegate: false, canBeDelegated: true,
  canHandoff: [], canAskUser: false,
};
if (role.name !== "smoke" || role.canDelegate) throw new Error("orchestrator role smoke failed");
