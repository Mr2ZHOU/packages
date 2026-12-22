/**
 * TaskStore / TaskRunner — 持久化与执行注入接口（agent-runtime-impl design 决策 1、3）。
 *
 * - TaskStore：持久化抽象。首版实现为 JSON 文件后端（FileTaskStore）；
 *   Electron 侧可后加 SQLite 后端，宿主按需注入。
 * - TaskRunner：执行注入边界。runtime 只管状态机 + 持久化 + 恢复调度，
 *   不管 runner 在哪跑；宿主负责把 orchestrator.runRole 包装成 TaskRunner。
 */

import type { RunnerMessage, RunnerTodoItem } from "@zero/agent-types";
import type { TaskArtifact, TaskCheckpoint, TaskDescriptor, TaskStatus } from "./index.js";
import type { TaskSnapshot } from "./snapshot.js";

/** 持久化的任务记录（task.json 的内容） */
export interface StoredTask {
  readonly descriptor: TaskDescriptor;
  status: TaskStatus;
  /** 最新检查点序号（无检查点时 0） */
  latestSequence: number;
  /** 终态/暂停原因等状态备注 */
  statusReason?: string;
}

export interface TaskStore {
  // ── 任务记录 ──
  saveTask(task: StoredTask): Promise<void>;
  loadTask(taskId: string): Promise<StoredTask | null>;
  listTaskIds(sessionId: string): Promise<string[]>;

  // ── 检查点 ──
  saveCheckpoint(checkpoint: TaskCheckpoint, snapshot: TaskSnapshot): Promise<void>;
  loadCheckpoint(taskId: string, sequence: number): Promise<{ checkpoint: TaskCheckpoint; snapshot: TaskSnapshot } | null>;
  listCheckpoints(taskId: string): Promise<TaskCheckpoint[]>;
  latestCheckpoint(taskId: string): Promise<{ checkpoint: TaskCheckpoint; snapshot: TaskSnapshot } | null>;

  // ── 产物 ──
  saveArtifact(artifact: TaskArtifact): Promise<void>;
  listArtifacts(taskId: string): Promise<TaskArtifact[]>;
}

/** 审批 correlation（host-app-platform-impl：三轨统一关联面，非 BREAKING 可选成员） */
export interface ApprovalCorrelation {
  /** 审批轨道：tool=runner policyBridge / task=host approvalDecider / workflow=workflow policyBridge */
  track: "tool" | "task" | "workflow";
  /** 关联 id（planId:stepId / taskId / workflowRunId:stepId 等，由调用方定义） */
  id: string;
  /** 发起窗口（多窗口宿主用于审批弹窗路由；单窗可省） */
  windowId?: string;
}

/** TaskRunner 执行上下文：runtime 提供给注入执行器的回调集 */
export interface TaskRunContext {
  /** 恢复时传入的最新快照（首次执行为 undefined） */
  snapshot?: TaskSnapshot;
  /** 中断当前执行的信号（pause/cancel/shutdown 时触发） */
  signal: AbortSignal;
  /**
   * Round 边界回调：runner 在每轮结束调用，runtime 保存检查点。
   * runner 必须 await（这是 pause 挂起点）。
   */
  onRoundEnd: (info: { round: number; messages: RunnerMessage[] }) => Promise<void>;
  /** 产物产出回调 */
  onArtifact: (artifact: Omit<TaskArtifact, "taskId" | "createdAt"> & { createdAt?: string }) => void;
  /** 审批请求回调（返回 allow/deny；runtime 负责 waiting-approval 状态迁移）。
   *  correlation 可选：宿主经桥做审计关联与弹窗路由（缺省由桥生成临时 id）。 */
  onApprovalNeeded: (p: {
    operation: string;
    risk: string;
    description: string;
    correlation?: ApprovalCorrelation;
  }) => Promise<"allow" | "deny">;
  /** 读取 todo 清单（恢复时从快照读取，而非进程级全局） */
  getTodos?: () => RunnerTodoItem[];
}

export interface TaskRunResult {
  finalText: string;
  toolCalls: number;
}

/**
 * 执行注入边界：宿主把具体执行器（如 orchestrator.runRole 包装）实现为
 * TaskRunner 注入 AgentHost。runtime 不依赖任何具体 runner 实现。
 */
export interface TaskRunner {
  run(task: TaskDescriptor, ctx: TaskRunContext): Promise<TaskRunResult>;
}
