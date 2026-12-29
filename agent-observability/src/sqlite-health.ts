/**
 * 只读 SQLite 健康检查辅助能力（platform-diagnostics-and-symbolication Tasks 1.3 / 3.1）。
 *
 * 严格只读：仅执行 PRAGMA quick_check(N)、读取文件/WAL/SHM 体积与表名 + COUNT(*)，
 * 绝不读取任何业务表行正文，且绝不创建或写入目标数据库文件。
 */

import { existsSync, statSync } from "node:fs";
import { basename } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface SqliteTableHealth {
  readonly name: string;
  readonly rowCount: number;
}

export interface SqliteHealthReport {
  readonly label: string;
  readonly exists: boolean;
  readonly dbSizeBytes: number;
  readonly walSizeBytes: number;
  readonly shmSizeBytes: number;
  readonly quickCheckOk: boolean;
  readonly quickCheckMessages: string[];
  readonly tables: SqliteTableHealth[];
  readonly error?: string;
}

export interface InspectSqliteHealthOptions {
  /** 报告中的逻辑标签（避免暴露原始本地绝对路径）；默认取文件名 */
  readonly label?: string;
  /** PRAGMA quick_check 最大返回错误条数，默认 10 */
  readonly maxQuickCheckErrors?: number;
}

export interface SqliteHealthTarget {
  readonly label: string;
  readonly dbPath: string;
}

function safeFileSize(filePath: string): number {
  try {
    const st = statSync(filePath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * 对单个 SQLite 文件执行只读健康检查（PRAGMA quick_check + 体积 + 表行数）。
 * 出错时返回 quickCheckOk: false 与 error，永不抛异常中断诊断导出。
 */
export function inspectSqliteHealth(
  dbPath: string,
  options: InspectSqliteHealthOptions = {},
): SqliteHealthReport {
  const label = options.label ?? basename(dbPath);
  const maxErrors = Math.max(1, Math.min(100, Math.floor(options.maxQuickCheckErrors ?? 10)));
  const dbSizeBytes = safeFileSize(dbPath);
  const walSizeBytes = safeFileSize(`${dbPath}-wal`);
  const shmSizeBytes = safeFileSize(`${dbPath}-shm`);

  if (!existsSync(dbPath)) {
    return {
      label,
      exists: false,
      dbSizeBytes: 0,
      walSizeBytes,
      shmSizeBytes,
      quickCheckOk: true,
      quickCheckMessages: ["not_found"],
      tables: [],
    };
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rawCheck = db.prepare(`PRAGMA quick_check(${maxErrors})`).all() as Array<Record<string, unknown>>;
    const quickCheckMessages = rawCheck
      .map((row) => {
        const firstVal = Object.values(row)[0];
        return typeof firstVal === "string" ? firstVal : String(firstVal ?? "");
      })
      .filter((s) => s.length > 0);
    const quickCheckOk =
      quickCheckMessages.length === 1 && quickCheckMessages[0]!.toLowerCase() === "ok";

    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name?: unknown }>;

    const tables: SqliteTableHealth[] = [];
    for (const row of tableRows) {
      if (typeof row.name !== "string" || row.name.length === 0) continue;
      try {
        const countRow = db
          .prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(row.name)}`)
          .get() as { n?: unknown } | undefined;
        tables.push({
          name: row.name,
          rowCount: typeof countRow?.n === "number" ? countRow.n : Number(countRow?.n ?? 0),
        });
      } catch {
        tables.push({ name: row.name, rowCount: -1 });
      }
    }

    return {
      label,
      exists: true,
      dbSizeBytes,
      walSizeBytes,
      shmSizeBytes,
      quickCheckOk,
      quickCheckMessages,
      tables,
    };
  } catch (err) {
    return {
      label,
      exists: true,
      dbSizeBytes,
      walSizeBytes,
      shmSizeBytes,
      quickCheckOk: false,
      quickCheckMessages: [],
      tables: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        /* ignore close error */
      }
    }
  }
}

/** 批量只读检查多个 SQLite 库 */
export function inspectSqliteDatabases(
  targets: readonly SqliteHealthTarget[],
  maxQuickCheckErrors = 10,
): SqliteHealthReport[] {
  return targets.map((t) =>
    inspectSqliteHealth(t.dbPath, { label: t.label, maxQuickCheckErrors }),
  );
}
