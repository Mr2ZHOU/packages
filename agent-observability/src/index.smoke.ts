import type { AgentEvent, AgentEventKind, ObservabilityStore } from "./index.js";

// 契约形状冒烟：新 kind 与 export 路径语义

const kinds: AgentEventKind[] = ["log.entry", "run.exit", "task.started", "security.decision"];
void kinds;

const event: AgentEvent = {
  eventId: "e1",
  kind: "log.entry",
  at: "2026-09-06T00:00:00.000Z",
  correlation: { taskId: "t1" },
  payload: { level: "warn", component: "Test", message: "hello" },
};

const store: ObservabilityStore = {
  emit: async () => {},
  query: async () => [event],
  // export 返回 JSONL 文件路径（非内容）
  export: async () => "/tmp/audit.jsonl",
};
void store;
