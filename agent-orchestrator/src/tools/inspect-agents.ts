import type { Tool } from "@zero/agent-types";
import type { AgentRegistry } from "../agent-registry.js";
import type { OrchestrationCtx } from "../types.js";

export function makeInspectAgentsTool(ctx: OrchestrationCtx, registry: AgentRegistry): Tool {
  return {
    definition: {
      name: "inspect_agents",
      description:
        "查询当前团队所有角色的元信息（工具集、skills、协作能力）+ 最近 N 条委派/交接/咨询记录。" +
        "用于在 delegate / handoff 之前主动了解可选项。",
      input_schema: {
        type: "object",
        properties: {
          recent: { type: "integer", description: "返回最近 N 条 team-log；默认 10" },
        },
        required: [],
      },
    },
    execute: async (params) => {
      const recentN = typeof params.recent === "number" ? (params.recent as number) : 10;
      const agents = registry.getAllAgents().map((r) => ({
        name: r.name,
        displayName: r.displayName,
        description: r.description,
        tools: r.tools,
        skills: r.skills,
        canDelegate: r.canDelegate,
        canBeDelegated: r.canBeDelegated,
        canHandoff: r.canHandoff,
        canAskUser: r.canAskUser,
      }));
      const recent = ctx.orchestrator.teamLog.recent(recentN);
      return { success: true, data: { agents, recent } };
    },
  };
}
