import type { Tool } from "@zero/agent-types";
import { LlmQuotaError } from "@zero/agent-types";
import type { AgentRegistry } from "../agent-registry.js";
import type { OrchestrationCtx } from "../types.js";
import { checkDelegate } from "../call-chain.js";
import { fireHook } from "../hook-utils.js";

interface PipelineStep {
  role: string;
  task: string;
  useArtifactsFrom?: number;
  context?: string;
}

interface PipelineStepResult {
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

function stepFail(index: number, step: PipelineStep, error: string): PipelineStepResult {
  return {
    index,
    role: step.role,
    task: step.task,
    summary: "",
    artifacts: [],
    toolCalls: 0,
    durationMs: 0,
    success: false,
    error,
  };
}

export function makePipelineTool(ctx: OrchestrationCtx, registry: AgentRegistry): Tool {
  return {
    definition: {
      name: "pipeline",
      description:
        "把一条 sub-agent 流水线按顺序串行执行（如 researcher → writer → reviewer）。" +
        "中间结果只在 pipeline 内部传递，不占用你的上下文。" +
        "useArtifactsFrom: 引用前面某一步的 artifacts 作为本步的输入。",
      input_schema: {
        type: "object",
        properties: {
          steps: {
            type: "array",
            description:
              "步骤列表。每个元素 = { role, task, useArtifactsFrom?, context? }；至少 2 个步骤。",
          },
        },
        required: ["steps"],
      },
    },
    execute: async (params) => {
      if (ctx.parentChain.some((r) => r !== ctx.parentRole.name)) {
        return {
          success: false,
          data: null,
          error: "pipeline cannot be nested inside another delegate/handoff",
        };
      }

      const rawSteps = (params.steps as unknown[]) || [];
      const steps: PipelineStep[] = [];
      for (let i = 0; i < rawSteps.length; i++) {
        const s = rawSteps[i] as Partial<PipelineStep>;
        if (!s || typeof s.role !== "string" || typeof s.task !== "string") {
          return { success: false, data: null, error: `steps[${i}] must contain role and task` };
        }
        steps.push({
          role: s.role,
          task: s.task,
          useArtifactsFrom: typeof s.useArtifactsFrom === "number" ? s.useArtifactsFrom : undefined,
          context: typeof s.context === "string" ? s.context : undefined,
        });
      }
      if (steps.length < 2) {
        return { success: false, data: null, error: "pipeline requires at least 2 steps" };
      }

      fireHook(ctx.bubble, "__pipelineStart", steps);
      ctx.emitEvent?.({ type: "pipeline_start", steps });

      const results: PipelineStepResult[] = [];
      const startAll = Date.now();
      let stopped = false;

      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        const target = registry.getAgent(step.role);
        if (!target) {
          results.push(stepFail(i, step, `unknown role '${step.role}'`));
          stopped = true;
          break;
        }
        if (!target.canBeDelegated) {
          results.push(stepFail(i, step, `cannot delegate to '${step.role}': canBeDelegated=false`));
          stopped = true;
          break;
        }
        try {
          checkDelegate(ctx.parentChain, target.name, ctx.orchestrator.maxDepth);
        } catch (e) {
          results.push(stepFail(i, step, e instanceof Error ? e.message : String(e)));
          stopped = true;
          break;
        }

        const refArtifacts =
          step.useArtifactsFrom !== undefined &&
          step.useArtifactsFrom >= 0 &&
          step.useArtifactsFrom < i
            ? results[step.useArtifactsFrom].artifacts
            : [];
        const ctxParts: string[] = [];
        if (refArtifacts.length > 0) {
          ctxParts.push(
            `## 上一步产物（来自 step ${step.useArtifactsFrom}: ${results[step.useArtifactsFrom!].role}）\n` +
              refArtifacts.map((p) => `- ${p}`).join("\n"),
          );
        }
        if (step.context) ctxParts.push(step.context);
        const mergedCtx = ctxParts.length > 0 ? ctxParts.join("\n\n") : undefined;

        fireHook(ctx.bubble, "__pipelineStepStart", i, step.role, step.task);
        ctx.emitEvent?.({ type: "pipeline_step_start", index: i, role: step.role, task: step.task });
        try {
          const sub = await ctx.orchestrator.runRole({
            role: target,
            prompt: step.task,
            context: mergedCtx,
            callbacks: ctx.bubble,
            depth: ctx.depth + 1,
            chain: ctx.parentChain,
            kind: "delegate",
            from: ctx.parentRole.name,
            signal: ctx.signal,
          parentAgentRunId: ctx.agentRunId,
          toolBatchForAgent: ctx.toolBatchForAgent,
          askUser: ctx.askUser, contextControlForAgent:ctx.contextControlForAgent,
          });
          const r: PipelineStepResult = {
            index: i,
            role: target.name,
            task: step.task,
            summary: sub.finalText,
            artifacts: sub.artifacts,
            toolCalls: sub.toolCalls.length,
            durationMs: sub.durationMs,
            success: true,
          };
          results.push(r);
          fireHook(ctx.bubble, "__pipelineStepEnd", i, r);
          ctx.emitEvent?.({ type: "pipeline_step_end", index: i, result: r });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          results.push(stepFail(i, step, msg));
          stopped = true;
          fireHook(ctx.bubble, "__pipelineStepEnd", i, results[results.length - 1]);
          ctx.emitEvent?.({ type: "pipeline_step_end", index: i, result: results[results.length - 1] });
          // 配额耗尽：先把已完成的 pipeline 钩子触发完，再把错误冒到顶层。
          // 否则 chat 路由收不到 llm_quota_exhausted 事件、还会被当成"普通工具失败"重试。
          if (e instanceof LlmQuotaError) {
            const totalDurationMs = Date.now() - startAll;
            const finalArtifacts = results.length > 0 ? results[results.length - 1].artifacts : [];
            fireHook(ctx.bubble, "__pipelineEnd", {
              results,
              finalArtifacts,
              totalDurationMs,
              success: false,
            });
            ctx.emitEvent?.({
              type: "pipeline_end",
              results,
              finalArtifacts,
              totalDurationMs,
              success: false,
            });
            throw e;
          }
          break;
        }
      }

      const totalDurationMs = Date.now() - startAll;
      const finalArtifacts = results.length > 0 ? results[results.length - 1].artifacts : [];
      const success = !stopped && results.every((r) => r.success);

      fireHook(ctx.bubble, "__pipelineEnd", { results, finalArtifacts, totalDurationMs, success });
      ctx.emitEvent?.({ type: "pipeline_end", results, finalArtifacts, totalDurationMs, success });

      return {
        success,
        data: { results, finalArtifacts, totalDurationMs },
      };
    },
  };
}
