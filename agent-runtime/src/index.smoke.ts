import type { AgentHost, TaskHandle } from "./index.js";

const handle: TaskHandle = {
  descriptor: { taskId: "t1", sessionId: "s1", role: "ceo", prompt: "p", createdAt: new Date().toISOString() },
  status: "queued",
  pause: async () => {},
  resume: async () => {},
  cancel: async () => {},
  checkpoints: async () => [],
  artifacts: async () => [],
  subscribe: () => () => {},
};
const host: AgentHost = {
  submit: async () => handle,
  resume: async () => handle,
  get: async () => handle,
  list: async () => [handle],
  shutdown: async () => {},
};
if (host === null || handle.status !== "queued") throw new Error("runtime contract smoke failed");
