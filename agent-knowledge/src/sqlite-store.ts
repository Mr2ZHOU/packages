/**
 * SqliteKnowledgeStore — node:sqlite 单文件后端（design 决策 1）。
 *
 * - WAL journal mode + synchronous=NORMAL：进程被杀不损坏（WAL 崩溃一致性）
 * - FTS5 trigram 外部内容表（content=chunks）：文本不双份存储
 * - 事务原语：replaceChunks（DELETE+INSERT 单事务）、deleteSource 级联
 * - 向量 BLOB：原始 f32 小端（归一化由摄取层负责）
 */

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type {
  KnowledgeSource,
  KnowledgeSourceKind,
} from "./index.js";
import type {
  KnowledgeStore,
  StoredChunk,
  KeywordHit,
  VectorRow,
} from "./store.js";

export interface SqliteKnowledgeStoreOptions {
  /** 数据库文件路径；默认 ~/.zero/knowledge/kb.sqlite */
  dbPath?: string;
}

const DEFAULT_DB_PATH = "~/.zero/knowledge/kb.sqlite";

function resolveDbPath(path?: string): string {
  const raw = path ?? DEFAULT_DB_PATH;
  if (raw.startsWith("~")) {
    return `${process.env.HOME ?? ""}${raw.slice(1)}`;
  }
  return raw;
}

interface SourceRow {
  sourceId: string;
  kind: string;
  origin: string;
  version: string;
  title: string | null;
  addedAt: string;
}

function rowToSource(row: SourceRow): KnowledgeSource {
  return {
    sourceId: row.sourceId,
    kind: row.kind as KnowledgeSourceKind,
    origin: row.origin,
    version: row.version,
    ...(row.title !== null ? { title: row.title } : {}),
    addedAt: row.addedAt,
  };
}

export class SqliteKnowledgeStore implements KnowledgeStore {
  private readonly db: InstanceType<typeof DatabaseSync>;

