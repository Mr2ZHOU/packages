import type { Tool } from "@zero/agent-types";
import type { OrchestratorRole } from "./role-contract.js";
import type { AgentRegistry } from "./agent-registry.js";
import type { OrchestrationCtx } from "./types.js";
import { makeDelegateTool } from "./tools/delegate.js";
import { makeHandoffTool } from "./tools/handoff.js";
import { makeAskAgentTool } from "./tools/ask-agent.js";
import { makePipelineTool } from "./tools/pipeline.js";
import { makeParallelTool } from "./tools/parallel.js";
import { makeInspectAgentsTool } from "./tools/inspect-agents.js";

/**
 * Build orchestration toolset per role capability.
 *   - All roles                        => inspect_agents
 *   - canDelegate=true                 => + delegate + ask_agent + pipeline + parallel
 *   - canHandoff.length > 0            => + handoff
 */
export function buildOrchestrationTools(
  ctx: OrchestrationCtx,
  role: OrchestratorRole,
  registry: AgentRegistry,
): Tool[] {
  const tools: Tool[] = [];
  tools.push(makeInspectAgentsTool(ctx, registry));

  if (role.canDelegate) {
    tools.push(makeDelegateTool(ctx, registry));
    tools.push(makeAskAgentTool(ctx, registry));
    tools.push(makePipelineTool(ctx, registry));
    tools.push(makeParallelTool(ctx, registry));
  }

  if (role.canHandoff && role.canHandoff.length > 0) {
    tools.push(makeHandoffTool(ctx, registry, role.canHandoff));
  }

  return tools;
}