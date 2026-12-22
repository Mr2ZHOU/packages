import type { Tool } from "@zero/agent-types";
import { LlmQuotaError } from "@zero/agent-types";
import type { AgentRegistry } from "../agent-registry.js";
import type { OrchestrationCtx } from "../types.js";
import { checkDelegate } from "../call-chain.js";
import { fireHook } from "../hook-utils.js";

const ASK_SYSTEM_SUFFIX = `## 当前调度模式：ask_agent（仅回答策略）

你正在被另一个角色咨询，请在 2 轮内给出策略性回答：
- 不要写任何产物（不调用 file_write / file_write）
- 不要发起长链调研，必要时给出关键资源指引即可
- 用一段简短回复说明：1) 任务可行性 / 估算工作量；2) 关键前置素材；3) 风险或注意点`;

export function makeAskAgentTool(ctx: OrchestrationCtx, registry: AgentRegistry): Tool {
  return {
    definition: {
      name: "ask_agent",
      description:
        "向某角色发起一次轻量提问（不交付产物，仅获取该角色的视角/建议）。" +
        "比 delegate 更轻量：sub-agent 最多跑 2 轮、注入「仅回答策略」系统提示。",
      input_schema: {
        type: "object",
        properties: {
          role: { type: "string", description: "目标角色 name" },
          question: { type: "string", description: "要问的问题" },
        },
        required: ["role", "question"],
      },
    },
    execute: async (params) => {
      const roleName = String(params.role || "");
      const question = String(params.question || "");
      if (!roleName || !question) {
        return { success: false, data: null, error: "role and question are required" };
      }
      const target = registry.getAgent(roleName);
      if (!target) return { success: false, data: null, error: `unknown role '${roleName}'` };
      if (!target.canBeDelegated) {
        return { success: false, data: null, error: `cannot ask '${roleName}': canBeDelegated=false` };
      }
      try {
        checkDelegate(ctx.parentChain, target.name, ctx.orchestrator.maxDepth);
      } catch (e) {
        return { success: false, data: null, error: e instanceof Error ? e.message : String(e) };
      }
      fireHook(ctx.bubble, "__askStart", target.name, question);
      ctx.emitEvent?.({ type: "ask_agent_start", role: target.name, question });
      try {
        const sub = await ctx.orchestrator.runRole({
          role: target,
          prompt: question,
          callbacks: ctx.bubble,
          depth: ctx.depth + 1,
          chain: ctx.parentChain,
          kind: "ask",
          from: ctx.parentRole.name,
          maxRoundsOverride: 5,
          systemSuffix: ASK_SYSTEM_SUFFIX,
          signal: ctx.signal,
          parentAgentRunId: ctx.agentRunId,
          toolBatchForAgent: ctx.toolBatchForAgent,
          askUser: ctx.askUser, contextControlForAgent:ctx.contextControlForAgent,
        });
        fireHook(ctx.bubble, "__askEnd", target.name, sub.finalText);
        ctx.emitEvent?.({ type: "ask_agent_end", role: target.name, answer: sub.finalText });
        return { success: true, data: { role: target.name, answer: sub.finalText, durationMs: sub.durationMs } };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        fireHook(ctx.bubble, "__askEnd", target.name, `[ask failed] ${msg}`);
        ctx.emitEvent?.({ type: "ask_agent_end", role: target.name, answer: `[ask failed] ${msg}` });
        if (e instanceof LlmQuotaError) throw e;
        return { success: false, data: null, error: msg };
      }
    },
  };
}
