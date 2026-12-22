/**
 * SqliteEventStore — node:sqlite 单文件后端（knowledge 同配方：WAL + synchronous=NORMAL）。
 *
 * - events 表：eventId PK / kind / at / taskId / sessionId / requestId 提列 /
 *   correlation JSON / payload JSON；kind 与 at 建索引。
 * - emit 逐条同步写（不缓冲——审计丢事件比慢 µs 严重）；eventId 冲突 fail-fast。
 * - query：kinds IN + correlation AND（提列键 SQL 等值 + 其余 JSON 键取出后内存过滤，
 *   统一 AND 语义）+ since/until 含边界 + limit 缺省 100 + at 降序。
 * - export：逐行流式写 JSONL（不物化内存字符串）。
 * - prune：at < cutoff 删除，返回条数。
 */

import { DatabaseSync } from "node:sqlite";
import { mkdirSync, openSync, writeSync, closeSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentEvent, EventQuery } from "./index.js";
import type { EventStore } from "./event-store.js";

const DEFAULT_LIMIT = 100;

/** correlation 提列键（建索引，SQL 等值匹配） */
const INDEXED_KEYS = ["taskId", "sessionId", "requestId"] as const;

export class SqliteEventStore implements EventStore {
  private readonly db: DatabaseSync;
  private readonly insertStmt: import("node:sqlite").StatementSync;
  private readonly selectBase: string;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        eventId TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        at TEXT NOT NULL,
        taskId TEXT,
        sessionId TEXT,
        requestId TEXT,
        correlation TEXT NOT NULL,
        payload TEXT NOT NULL
      )
    `);
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_events_kind ON events(kind)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_events_at ON events(at)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_events_task ON events(taskId)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_events_session ON events(sessionId)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_events_request ON events(requestId)");
    this.insertStmt = this.db.prepare(
      `INSERT INTO events (eventId, kind, at, taskId, sessionId, requestId, correlation, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.selectBase =
      "SELECT eventId, kind, at, taskId, sessionId, requestId, correlation, payload FROM events";
  }

  emit(event: AgentEvent): void {
    try {
      this.insertStmt.run(
        event.eventId,
        event.kind,
        event.at,
        event.correlation.taskId ?? null,
        event.correlation.sessionId ?? null,
        event.correlation.requestId ?? null,
        JSON.stringify(event.correlation),
        JSON.stringify(event.payload),
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("UNIQUE")) {
        throw new Error(`eventId conflict: ${event.eventId} already exists (fail-fast)`);
      }
      throw e;
    }
  }

  query(query: EventQuery): AgentEvent[] {
    const where: string[] = [];
    const params: (string | number)[] = [];

    if (query.kinds && query.kinds.length > 0) {
      where.push(`kind IN (${query.kinds.map(() => "?").join(",")})`);
      params.push(...query.kinds);
    }
    for (const key of INDEXED_KEYS) {
      const v = query.correlation?.[key];
      if (v !== undefined) {
        where.push(`${key} = ?`);
        params.push(v);
      }
    }
    if (query.since !== undefined) {
      where.push("at >= ?");
      params.push(query.since);
    }
    if (query.until !== undefined) {
      where.push("at <= ?");
      params.push(query.until);
    }

    const sql =
      this.selectBase +
      (where.length > 0 ? " WHERE " + where.join(" AND ") : "") +
      " ORDER BY at DESC";
    const limit = query.limit ?? DEFAULT_LIMIT;
    const rows = this.db.prepare(sql).all(...params) as Array<{
      eventId: string;
      kind: string;
      at: string;
      taskId: string | null;
      sessionId: string | null;
      requestId: string | null;
      correlation: string;
      payload: string;
    }>;

    // 非 JSON 键的 correlation AND 匹配（内存过滤，量级可控）
    const extraEntries = Object.entries(query.correlation ?? {}).filter(
      ([k]) => !(INDEXED_KEYS as readonly string[]).includes(k),
    );

    const out: AgentEvent[] = [];
    for (const row of rows) {
      if (out.length >= limit) break;
      const correlation = JSON.parse(row.correlation) as Record<string, string>;
      let match = true;
      for (const [k, v] of extraEntries) {
        if (correlation[k] !== v) {
          match = false;
          break;
        }
      }
      if (!match) continue;
      out.push({
        eventId: row.eventId,
        kind: row.kind as AgentEvent["kind"],
        at: row.at,
        correlation,
        payload: JSON.parse(row.payload),
      });
    }
    return out;
  }

  export(query: EventQuery, filePath: string): void {
    mkdirSync(dirname(filePath), { recursive: true });
    const fd = openSync(filePath, "w");
    try {
      // 复用 query 的过滤逻辑但不受 limit 截断（导出 = 全量命中）
      const events = this.query({ ...query, limit: Number.MAX_SAFE_INTEGER });
      for (const ev of events) {
        writeSync(fd, JSON.stringify(ev) + "\n");
      }
    } finally {
      closeSync(fd);
    }
  }

  prune(cutoff: string): number {
    const before = this.countAll();
    this.db.prepare("DELETE FROM events WHERE at < ?").run(cutoff);
    return before - this.countAll();
  }

  private countAll(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number };
    return row.n;
  }

  close(): void {
    this.db.close();
  }
}

/** 供测试清理临时文件（WAL/SHM 伴随文件） */
export function removeSqliteFiles(dbPath: string): void {
  for (const p of [dbPath, dbPath + "-wal", dbPath + "-shm"]) {
    try {
      unlinkSync(p);
    } catch {
      /* ignore */
    }
  }
}
