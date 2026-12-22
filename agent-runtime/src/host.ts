/**
 * AgentHost 实现 — 任务宿主状态机（agent-runtime-impl design 决策 1、5、8）。
 *
 * 职责边界：状态机 + 持久化 + 恢复调度 + 事件发布。
 * 执行委托给注入的 TaskRunner；runtime 不依赖任何具体 runner 实现。
 *
 * pause 语义（协作式）：设置 pauseRequested → 触发 abort 信号 → runner 在
 * round 边界（onRoundEnd）保存快照后退出 → 状态迁移 running → paused。
 */

import { randomUUID } from "node:crypto";
import type {
  AgentHost,
  TaskArtifact,
  TaskCheckpoint,
  TaskDescriptor,
  TaskEvents,
  TaskHandle,
  TaskStatus,
} from "./index.js";
import type { StoredTask, TaskRunner, TaskStore, ApprovalCorrelation } from "./store.js";
import type { TaskSnapshot } from "./snapshot.js";

/** 合法状态迁移表 */
const TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  queued: ["running", "cancelled", "failed"],
  running: ["waiting-approval", "paused", "completed", "failed", "cancelled"],
  "waiting-approval": ["running", "paused", "cancelled", "failed"],
  paused: ["running", "cancelled", "failed"],
  completed: [],
  failed: [],
  cancelled: [],
};

export interface RuntimeEvent {
  readonly eventId: string;
  readonly kind:
    | "task.started"
    | "task.status"
    | "checkpoint.saved"
    | "artifact.created";
  readonly at: string;
  readonly correlation: Record<string, string>;
  readonly payload: unknown;
}

export type EventSink = (event: RuntimeEvent) => void | Promise<void>;

export interface DefaultAgentHostOptions {
  runner: TaskRunner;
  store: TaskStore;
  /** 事件 sink；缺省 = 内存环形缓冲（调试用） */
  eventSink?: EventSink;
  /**
   * 审批决策器（zero-services-impl：onApprovalNeeded stub 修复）。
   * TaskRunner 经 ctx.onApprovalNeeded 请求人工决策时调用；未注入时
   * fail-closed deny（对齐 runner policyBridge 无审批通道的默认姿态）。
   * 宿主可接 ApprovalBridge / AskUserResolver / 远程审批 UI；实现必须落审计。
   * correlation 可选（host-app-platform-impl）：桥用于审计关联与弹窗路由。
   */
  approvalDecider?: (p: {
    operation: string;
    risk: string;
    description: string;
    correlation?: ApprovalCorrelation;
  }) => Promise<"allow" | "deny">;
}

interface TaskRecord {
  stored: StoredTask;
  snapshot?: TaskSnapshot;
  abort: AbortController;
  subscribers: Set<Partial<TaskEvents>>;
  /** pause 请求标志：runner 在 round 边界检查 */
  pauseRequested: boolean;
  pauseReason?: string;
  /** cancel 请求标志 */
  cancelRequested: boolean;
  /** 执行循环的退出通知 */
  done: Promise<void>;
}

export class DefaultAgentHost implements AgentHost {
  private readonly runner: TaskRunner;
  private readonly store: TaskStore;
  private readonly eventSink: EventSink;
  private readonly approvalDecider?: (p: {
    operation: string;
    risk: string;
    description: string;
    correlation?: ApprovalCorrelation;
  }) => Promise<"allow" | "deny">;
  private readonly records = new Map<string, TaskRecord>();
  private readonly memoryEvents: RuntimeEvent[] = [];
  private shutdownRequested = false;

  constructor(options: DefaultAgentHostOptions) {
    this.runner = options.runner;
    this.store = options.store;
    this.approvalDecider = options.approvalDecider;
    this.eventSink = options.eventSink ?? ((event) => {
      this.memoryEvents.push(event);
      if (this.memoryEvents.length > 1000) this.memoryEvents.shift();
    });
  }

  /** 调试用：内存事件缓冲（未注入 eventSink 时） */
  get inMemoryEvents(): readonly RuntimeEvent[] {
    return this.memoryEvents;
  }

  // ── AgentHost 契约 ──

  async submit(task: TaskDescriptor): Promise<TaskHandle> {
    if (this.shutdownRequested) throw new Error("host is shutting down");
    if (this.records.has(task.taskId)) throw new Error(`task '${task.taskId}' already exists`);

    const stored: StoredTask = { descriptor: task, status: "queued", latestSequence: 0 };
    await this.store.saveTask(stored);

    const record: TaskRecord = {
      stored,
      abort: new AbortController(),
      subscribers: new Set(),
      pauseRequested: false,
      cancelRequested: false,
      done: Promise.resolve(),
    };
    this.records.set(task.taskId, record);

    await this.emit("task.started", task, { prompt: task.prompt });
    // queued → running 立即发生（首版无队列调度）
    await this.transition(record, "running");
    record.done = this.execute(record, undefined);

    return this.makeHandle(record);
  }