  constructor(options: SqliteKnowledgeStoreOptions = {}) {
    const dbPath = resolveDbPath(options.dbPath);
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sources (
        sourceId TEXT PRIMARY KEY,
        kind     TEXT NOT NULL,
        origin   TEXT NOT NULL,
        version  TEXT NOT NULL,
        title    TEXT,
        addedAt  TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chunks (
        chunkId     TEXT PRIMARY KEY,
        sourceId    TEXT NOT NULL REFERENCES sources(sourceId) ON DELETE CASCADE,
        text        TEXT NOT NULL,
        startOffset INTEGER NOT NULL,
        endOffset   INTEGER NOT NULL,
        vec         BLOB,
        dim         INTEGER,
        model       TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_chunks_source ON chunks(sourceId);
      CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
        text,
        content='chunks',
        content_rowid='rowid',
        tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS fts_ai AFTER INSERT ON chunks BEGIN
        INSERT INTO fts(rowid, text) VALUES (new.rowid, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS fts_ad AFTER DELETE ON chunks BEGIN
        INSERT INTO fts(fts, rowid, text) VALUES ('delete', old.rowid, old.text);
      END;
    `);
  }

  // ── sources ──

  async getSource(sourceId: string): Promise<KnowledgeSource | null> {
    const row = this.db.prepare("SELECT * FROM sources WHERE sourceId = ?").get(sourceId) as SourceRow | undefined;
    return row ? rowToSource(row) : null;
  }

  async putSource(source: KnowledgeSource): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO sources (sourceId, kind, origin, version, title, addedAt)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(sourceId) DO UPDATE SET
           kind = excluded.kind, origin = excluded.origin,
           version = excluded.version, title = excluded.title`,
      )
      .run(source.sourceId, source.kind, source.origin, source.version, source.title ?? null, source.addedAt);
  }

  async deleteSource(sourceId: string): Promise<void> {
    // 级联：先删 chunks（触发 FTS 同步），再删 source
    this.tx(() => {
      this.db.prepare("DELETE FROM chunks WHERE sourceId = ?").run(sourceId);
      this.db.prepare("DELETE FROM sources WHERE sourceId = ?").run(sourceId);
    });
  }

  async listSources(): Promise<KnowledgeSource[]> {
    const rows = this.db.prepare("SELECT * FROM sources ORDER BY addedAt").all() as unknown as SourceRow[];
    return rows.map(rowToSource);
  }

  // ── chunks ──

  async getChunk(chunkId: string): Promise<StoredChunk | null> {
    const row = this.db
      .prepare("SELECT chunkId, sourceId, text, startOffset, endOffset, vec, dim, model FROM chunks WHERE chunkId = ?")
      .get(chunkId) as
      | { chunkId: string; sourceId: string; text: string; startOffset: number; endOffset: number; vec: Buffer | null; dim: number | null; model: string | null }
      | undefined;
    if (!row) return null;
    return {
      chunkId: row.chunkId,
      sourceId: row.sourceId,
      text: row.text,
      startOffset: row.startOffset,
      endOffset: row.endOffset,
      vec: row.vec,
      dim: row.dim,
      model: row.model,
    };
  }

  async replaceChunks(sourceId: string, chunks: StoredChunk[]): Promise<void> {
    this.tx(() => {
      this.db.prepare("DELETE FROM chunks WHERE sourceId = ?").run(sourceId);
      const ins = this.db.prepare(
        "INSERT INTO chunks (chunkId, sourceId, text, startOffset, endOffset, vec, dim, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const c of chunks) {
        ins.run(c.chunkId, c.sourceId, c.text, c.startOffset, c.endOffset, c.vec, c.dim, c.model);
      }
    });
  }

  /**
   * 手动事务（node:sqlite 无 begin/commit 方法，用 exec）。
   * 同步回调：所有语句已预编译，执行为同步调用。
   */
  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async countChunks(sourceId: string): Promise<number> {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE sourceId = ?").get(sourceId) as { n: number };
    return row.n;
  }

  // ── keyword 检索 ──

  async searchKeyword(query: string, sourceIds: string[] | undefined, limit: number): Promise<KeywordHit[]> {
    // trigram 需要 ≥3 字符；调用方（编排层）负责短查询走 searchLike
    const ftsQuery = buildFts5TrigramQuery(query);
    if (!ftsQuery) return [];
    const filterParts: string[] = [];
    const params: Array<string | number> = [ftsQuery.matchExpr];
    if (sourceIds && sourceIds.length > 0) {
      filterParts.push(`AND c.sourceId IN (${sourceIds.map(() => "?").join(",")})`);
      params.push(...sourceIds);
    }
    for (const shortTerm of ftsQuery.shortTerms) {
      filterParts.push("AND c.text LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(shortTerm)}%`);
    }
    const sql = `
      SELECT c.chunkId, c.sourceId, c.text, c.startOffset, c.endOffset,
             bm25(fts) AS bm25
      FROM fts
      JOIN chunks c ON c.rowid = fts.rowid
      WHERE fts MATCH ? ${filterParts.join(" ")}
      ORDER BY bm25
      LIMIT ?`;
    params.push(limit);
    const rows = this.db.prepare(sql).all(...params) as Array<{
      chunkId: string; sourceId: string; text: string; startOffset: number; endOffset: number; bm25: number;
    }>;
    return rows.map((r) => ({
      chunkId: r.chunkId,
      sourceId: r.sourceId,
      text: r.text,
      startOffset: r.startOffset,
      endOffset: r.endOffset,
      bm25: r.bm25,
    }));
  }

  async searchLike(query: string, sourceIds: string[] | undefined, limit: number): Promise<KeywordHit[]> {
    const filter = sourceIds && sourceIds.length > 0
      ? `AND sourceId IN (${sourceIds.map(() => "?").join(",")})`
      : "";
    const sql = `
      SELECT chunkId, sourceId, text, startOffset, endOffset
      FROM chunks
      WHERE text LIKE ? ${filter}
      LIMIT ?`;
    const params: Array<string | number> = [`%${escapeLike(query)}%`, ...(sourceIds && sourceIds.length > 0 ? sourceIds : []), limit];
    const rows = this.db.prepare(sql).all(...params) as Array<{
      chunkId: string; sourceId: string; text: string; startOffset: number; endOffset: number;
    }>;
    return rows.map((r) => ({ ...r, bm25: 0 }));
  }

  // ── vector 检索 ──

  async *iterateVectors(sourceIds: string[] | undefined): AsyncIterable<VectorRow> {
    const filter = sourceIds && sourceIds.length > 0
      ? `WHERE sourceId IN (${sourceIds.map(() => "?").join(",")})`
      : "";
    const sql = `SELECT chunkId, sourceId, vec, dim FROM chunks ${filter} WHERE vec IS NOT NULL`;
    const stmt = this.db.prepare(sql);
    const params = sourceIds && sourceIds.length > 0 ? sourceIds : [];
    for (const row of stmt.iterate(...params) as IterableIterator<{ chunkId: string; sourceId: string; vec: Buffer; dim: number }>) {
      yield { chunkId: row.chunkId, sourceId: row.sourceId, vec: row.vec, dim: row.dim };
    }
  }

  async vectorMeta(): Promise<{ dim: number; model: string } | null> {
    const row = this.db
      .prepare("SELECT dim, model FROM chunks WHERE vec IS NOT NULL AND dim IS NOT NULL AND model IS NOT NULL LIMIT 1")
      .get() as { dim: number; model: string } | undefined;
    return row ?? null;
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

/** LIKE 通配符转义 */
function escapeLike(s: string): string {
  return s.replace(/[%_\\]/g, "\\$&");
}

function escapeFts5Phrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/**
 * 将用户输入安全转换为 SQLite FTS5 trigram MATCH 表达式：
 * 避免 `-`（如 support-center）、`:`、`*`、引号、括号及 OR/NOT 等被解析为 FTS5 列过滤或语法。
 */
function buildFts5TrigramQuery(raw: string): { matchExpr: string; shortTerms: string[] } | null {
  const trimmed = raw.trim();
  if (trimmed.length < 3) return null;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const longTerms = tokens.filter((t) => t.length >= 3);
  const shortTerms = tokens.filter((t) => t.length < 3);
  if (longTerms.length === 0) {
    return { matchExpr: escapeFts5Phrase(trimmed), shortTerms: [] };
  }
  return {
    matchExpr: longTerms.map(escapeFts5Phrase).join(" "),
    shortTerms,
  };
}
