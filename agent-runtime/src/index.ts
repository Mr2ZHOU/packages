/**
 * Agent runtime contracts — 任务宿主生命周期公共契约（仅接口，无实现）。
 *
 * 解决：任务启动/暂停/恢复、断线与重启恢复、产物关联、检查点。
 * 实现依赖 durable store，由后续提案落地。
 */

export type TaskStatus =
  | "queued"
  | "running"
  | "waiting-approval"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export interface TaskDescriptor {
  readonly taskId: string;
  readonly sessionId: string;
  readonly role: string;
  readonly prompt: string;
  readonly createdAt: string;
}

export interface TaskCheckpoint {
  readonly taskId: string;
  /** 单调递增检查点序号 */
  readonly sequence: number;
  /** 可恢复的执行状态快照（由 runtime 实现定义序列化格式） */
  readonly snapshot: unknown;
  readonly createdAt: string;
}

export interface TaskArtifact {
  readonly artifactId: string;
  readonly taskId: string;
  /** 产物类型：file / text / media / diff 等 */
  readonly kind: string;
  /** 存储引用（路径 / URI / blob id） */
  readonly ref: string;
  readonly createdAt: string;
}

export interface TaskEvents {
  onStatusChange(status: TaskStatus, reason?: string): void;
  onCheckpoint(checkpoint: TaskCheckpoint): void;
  onArtifact(artifact: TaskArtifact): void;
}

/**
 * AgentHost — 任务级宿主。一个宿主可并发运行多个任务；
 * 任务状态必须可持久化，进程重启后可从 checkpoint 恢复。
 */
export interface AgentHost {
  submit(task: TaskDescriptor): Promise<TaskHandle>;
  resume(taskId: string, fromCheckpoint?: number): Promise<TaskHandle>;
  get(taskId: string): Promise<TaskHandle | null>;
  list(sessionId: string): Promise<TaskHandle[]>;
  shutdown(reason?: string): Promise<void>;
}

export interface TaskHandle {
  readonly descriptor: TaskDescriptor;
  readonly status: TaskStatus;
  pause(reason?: string): Promise<void>;
  resume(): Promise<void>;
  cancel(reason?: string): Promise<void>;
  checkpoints(): Promise<TaskCheckpoint[]>;
  artifacts(): Promise<TaskArtifact[]>;
  subscribe(events: Partial<TaskEvents>): () => void;
}

export * from "./snapshot.js";
export * from "./store.js";
export * from "./file-store.js";
export * from "./host.js";
export * from "./track-runners.js";
