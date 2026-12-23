import { randomUUID } from "node:crypto";
import type { OrchestratorRole } from "../role-contract.js";
import type { Tool } from "@zero/agent-types";
import { LlmQuotaError } from "@zero/agent-types";
import type { OrchestrationCtx } from "../types.js";
import { checkDelegate } from "../call-chain.js";
import { fireHook } from "../hook-utils.js";

export function makeDelegateTool(ctx: OrchestrationCtx, registry: { getAgent: (n: string) => OrchestratorRole | undefined; getAllAgents: () => OrchestratorRole[] }): Tool {
  return {
    definition: {
      name: "delegate",
      description:
        "把任务同步委派给某个专业角色（researcher/writer/reviewer 等）的 sub-agent。" +
        "sub-agent 在隔离上下文中独立跑完，返回摘要、产物路径与工具调用数。",
      input_schema: {
        type: "object",
        properties: {
          role: { type: "string", description: "目标角色 name（如 researcher / writer / reviewer）" },
          task: { type: "string", description: "要交给该角色完成的任务（一段话，明确交付物）" },
          context: { type: "string", description: "可选上下文（已有素材、约束、调用方信息等）" },
        },
        required: ["role", "task"],
      },
    },
    execute: async (params) => {
      const roleName = String(params.role || "");
      const task = String(params.task || "");
      const context = typeof params.context === "string" ? params.context : undefined;
      if (!roleName || !task) {
        return { success: false, data: null, error: "role and task are required" };
      }
      const target = registry.getAgent(roleName);
      if (!target) {
        const available = registry.getAllAgents().filter((r) => r.canBeDelegated).map((r) => r.name);
        return { success: false, data: null, error: `unknown role '${roleName}'. available: ${available.join(", ")}` };
      }
      if (!target.canBeDelegated) {
        return { success: false, data: null, error: `cannot delegate to '${roleName}': canBeDelegated=false` };
      }
      try {
        checkDelegate(ctx.parentChain, target.name, ctx.orchestrator.maxDepth);
      } catch (e) {
        return { success: false, data: null, error: e instanceof Error ? e.message : String(e) };
      }
      fireHook(ctx.bubble, "__delegateStart", target.name, task);
      ctx.emitEvent?.({ type: "delegate_start", role: target.name, task });
      try {
        const subAgentRunId = randomUUID();
        const sub = await ctx.orchestrator.runRole({
          role: target,
          prompt: task,
          context,
          callbacks: ctx.bubble,
          depth: ctx.depth + 1,
          chain: ctx.parentChain,
          kind: "delegate",
          from: ctx.parentRole.name,
          signal: ctx.signal,
          agentRunId: subAgentRunId,
          parentAgentRunId: ctx.agentRunId,
          toolBatchForAgent: ctx.toolBatchForAgent,
          askUser: ctx.askUser,
          contextControlForAgent: ctx.contextControlForAgent,
          ...(ctx.getPendingTodosForAgent ? { getPendingTodosForAgent: ctx.getPendingTodosForAgent } : {}),
          ...(ctx.workspaceScope ? { workspaceScope: ctx.workspaceScope } : {}),
          ...(ctx.resolveToolDomain ? { resolveToolDomain: ctx.resolveToolDomain } : {}),
          ...(ctx.providerCapabilities ? { providerCapabilities: ctx.providerCapabilities } : {}),
        });

        // 校验子任务 todo 是否做完：优先按 subAgentRunId 读取隔离的 todo 状态，
        // 避免并发 Worker 之间的进程级全局状态串扰；未注入隔离访问器时回退到旧单 Agent 访问器。
        let summary = sub.finalText;
        const pendingTodosAfter = ctx.getPendingTodosForAgent
          ? ctx.getPendingTodosForAgent(subAgentRunId)
          : (ctx.getPendingTodos?.() ?? []);
        const pendingCount = pendingTodosAfter.filter(
          (t) => t.status === "pending" || t.status === "in_progress",
        ).length;
        const completedCount = pendingTodosAfter.filter((t) => t.status === "completed").length;
        if (pendingCount > 0) {
          const pendingList = pendingTodosAfter
            .filter((t) => t.status === "pending" || t.status === "in_progress")
            .map((t) => `  - [${t.status}] ${t.content}`)
            .join("\n");
          const warnText =
            `\n\n⚠️ [delegate todo-guard] 子任务提前结束，仍有 ${pendingCount} 项未完成` +
            `（共 ${pendingTodosAfter.length} 项，已完成 ${completedCount} 项）：\n${pendingList}\n` +
            `子任务可能未真正完成，请判断是否需要重新委派或调整任务。`;
          summary = summary + warnText;
          console.log(JSON.stringify({
            _tmo: true, phase: "delegate_todo_incomplete",
            from: ctx.parentRole.name,
            to: target.name,
            task: task.slice(0, 120),
            totalTodos: pendingTodosAfter.length,
            completedTodos: completedCount,
            pendingTodos: pendingCount,
            pendingItems: pendingTodosAfter
              .filter((t) => t.status === "pending" || t.status === "in_progress")
              .map((t) => ({ id: t.id, content: t.content.slice(0, 80), status: t.status })),
            subToolCalls: sub.toolCalls.length,
            subDurationMs: sub.durationMs,
            ts: new Date().toISOString(),
          }));
        }

        fireHook(ctx.bubble, "__delegateEnd", target.name, summary, sub.artifacts);
        ctx.emitEvent?.({ type: "delegate_end", role: target.name, summary, artifacts: sub.artifacts });
        return {
          success: true,
          data: {
            role: target.name,
            summary,
            artifacts: sub.artifacts,
            toolCalls: sub.toolCalls.length,
            durationMs: sub.durationMs,
          },
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        fireHook(ctx.bubble, "__delegateEnd", target.name, `[delegate failed] ${msg}`, []);
        ctx.emitEvent?.({ type: "delegate_end", role: target.name, summary: `[delegate failed] ${msg}`, artifacts: [] });
        // LLM 配额耗尽必须直接冒泡到顶层，让 chat 路由发 `llm_quota_exhausted`
        // SSE 事件；否则当前 agent 会把它当成普通工具失败继续重试，吃光剩余预算。
        if (e instanceof LlmQuotaError) throw e;
        return { success: false, data: null, error: msg };
      }
    },
  };
}
