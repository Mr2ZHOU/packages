/**
 * runtimeEventToAgentEvent — RuntimeEvent → AgentEvent 桥接适配
 * （platform-integration-gaps 决策 4，对齐 orchestration-bridge 先例）。
 *
 * DefaultAgentHost 的 eventSink 产物与 observability 契约的 AgentEvent
 * 形状兼容：kind 同名直映（task.started / task.status / checkpoint.saved /
 * artifact.created 均已在 AgentEventKind 内），correlation 携带 taskId/
 * sessionId，payload 原样透传。宿主装配：eventSink → 桥接 → store.emit。
 *
 * RuntimeEventLike 为最小结构化兼容（避免本包依赖 agent-runtime）：
 * DefaultAgentHost.RuntimeEvent 满足此形状。
 */

import type { AgentEvent } from "./index.js";
import { createAgentEvent } from "./default-store.js";

/** 最小 RuntimeEvent 形状（结构化兼容 agent-runtime RuntimeEvent） */
export interface RuntimeEventLike {
  eventId: string;
  kind: "task.started" | "task.status" | "checkpoint.saved" | "artifact.created";
  at: string;
  correlation: Record<string, string>;
  payload: unknown;
}

export interface RuntimeBridgeBase {
  /** 补充关联键（如 requestId）；ev.correlation 已含的键以事件为准 */
  correlation?: Record<string, string>;
}

export function runtimeEventToAgentEvent(ev: RuntimeEventLike, base: RuntimeBridgeBase = {}): AgentEvent {
  const correlation: Record<string, string> = { ...(base.correlation ?? {}) };
  for (const [k, v] of Object.entries(ev.correlation ?? {})) {
    if (typeof v === "string") correlation[k] = v;
  }
  return createAgentEvent({
    eventId: ev.eventId,
    kind: ev.kind,
    at: ev.at,
    correlation,
    payload: ev.payload,
  });
}
