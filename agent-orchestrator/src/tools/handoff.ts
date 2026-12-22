import type { Tool } from "@zero/agent-types";
import { LlmQuotaError } from "@zero/agent-types";
import type { AgentRegistry } from "../agent-registry.js";
import type { OrchestrationCtx } from "../types.js";
import { checkHandoff } from "../call-chain.js";
import { fireHook } from "../hook-utils.js";

export function makeHandoffTool(ctx: OrchestrationCtx, registry: AgentRegistry, allowed: string[]): Tool {
  const allowedSet = new Set(allowed);
  return {
    definition: {
      name: "handoff",
      description:
        "把当前任务交接给另一个角色继续。仅在你的 canHandoff 名单内可用：" +
        `${allowed.join(", ") || "（暂无）"}。` +
        "sub-agent 在隔离上下文跑完，返回摘要、产物路径，作为你这一轮的产出。",
      input_schema: {
        type: "object",
        properties: {
          toRole: { type: "string", description: "目标角色 name（必须在 canHandoff 列表中）" },
          task: { type: "string", description: "交接给对方要完成的任务" },
          context: { type: "string", description: "上下文（你已经完成的部分、原始素材等）" },
          fromArtifacts: { type: "array", description: "你本轮产生的 vault 产物路径，作为对方的输入" },
        },
        required: ["toRole", "task"],
      },
    },
    execute: async (params) => {
      const toRole = String(params.toRole || "");
      const task = String(params.task || "");
      const context = typeof params.context === "string" ? params.context : undefined;
      const fromArtifacts = Array.isArray(params.fromArtifacts)
        ? (params.fromArtifacts as unknown[]).filter((x): x is string => typeof x === "string")
        : [];

      if (!toRole || !task) return { success: false, data: null, error: "toRole and task are required" };
      if (!allowedSet.has(toRole)) {
        return {
          success: false,
          data: null,
          error: `'${ctx.parentRole.name}' is not allowed to handoff to '${toRole}'. canHandoff: ${[...allowedSet].join(", ")}`,
        };
      }
      const target = registry.getAgent(toRole);
      if (!target) return { success: false, data: null, error: `unknown role '${toRole}'` };
      if (!target.canBeDelegated) {
        return { success: false, data: null, error: `cannot handoff to '${toRole}': canBeDelegated=false` };
      }
      try {
        checkHandoff(ctx.parentChain, target.name, ctx.orchestrator.maxDepth);
      } catch (e) {
        return { success: false, data: null, error: e instanceof Error ? e.message : String(e) };
      }

      fireHook(ctx.bubble, "__handoffStart", ctx.parentRole.name, target.name, task);
      ctx.emitEvent?.({ type: "handoff_start", from: ctx.parentRole.name, to: target.name, task });

      const mergedContext =
        fromArtifacts.length > 0
          ? `${context ? context + "\n\n" : ""}## 上一步产物\n${fromArtifacts.map((p) => `- ${p}`).join("\n")}`
          : context;

      try {
        const sub = await ctx.orchestrator.runRole({
          role: target,
          prompt: task,
          context: mergedContext,
          callbacks: ctx.bubble,
          depth: ctx.depth + 1,
          chain: ctx.parentChain,
          kind: "handoff",
          from: ctx.parentRole.name,
          signal: ctx.signal,
          parentAgentRunId: ctx.agentRunId,
          toolBatchForAgent: ctx.toolBatchForAgent,
          askUser: ctx.askUser, contextControlForAgent:ctx.contextControlForAgent,
        });
        fireHook(
          ctx.bubble,
          "__handoffEnd",
          ctx.parentRole.name,
          target.name,
          sub.finalText,
          sub.artifacts,
        );
        ctx.emitEvent?.({
          type: "handoff_end",
          from: ctx.parentRole.name,
          to: target.name,
          summary: sub.finalText,
          artifacts: sub.artifacts,
        });
        return {
          success: true,
          data: {
            from: ctx.parentRole.name,
            to: target.name,
            summary: sub.finalText,
            artifacts: sub.artifacts,
            toolCalls: sub.toolCalls.length,
            durationMs: sub.durationMs,
          },
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        fireHook(
          ctx.bubble,
          "__handoffEnd",
          ctx.parentRole.name,
          target.name,
          `[handoff failed] ${msg}`,
          [],
        );
        ctx.emitEvent?.({
          type: "handoff_end",
          from: ctx.parentRole.name,
          to: target.name,
          summary: `[handoff failed] ${msg}`,
          artifacts: [],
        });
        // 配额耗尽直接抛上去（同 delegate.ts 的注释）。
        if (e instanceof LlmQuotaError) throw e;
        return { success: false, data: null, error: msg };
      }
    },
  };
}
