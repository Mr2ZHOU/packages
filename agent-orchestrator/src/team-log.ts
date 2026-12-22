/**
 * TeamLog —— 调度日志的最小接口。
 *
 * 包内只用 `append` / `recent` 两个能力；业务侧（src/orchestrator/vault-team-log.ts）
 * 可以把 vault JSONL 文件实现注入进来。包默认提供 `NoopTeamLog` —— 不写盘，仅在
 * 内存中保留最近 200 条，便于单测与无 vault 场景。
 */
export interface TeamLogEntry {
  /** ISO timestamp */
  ts: string;
  kind: "delegate" | "handoff" | "ask";
  from: string;
  to: string;
  task: string;
  summary: string;
  /** 子 agent 写出的产物路径列表（file_write / file_write 等） */
  artifacts: string[];
  toolCalls: number;
  durationMs: number;
  success: boolean;
  /** 从根到当前的角色链（不含 to 自身） */
  chain: string[];
}

export interface TeamLog {
  append(entry: TeamLogEntry): void;
  recent(n: number): TeamLogEntry[];
}

/**
 * NoopTeamLog —— 最近 200 条循环缓冲；不写盘。
 *
 * 用途：测试 / 单元运行 / 没有 vault 的环境。生产场景应注入 vault JSONL 实现。
 */
export class NoopTeamLog implements TeamLog {
  private buffer: TeamLogEntry[] = [];
  private readonly capacity: number;

  constructor(capacity = 200) {
    this.capacity = capacity;
  }

  append(entry: TeamLogEntry): void {
    this.buffer.push(entry);
    if (this.buffer.length > this.capacity) {
      this.buffer.splice(0, this.buffer.length - this.capacity);
    }
  }

  recent(n: number): TeamLogEntry[] {
    if (n <= 0) return [];
    const start = Math.max(0, this.buffer.length - n);
    return this.buffer.slice(start).reverse();
  }
}
