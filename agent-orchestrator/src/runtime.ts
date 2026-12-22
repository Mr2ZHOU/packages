import type { Tool } from "@zero/agent-types";
import type { OrchestratorRole } from "./role-contract.js";
import type { RunnerTool } from "@zero/agent-types";

/**
 * A role's runtime for a single request: tool instances + tool metadata for system prompt.
 *
 * Key constraints:
 * - Tools are constructed per-role; tools not in the whitelist are not instantiated.
 * - lookup only queries this runtime's toolMap; out-of-scope calls return null (rejected at execution layer).
 * - Orchestration tools (delegate / handoff / ask_agent / inspect_agents / pipeline / parallel)
 *   are appended by Orchestrator after building the runtime. The runtime itself does not hold them,
 *   ensuring the runner cannot produce recursion when used standalone.
 */
export interface AgentRuntime {
  role: OrchestratorRole;
  toolMap: Map<string, Tool>;
  /** Tool list visible to the LLM (RunnerTool shape) */
  runnerTools: RunnerTool[];
  /** Tool description list for system prompt rendering */
  toolDescriptions: Array<{ name: string; description: string }>;
}

/** Assemble an existing toolMap into AgentRuntime (for reuse by Orchestrator after appending orchestration tools) */
export function assembleRuntime(role: OrchestratorRole, toolMap: Map<string, Tool>): AgentRuntime {
  const runnerTools: RunnerTool[] = [];
  const toolDescriptions: Array<{ name: string; description: string }> = [];
  for (const t of toolMap.values()) {
    runnerTools.push({
      name: t.definition.name,
      description: t.definition.description,
      inputSchema: t.definition.input_schema,
      execute: t.execute,
    });
    toolDescriptions.push({ name: t.definition.name, description: t.definition.description });
  }
  return { role, toolMap, runnerTools, toolDescriptions };
}

/** Reserved names for orchestration tools (not constructed by runtime, appended by Orchestrator) */
export const ORCHESTRATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  "delegate",
  "handoff",
  "ask_agent",
  "inspect_agents",
  "pipeline",
  "parallel",
]);