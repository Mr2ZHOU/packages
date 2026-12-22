/**
 * delegate todo-guard 单元测试。
 *
 * 验证：子任务 runRole 返回后，若 ctx.getPendingTodos() 返回有 pending 项，
 * delegate 工具的 summary 会追加 [delegate todo-guard] 警告，并打 TMO 日志。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { OrchestratorRole } from "../../role-contract.js";
import type { RunnerCallbacks, RunnerTodoItem, RecordedToolCall } from "@zero/agent-types";
import { makeDelegateTool } from "../delegate.js";
import type { OrchestrationCtx } from "../../types.js";

// ── 最小 mock：OrchestrationCtx + registry ──

const CEO: OrchestratorRole = {
  name: "ceo", displayName: "CEO", description: "", persona: "",
  tools: [], skills: [], rules: [], commands: [],
  canDelegate: true, canBeDelegated: false, canHandoff: [], canAskUser: true,
  order: 1, builtin: true,
};
const WORKER: OrchestratorRole = {
  name: "worker", displayName: "工人", description: "", persona: "",
  tools: [], skills: [], rules: [], commands: [],
  canDelegate: false, canBeDelegated: true, canHandoff: [], canAskUser: false,
  order: 2, builtin: true,
};

const registry = {
  getAgent: (n: string) => (n === "worker" ? WORKER : undefined),
  getAllAgents: () => [WORKER],
};

/** 构造一个 mock ctx，runRole 返回指定的 finalText，getPendingTodos 返回指定 todo */
function makeCtx(opts: {
  subFinalText: string;
  pendingTodos: RunnerTodoItem[];
}): OrchestrationCtx {
  const callbacks: RunnerCallbacks = {
    onToken: () => undefined,
    onToolCall: () => undefined,
    onToolResult: () => undefined,
  };
  return {
    orchestrator: {
      maxDepth: 3,
      registry,
      teamLog: { append() { /* noop */ }, recent() { return []; } } as never,
      runRole: async () => ({
        finalText: opts.subFinalText,
        toolCalls: [] as RecordedToolCall[],
        artifacts: [],
        durationMs: 10,
      }),
    },
    parentRole: CEO,
    parentChain: ["ceo"],
    depth: 0,
    bubble: callbacks,
    signal: undefined,
    emitEvent: () => undefined,
    getPendingTodos: () => opts.pendingTodos,
  };
}

// ── 收集 console.log 的 _tmo 日志 ──
const tmoLogs: Array<Record<string, unknown>> = [];
let origLog = console.log;

beforeEach(() => {
  tmoLogs.length = 0;
  origLog = console.log;
  console.log = (...args: unknown[]) => {
    const s = args[0] as string;
    if (typeof s === "string" && s.includes('"_tmo":true')) {
      try { tmoLogs.push(JSON.parse(s)); } catch { /* ignore */ }
    }
  };
});

afterEach(() => {
  console.log = origLog;
});

describe("delegate todo-guard", () => {
  it("子任务未完成时有警告", async () => {
    const pendingTodos: RunnerTodoItem[] = [
      { id: "1", content: "读文件 A", status: "completed" },
      { id: "2", content: "写文件 B", status: "in_progress" },
      { id: "3", content: "跑测试", status: "pending" },
    ];
    const ctx = makeCtx({ subFinalText: "我尝试了但写文件失败", pendingTodos });
    const delegateTool = makeDelegateTool(ctx, registry);
    const r = await delegateTool.execute({ role: "worker", task: "完成 A/B/C" });

    expect(r.success).toBe(true);
    const summary = (r.data as { summary: string }).summary;
    expect(summary).toContain("[delegate todo-guard]");
    expect(summary).toContain("仍有 2 项未完成");
    expect(summary).toContain("写文件 B");
    expect(summary).toContain("跑测试");
    expect(summary.startsWith("我尝试了但写文件失败")).toBe(true);

    const tmoLog = tmoLogs.find((l) => l.phase === "delegate_todo_incomplete");
    expect(tmoLog).toBeDefined();
    if (tmoLog) {
      expect(tmoLog.pendingTodos).toBe(2);
      expect(tmoLog.completedTodos).toBe(1);
      expect(tmoLog.from).toBe("ceo");
      expect(tmoLog.to).toBe("worker");
    }
  });

  it("子任务全部完成时无警告", async () => {
    const completedTodos: RunnerTodoItem[] = [
      { id: "1", content: "读文件 A", status: "completed" },
      { id: "2", content: "写文件 B", status: "completed" },
    ];
    const ctx = makeCtx({ subFinalText: "全部完成", pendingTodos: completedTodos });
    const delegateTool = makeDelegateTool(ctx, registry);
    const r = await delegateTool.execute({ role: "worker", task: "完成 A/B" });

    expect(r.success).toBe(true);
    const summary = (r.data as { summary: string }).summary;
    expect(summary).not.toContain("[delegate todo-guard]");
    expect(summary).toBe("全部完成");

    const tmoLog = tmoLogs.find((l) => l.phase === "delegate_todo_incomplete");
    expect(tmoLog).toBeUndefined();
  });

  it("子任务无 todo（空列表）时无警告", async () => {
    const ctx = makeCtx({ subFinalText: "简单任务完成", pendingTodos: [] });
    const delegateTool = makeDelegateTool(ctx, registry);
    const r = await delegateTool.execute({ role: "worker", task: "简单任务" });

    expect(r.success).toBe(true);
    const summary = (r.data as { summary: string }).summary;
    expect(summary).not.toContain("[delegate todo-guard]");
  });

  it("未注入 getPendingTodos 时不报错", async () => {
    const ctx: OrchestrationCtx = {
      ...makeCtx({ subFinalText: "完成", pendingTodos: [] }),
      getPendingTodos: undefined,
    };
    const delegateTool = makeDelegateTool(ctx, registry);
    const r = await delegateTool.execute({ role: "worker", task: "任务" });

    expect(r.success).toBe(true);
    const summary = (r.data as { summary: string }).summary;
    expect(summary).not.toContain("[delegate todo-guard]");
  });
});
