import { randomUUID } from "node:crypto";
import type { Tool } from "@zero/agent-types";
import { LlmQuotaError } from "@zero/agent-types";
import type { AgentRegistry } from "../agent-registry.js";
import type { OrchestrationCtx } from "../types.js";
import { checkDelegate } from "../call-chain.js";
import { fireHook } from "../hook-utils.js";

interface ParallelTask {
  role: string;
  task: string;
  context?: string;
}

interface ParallelTaskResult {
  index: number;
  role: string;
  task: string;
  summary: string;
  artifacts: string[];
  toolCalls: number;
  durationMs: number;
  success: boolean;
  error?: string;
}

function taskFail(index: number, task: ParallelTask, error: string): ParallelTaskResult {
  return { index, role: task.role, task: task.task, summary: "", artifacts: [], toolCalls: 0, durationMs: 0, success: false, error };
}

export function makeParallelTool(ctx: OrchestrationCtx, registry: AgentRegistry): Tool {
  return {
    definition: {
      name: "parallel",
      description: "Concurrent multi-role dispatch. All sub-agents launch simultaneously, independent, results aggregated. Suitable for parallel phases like research, writing, review. Partial failure: one task failing does not affect others. At least 2 tasks required.",
      input_schema: {
        type: "object",
        properties: {
          tasks: {
            type: "array",
            description: "Concurrent task list. Each element = { role, task, context? }; at least 2 tasks.",
          },
        },
        required: ["tasks"],
      },
    },
    execute: async (params: Record<string, unknown>) => {
      const rawTasks = (params.tasks as unknown[]) || [];
      const tasks: ParallelTask[] = [];
      for (let i = 0; i < rawTasks.length; i++) {
        const s = rawTasks[i] as Partial<ParallelTask>;
        if (!s || typeof s.role !== "string" || typeof s.task !== "string") {
          return { success: false, data: null, error: `tasks[${i}] must contain role and task` };
        }
        tasks.push({ role: s.role, task: s.task, context: typeof s.context === "string" ? s.context : undefined });
      }
      if (tasks.length < 2) {
        return { success: false, data: null, error: "parallel requires at least 2 tasks" };
      }
      for (let i = 0; i < tasks.length; i++) {
        const t = tasks[i];
        const target = registry.getAgent(t.role);
        if (!target) return { success: false, data: null, error: `tasks[${i}]: unknown role '${t.role}'` };
        if (!target.canBeDelegated) return { success: false, data: null, error: `tasks[${i}]: cannot delegate to '${t.role}': canBeDelegated=false` };
        try { checkDelegate(ctx.parentChain, target.name, ctx.orchestrator.maxDepth); }
        catch (e) { return { success: false, data: null, error: `tasks[${i}]: ${e instanceof Error ? e.message : String(e)}` }; }
      }
      fireHook(ctx.bubble, "__parallelStart", tasks);
      ctx.emitEvent?.({ type: "parallel_start", tasks });
      const startAll = Date.now();
      const results: ParallelTaskResult[] = new Array(tasks.length);
      const promises = tasks.map(async (t, i) => {
        const target = registry.getAgent(t.role)!;
        try {
          const sub = await ctx.orchestrator.runRole({
            role: target, prompt: t.task, context: t.context,
            callbacks: ctx.bubble, depth: ctx.depth + 1, chain: ctx.parentChain,
            kind: "delegate", from: ctx.parentRole.name, signal: ctx.signal,
            agentRunId: randomUUID(),
            parentAgentRunId: ctx.agentRunId,
            toolBatchForAgent: ctx.toolBatchForAgent,
            askUser: ctx.askUser,
            contextControlForAgent: ctx.contextControlForAgent,
            ...(ctx.getPendingTodosForAgent ? { getPendingTodosForAgent: ctx.getPendingTodosForAgent } : {}),
            ...(ctx.workspaceScope ? { workspaceScope: ctx.workspaceScope } : {}),
            ...(ctx.resolveToolDomain ? { resolveToolDomain: ctx.resolveToolDomain } : {}),
            ...(ctx.providerCapabilities ? { providerCapabilities: ctx.providerCapabilities } : {}),
          });
          results[i] = { index: i, role: target.name, task: t.task, summary: sub.finalText, artifacts: sub.artifacts, toolCalls: sub.toolCalls.length, durationMs: sub.durationMs, success: true };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          results[i] = taskFail(i, t, msg);
          if (e instanceof LlmQuotaError) throw e;
        }
      });
      let quotaError: Error | null = null;
      try { await Promise.all(promises); }
      catch (e) { if (e instanceof LlmQuotaError) quotaError = e as Error; }
      for (let i = 0; i < tasks.length; i++) { if (!results[i]) results[i] = taskFail(i, tasks[i], "unknown failure"); }
      const totalDurationMs = Date.now() - startAll;
      const allSuccess = results.every((r) => r.success);
      const finalArtifacts = results.flatMap((r) => r.artifacts);
      fireHook(ctx.bubble, "__parallelEnd", { results, finalArtifacts, totalDurationMs, success: allSuccess });
      ctx.emitEvent?.({ type: "parallel_end", results, finalArtifacts, totalDurationMs, success: allSuccess });
      if (quotaError) throw quotaError;
      return { success: allSuccess, data: { results, finalArtifacts, totalDurationMs } };
    },
  };
}