  async resume(taskId: string, fromCheckpoint?: number): Promise<TaskHandle> {
    const record = this.records.get(taskId);
    if (!record) throw new Error(`task '${taskId}' not found in this host (use a host bound to the same store)`);
    if (record.stored.status !== "paused") {
      throw new Error(`cannot resume task '${taskId}' from status '${record.stored.status}'`);
    }

    // 加载快照：指定序号或最新
    const loaded = fromCheckpoint !== undefined
      ? await this.store.loadCheckpoint(taskId, fromCheckpoint)
      : await this.store.latestCheckpoint(taskId);
    if (!loaded) throw new Error(`no checkpoint found for task '${taskId}'`);
    record.snapshot = loaded.snapshot;

    record.abort = new AbortController();
    record.pauseRequested = false;
    record.cancelRequested = false;
    await this.transition(record, "running");
    record.done = this.execute(record, loaded.snapshot);

    return this.makeHandle(record);
  }

  async get(taskId: string): Promise<TaskHandle | null> {
    const record = this.records.get(taskId);
    return record ? this.makeHandle(record) : null;
  }

  async list(sessionId: string): Promise<TaskHandle[]> {
    const ids = await this.store.listTaskIds(sessionId);
    const handles: TaskHandle[] = [];
    for (const id of ids) {
      const record = this.records.get(id);
      if (record) {
        handles.push(this.makeHandle(record));
        continue;
      }
      // 不在内存中的任务：从 store 加载（跨进程 list 场景）
      const stored = await this.store.loadTask(id);
      if (stored) {
        const rec: TaskRecord = {
          stored,
          abort: new AbortController(),
          subscribers: new Set(),
          pauseRequested: false,
          cancelRequested: false,
          done: Promise.resolve(),
        };
        this.records.set(id, rec);
        handles.push(this.makeHandle(rec));
      }
    }
    return handles;
  }

  async shutdown(reason = "host shutdown"): Promise<void> {
    this.shutdownRequested = true;
    const pending: Promise<void>[] = [];
    for (const record of this.records.values()) {
      const status = record.stored.status;
      if (status === "running" || status === "waiting-approval" || status === "queued") {
        record.cancelRequested = true;
        record.abort.abort();
        pending.push(record.done);
      }
    }
    await Promise.allSettled(pending);
    void reason;
  }

  // ── 内部：执行循环包装 ──

