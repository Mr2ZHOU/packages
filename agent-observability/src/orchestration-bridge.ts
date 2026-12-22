/**
 * orchestrationEventToAgentEvent — OrchestrationEvent → AgentEvent 桥接适配。
 *
 * delegate/handoff/ask_agent/pipeline/parallel 的 start/end 映射为
 * task.started / task.status；correlation 携带 parentTaskId/role/depth
 * （及 handoff 方向键）承载调度树；*_progress 返回 null（UI 专属语义，丢弃）。
 */

import type { AgentEvent, AgentEventKind } from "./index.js";
import { createAgentEvent } from "./default-store.js";

/** 最小编排事件形状（结构化兼容 agent-types OrchestrationEvent 全联合） */
export interface OrchestrationEventLike {
  type: string;
  [key: string]: unknown;
}

export interface OrchestrationBridgeBase {
  /** 父任务 ID（调度树挂载点） */
  parentTaskId?: string;
  sessionId?: string;
  requestId?: string;
}

export function orchestrationEventToAgentEvent(
  ev: OrchestrationEventLike,
  base: OrchestrationBridgeBase = {},
): AgentEvent | null {
  const correlation: Record<string, string> = {};
  if (base.parentTaskId !== undefined) correlation.parentTaskId = base.parentTaskId;
  if (base.sessionId !== undefined) correlation.sessionId = base.sessionId;
  if (base.requestId !== undefined) correlation.requestId = base.requestId;

  let kind: AgentEventKind;
  let payload: Record<string, unknown>;

  switch (ev.type) {
    case "delegate_start":
    case "handoff_start":
    case "ask_agent_start":
    case "pipeline_start":
    case "pipeline_step_start":
    case "parallel_start": {
      kind = "task.started";
      if (typeof ev.role === "string") correlation.role = ev.role;
      if (typeof ev.depth === "number") correlation.depth = String(ev.depth);
      if (ev.type === "handoff_start") {
        if (typeof ev.from === "string") correlation.handoffFrom = ev.from;
        if (typeof ev.to === "string") correlation.handoffTo = ev.to;
      }
      if (ev.type === "pipeline_start" || ev.type === "pipeline_step_start") {
        correlation.orchestration = "pipeline";
      }
      if (ev.type === "parallel_start") correlation.orchestration = "parallel";
      payload = {
        task: (ev.task ?? ev.question ?? "") as string,
        orchestration: ev.type,
      };
      break;
    }
    case "delegate_end":
    case "handoff_end":
    case "ask_agent_end":
    case "pipeline_step_end":
    case "pipeline_end":
    case "parallel_end": {
      kind = "task.status";
      if (typeof ev.role === "string") correlation.role = ev.role;
      if (typeof ev.depth === "number") correlation.depth = String(ev.depth);
      if (ev.type === "handoff_end") {
        if (typeof ev.from === "string") correlation.handoffFrom = ev.from;
        if (typeof ev.to === "string") correlation.handoffTo = ev.to;
      }
      if (ev.type === "pipeline_end" || ev.type === "pipeline_step_end") {
        correlation.orchestration = "pipeline";
      }
      if (ev.type === "parallel_end") correlation.orchestration = "parallel";
      const success =
        ev.type === "pipeline_end" || ev.type === "parallel_end"
          ? (ev.success as boolean | undefined)
          : undefined;
      payload = {
        outcome: success === undefined ? undefined : success ? "success" : "failure",
        summary: (ev.summary ?? "") as string,
        artifacts: (ev.artifacts ?? []) as string[],
        orchestration: ev.type,
      };
      break;
    }
    default:
      // *_progress 及未知类型：丢弃（UI 专属语义）
      return null;
  }

  return createAgentEvent({ kind, correlation, payload });
}
