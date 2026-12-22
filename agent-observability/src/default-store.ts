/**
 * DefaultObservabilityStore — ObservabilityStore 契约的默认实现。
 *
 * 组装 SqliteEventStore（node:sqlite 后端）+ emit 时脱敏 + export 复检兜底 +
 * retentionDays 保留策略（默认不清理，无后台定时器）。
 *
 * options:
 * - dbPath: SQLite 文件路径（默认 ~/.zero/observability/events.sqlite）
 * - redact: 脱敏函数（接 agent-secrets createRedactor(store).redact）；
 *   emit 时对 payload 序列化文本脱敏后落盘；export 时复检兜底。
 *   未注入时原样存储（宿主责任）。
 * - retentionDays: 显式 opt-in 保留天数；设置时初始化 prune 一次。
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import type { AgentEvent, EventQuery, ObservabilityStore } from "./index.js";
import { SqliteEventStore } from "./sqlite-event-store.js";

export interface DefaultObservabilityStoreOptions {
  dbPath?: string;
  redact?: (text: string) => string;
  retentionDays?: number;
}

export class DefaultObservabilityStore implements ObservabilityStore {
  private readonly store: SqliteEventStore;
  private readonly redact?: (text: string) => string;
  readonly dbPath: string;

  constructor(options: DefaultObservabilityStoreOptions = {}) {
    this.dbPath = options.dbPath ?? join(homedir(), ".zero", "observability", "events.sqlite");
    this.redact = options.redact;
    this.store = new SqliteEventStore(this.dbPath);
    if (options.retentionDays !== undefined) {
      const cutoff = new Date(Date.now() - options.retentionDays * 86_400_000).toISOString();
      this.store.prune(cutoff);
    }
  }

  async emit(event: AgentEvent): Promise<void> {
    this.store.emit(this.redactEvent(event));
  }

  async query(query: EventQuery): Promise<AgentEvent[]> {
    return this.store.query(query);
  }

  async export(query: EventQuery): Promise<string> {
    // 导出文件放系统临时目录（实现生成路径，调用方从返回值读取）
    const dir = mkdtempSync(join(tmpdir(), "zero-audit-"));
    const filePath = join(dir, "audit.jsonl");
    if (this.redact) {
      // 复检兜底：已脱敏数据二次替换为 no-op；防绕过 emit 路径写入的明文
      const events = this.store.query({ ...query, limit: Number.MAX_SAFE_INTEGER });
      const { writeFileSync } = await import("node:fs");
      const body = events.map((ev) => JSON.stringify(this.redactEvent(ev))).join("\n");
      writeFileSync(filePath, body.length > 0 ? body + "\n" : "");
    } else {
      this.store.export(query, filePath);
    }
    return filePath;
  }

  /** 显式清理（宿主可接调度器）；返回删除条数 */
  async prune(retentionDays: number): Promise<number> {
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    return this.store.prune(cutoff);
  }

  close(): void {
    this.store.close();
  }

  /** 对 payload 序列化文本应用 redact 后还原为对象 */
  private redactEvent(event: AgentEvent): AgentEvent {
    if (!this.redact) return event;
    let text: string;
    try {
      text = JSON.stringify(event.payload);
    } catch {
      return event; // 不可序列化 payload 原样存储
    }
    const redacted = this.redact(text);
    if (redacted === text) return event;
    try {
      return { ...event, payload: JSON.parse(redacted) };
    } catch {
      // 脱敏破坏了 JSON 结构（如 secret 恰好是引号）——降级存字符串
      return { ...event, payload: redacted };
    }
  }
}

/** 便利工厂：补 eventId / at 默认值 */
export function createAgentEvent(
  partial: Partial<AgentEvent> & Pick<AgentEvent, "kind" | "payload">,
): AgentEvent {
  return {
    eventId: partial.eventId ?? randomUUID(),
    at: partial.at ?? new Date().toISOString(),
    correlation: partial.correlation ?? {},
    ...partial,
  };
}