  private async execute(record: TaskRecord, resumeFrom?: TaskSnapshot): Promise<void> {
    const task = record.stored.descriptor;
    try {
      const result = await this.runner.run(task, {
        snapshot: resumeFrom,
        signal: record.abort.signal,
        onRoundEnd: async (info) => {
          // round 边界：保存检查点（持久化失败降级为日志，不杀死任务）
          try {
            const snapshot = this.buildSnapshot(record, info.round, info.messages);
            const sequence = record.stored.latestSequence + 1;
            const checkpoint: TaskCheckpoint = {
              taskId: task.taskId,
              sequence,
              snapshot: { version: 1 },
              createdAt: new Date().toISOString(),
            };
            await this.store.saveCheckpoint(checkpoint, snapshot);
            record.stored.latestSequence = sequence;
            await this.store.saveTask(record.stored);
            await this.emit("checkpoint.saved", task, { sequence });
            for (const sub of record.subscribers) sub.onCheckpoint?.(checkpoint);
          } catch (err) {
            await this.emit("task.status", task, {
              warning: `checkpoint save failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
          // pause/cancel 挂起点：请求时在此抛出，终止执行循环
          // cancel 优先于 pause（两者同时请求时取消胜出）
          if (record.cancelRequested) {
            const err = new Error(record.pauseReason ?? "cancelled");
            err.name = "TaskCancelledError";
            throw err;
          }
          if (record.pauseRequested) {
            const err = new Error(record.pauseReason ?? "paused");
            err.name = "TaskPausedError";
            throw err;
          }
        },
        onArtifact: (partial) => {
          const artifact: TaskArtifact = {
            ...partial,
            taskId: task.taskId,
            createdAt: partial.createdAt ?? new Date().toISOString(),
          };
          void this.store.saveArtifact(artifact).then(async () => {
            await this.emit("artifact.created", task, { artifactId: artifact.artifactId, kind: artifact.kind });
            for (const sub of record.subscribers) sub.onArtifact?.(artifact);
          }).catch(() => {});
        },
        onApprovalNeeded: async (p) => {
          // waiting-approval 状态迁移 + 恢复
          await this.transition(record, "waiting-approval");
          try {
            // 决策权交给装配层（zero-services-impl：stub 修复）。
            // 未注入 approvalDecider 时 fail-closed deny（对齐 runner
            // policyBridge 无审批通道的默认姿态）。
            if (!this.approvalDecider) {
              return "deny" as const;
            }
            return await this.approvalDecider(p);
          } finally {
            if (record.stored.status === "waiting-approval") {
              await this.transition(record, "running");
            }
          }
        },
        getTodos: () => record.snapshot?.todos ?? [],
      });

      // 正常完成
      const snapshot: TaskSnapshot = {
        ...(record.snapshot ?? { artifacts: [], roundIndex: 0 }),
        version: 1,
        roundIndex: record.snapshot?.roundIndex ?? 0,
        finalText: result.finalText,
        artifacts: record.snapshot?.artifacts ?? [],
      };
      record.snapshot = snapshot;
      await this.transition(record, "completed");
    } catch (err) {
      const e = err as Error;
      // cancel 判定优先：cancelRequested 时一律 cancelled（onRoundEnd 中
      // cancel 检查先于 pause，cancelRequested=true 不可能产生 TaskPausedError；
      // runner 自行抛的 TaskPausedError 在 cancelRequested 时也按 cancel 处理）
      if (e.name === "TaskCancelledError" || record.cancelRequested) {
        await this.transition(record, "cancelled", record.pauseReason ?? e.message);
        return;
      }
      if (e.name === "TaskPausedError") {
        await this.transition(record, "paused", record.pauseReason);
        return;
      }
      // abort 信号触发但既非 pause 也非 cancel：按 cancel 处理
      if (record.abort.signal.aborted) {
        await this.transition(record, "cancelled", record.pauseReason ?? e.message);
        return;
      }
      record.stored.statusReason = e.message;
      await this.transition(record, "failed", e.message);
    }
  }

  private buildSnapshot(record: TaskRecord, round: number, messages: unknown[]): TaskSnapshot {
    const prev = record.snapshot;
    return {
      ...(prev ?? { artifacts: [] }),
      version: 1,
      roundIndex: round + 1,
      // messages 由 runner 传入（OpenAI 轨）；Anthropic 轨由 runner 注入层
      // 在 onRoundEnd 前把 anthropicSession 写进 prev snapshot
      ...(messages.length > 0 ? { messages: messages as TaskSnapshot["messages"] } : {}),
    };
  }

  private async transition(record: TaskRecord, to: TaskStatus, reason?: string): Promise<void> {
    const from = record.stored.status;
    if (from === to) return;
    if (!TRANSITIONS[from].includes(to)) {
      throw new Error(`illegal task transition ${from} → ${to}`);
    }
    record.stored.status = to;
    record.stored.statusReason = reason;
    await this.store.saveTask(record.stored);
    await this.emit("task.status", record.stored.descriptor, { from, to, reason });
    for (const sub of record.subscribers) sub.onStatusChange?.(to, reason);
  }

  private async emit(kind: RuntimeEvent["kind"], task: TaskDescriptor, payload: unknown): Promise<void> {
    const event: RuntimeEvent = {
      eventId: randomUUID(),
      kind,
      at: new Date().toISOString(),
      correlation: { taskId: task.taskId, sessionId: task.sessionId },
      payload,
    };
    await this.eventSink(event);
  }

  private makeHandle(record: TaskRecord): TaskHandle {
    const host = this;
    return {
      get descriptor() { return record.stored.descriptor; },
      get status() { return record.stored.status; },
      async pause(reason?: string) {
        if (record.stored.status !== "running" && record.stored.status !== "waiting-approval") {
          throw new Error(`cannot pause task from status '${record.stored.status}'`);
        }
        record.pauseRequested = true;
        record.pauseReason = reason ?? "paused";
        // 触发 abort：runner 在 round 边界（或 interrupt 点）退出
        record.abort.abort();
        await record.done;
      },
      async resume() {
        await host.resume(record.stored.descriptor.taskId);
      },
      async cancel(reason?: string) {
        if (TRANSITIONS[record.stored.status].includes("cancelled") === false && record.stored.status !== "running" && record.stored.status !== "queued" && record.stored.status !== "waiting-approval" && record.stored.status !== "paused") {
          throw new Error(`cannot cancel task from status '${record.stored.status}'`);
        }
        record.cancelRequested = true;
        record.pauseReason = reason ?? "cancelled";
        record.abort.abort();
        await record.done;
      },
      async checkpoints() {
        return host.store.listCheckpoints(record.stored.descriptor.taskId);
      },
      async artifacts() {
        return host.store.listArtifacts(record.stored.descriptor.taskId);
      },
      subscribe(events: Partial<TaskEvents>) {
        record.subscribers.add(events);
        return () => record.subscribers.delete(events);
      },
    };
  }
}
