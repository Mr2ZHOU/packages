import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  MemoryEngine,
  MemoryQueryInput,
  MemoryRecord,
  MemoryWriteOptions,
  ScoredMemory,
} from "./engine-contract.js";
import { isDecayExempt, type MemoryScorer } from "./file-engine.js";
import { mergeEntity, parseMemoryContent, type MemoryContent } from "./content.js";

export type MemoryOrigin = "legacy" | "user" | "digital_twin_feedback" | "model" | "auto_reflect";

export interface MemoryMeta {
  topicKey?: string;
  tainted?: boolean;
  hitCount?: number;
  sourceMessageId?: string;
  [key: string]: unknown;
}

type Row = {
  id: string;
  content: string;
  tags: string;
  confidence: number;
  created_at: string;
  updated_at: string;
  scope_key: string;
  version: number;
  superseded_by: string | null;
  origin?: string | null;
  locked?: number | null;
  expires_at?: string | null;
  meta?: string | null;
};

type PendingRow = {
  proposal_id: string;
  scope_key: string;
  content: string;
  tags: string;
  confidence: number;
  target_record_id: string | null;
  target_expected_version: number | null;
  reason: string | null;
  source_kind: string;
  source_session: string | null;
  source_run: string | null;
  created_at: string;
};

export type VersionedMemory = MemoryRecord & {
  version: number;
  supersededBy?: string;
  origin: MemoryOrigin;
  locked: boolean;
  expiresAt?: string;
  meta: MemoryMeta;
  deduplicated?: boolean;
};

export interface AsyncMemoryRetriever {
  scoreBatch(
    query: MemoryQueryInput,
    candidates: readonly MemoryRecord[],
    signal?: AbortSignal,
  ): Promise<Map<string, number>>;
  onRecordChanged?(record: MemoryRecord, action: "upsert" | "delete"): Promise<void> | void;
}

export interface SqliteMemoryEngineOptions {
  /** 检索权重：keyword（默认 0.5） */
  weightKeyword?: number;
  /** 检索权重：recency（默认 0.2） */
  weightRecency?: number;
  /** 检索权重：confidence（默认 0.3） */
  weightConfidence?: number;
  /** recency 半衰尺度（天），默认 30 */
  recencyDays?: number;
  /** 检索命中强化量（默认 0.05；0 或 false 关闭） */
  touchOnRead?: number | false;
  /** 衰减下限（默认 0.05） */
  confidenceFloor?: number;
  /** 同步自定义评分注入（与内置评分取 max 融合） */
  scorer?: MemoryScorer;
  /** 异步批量检索/向量重排扩展口（面向 EmbeddingProvider 接入） */
  retriever?: AsyncMemoryRetriever;
  /** retriever 别名 */
  asyncRetriever?: AsyncMemoryRetriever;
  /** 单个 role:* / project:* 作用域非 persistent/非锁定记忆软上限（默认 100） */
  maxPerScope?: number;
  /** 孤立 session:* 临时记忆 TTL 天数（默认 30） */
  sessionTtlDays?: number;
}

export interface ExtendedMemoryWriteOptions extends MemoryWriteOptions {
  origin?: MemoryOrigin;
  locked?: boolean;
  expiresAt?: string;
  meta?: MemoryMeta;
  auditKind?: string;
  sessionId?: string;
  runId?: string;
}

export interface MemoryProposal {
  content: string;
  sessionId: string;
  runId: string;
  recordId?: string;
  expectedVersion?: number;
  scopeKey?: string;
  tags?: string[];
  confidence?: number;
  origin?: MemoryOrigin;
  expiresAt?: string;
  meta?: MemoryMeta;
  auditKind?: string;
  allowOverwriteLocked?: boolean;
  skipDedupe?: boolean;
}

export interface PendingMemoryProposalInput {
  scopeKey: string;
  content: string;
  tags?: string[];
  confidence?: number;
  targetRecordId?: string;
  targetExpectedVersion?: number;
  reason?: string;
  sourceKind: string;
  sourceSession?: string;
  sourceRun?: string;
}

export interface PendingMemoryProposal {
  proposalId: string;
  scopeKey: string;
  content: string;
  tags: string[];
  confidence: number;
  targetRecordId?: string;
  targetExpectedVersion?: number;
  reason?: string;
  sourceKind: string;
  sourceSession?: string;
  sourceRun?: string;
  createdAt: string;
}

export interface MemoryAuditEntry {
  id: string;
  recordId: string;
  previousId: string | null;
  sessionId: string | null;
  runId: string | null;
  kind: string;
  createdAt: string;
}

export interface SqliteMemoryListOptions {
  scopeKey?: string;
  scopePrefix?: string;
  includeSuperseded?: boolean;
  includeExpired?: boolean;
  limit?: number;
}

export interface MemoryRevertResult {
  revertedId: string;
  restored: VersionedMemory | null;
}

const DEFAULTS = {
  weightKeyword: 0.5,
  weightRecency: 0.2,
  weightConfidence: 0.3,
  recencyDays: 30,
  touchOnRead: 0.05,
  confidenceFloor: 0.05,
  maxPerScope: 100,
  sessionTtlDays: 30,
} as const;

const SCHEMA_VERSION = "2";
const VALID_ORIGINS = new Set<MemoryOrigin>(["legacy", "user", "digital_twin_feedback", "model", "auto_reflect"]);
const TOUCH_MATCH_REASONS = new Set(["keyword", "custom"]);

function defaultConfidenceForOrigin(origin: MemoryOrigin): number {
  switch (origin) {
    case "user":
    case "legacy":
      return 1;
    case "digital_twin_feedback":
      return 0.85;
    case "model":
      return 0.8;
    case "auto_reflect":
      return 0.65;
  }
}

function parseMeta(raw: string | null | undefined): MemoryMeta {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as MemoryMeta;
    }
  } catch {
    // ignore malformed meta
  }
  return {};
}

function parseOrigin(raw: string | null | undefined): MemoryOrigin {
  if (raw && VALID_ORIGINS.has(raw as MemoryOrigin)) {
    return raw as MemoryOrigin;
  }
  return "legacy";
}

function extractTopicKeyFromTags(tags: readonly string[]): string | undefined {
  for (const tag of tags) {
    if (tag.startsWith("topic:") && tag.length > 6) {
      return tag.slice(6).trim() || undefined;
    }
  }
  return undefined;
}

/** 提取中英文多词切分词元（小写化，用于检索与相似度比对） */
export function extractQueryTerms(text: string): string[] {
  const trimmed = text.trim().toLowerCase();
  if (!trimmed) return [];
  const terms = new Set<string>();

  const asciiMatches = trimmed.match(/[a-z0-9_./:-]{2,}/g) ?? [];
  for (const token of asciiMatches) {
    terms.add(token);
    if (/[/:.-]/.test(token)) {
      for (const part of token.split(/[/:.-]+/)) {
        if (part.length >= 2) terms.add(part);
      }
    }
  }

  const cjkMatches = trimmed.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const seg of cjkMatches) {
    if (seg.length <= 4) {
      terms.add(seg);
    } else {
      for (let i = 0; i <= seg.length - 2; i++) {
        terms.add(seg.slice(i, i + 2));
      }
    }
  }

  if (terms.size === 0 && trimmed.length > 0) {
    terms.add(trimmed);
  }
  return [...terms];
}

function computeKeywordScore(queryText: string, content: string, tags: readonly string[]): number | null {
  const q = queryText.trim().toLowerCase();
  if (!q) return null;
  const contentLower = content.toLowerCase();
  const tagsLower = tags.map((t) => t.toLowerCase());

  if (contentLower.includes(q)) return 1.0;
  if (tagsLower.includes(q)) return 0.9;

  const terms = extractQueryTerms(q);
  if (terms.length === 0) return null;

  let hits = 0;
  let exactTagHit = false;
  for (const term of terms) {
    if (tagsLower.includes(term)) {
      exactTagHit = true;
      hits++;
      continue;
    }
    if (contentLower.includes(term) || tagsLower.some((t) => t.includes(term))) {
      hits++;
    }
  }
  if (hits === 0) return null;
  const coverageScore = (hits / terms.length) * 0.85;
  return exactTagHit ? Math.max(0.9, coverageScore) : coverageScore;
}

function normalizeForDedupe(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function dedupeTokens(text: string): Set<string> {
  const normalized = text.trim().toLowerCase();
  const tokens = new Set<string>();
  const ascii = normalized.match(/[a-z0-9]+/g) ?? [];
  for (const w of ascii) tokens.add(w);
  const cjk = normalized.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const seg of cjk) {
    if (seg.length === 1) {
      tokens.add(seg);
    } else {
      for (let i = 0; i <= seg.length - 2; i++) {
        tokens.add(seg.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function isNearDuplicate(a: string, b: string): boolean {
  const normA = normalizeForDedupe(a);
  const normB = normalizeForDedupe(b);
  if (normA && normA === normB) return true;
  if (!normA || !normB) return false;
  return jaccardSimilarity(dedupeTokens(a), dedupeTokens(b)) >= 0.85;
}

function isValidIsoTimestamp(value: string): boolean {
  return !Number.isNaN(Date.parse(value));
}

function mergeTags(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])];
}

/** SQLite is the authoritative memory and audit store for the Zero host. */
export class SqliteMemoryEngine implements MemoryEngine {
  private readonly db: DatabaseSync;
  private readonly opts: {
    weightKeyword: number;
    weightRecency: number;
    weightConfidence: number;
    recencyDays: number;
    touchOnRead: number | false;
    confidenceFloor: number;
    scorer?: MemoryScorer;
    retriever?: AsyncMemoryRetriever;
    maxPerScope: number;
    sessionTtlDays: number;
  };

  constructor(path: string, options: SqliteMemoryEngineOptions = {}) {
    this.opts = {
      weightKeyword: options.weightKeyword ?? DEFAULTS.weightKeyword,
      weightRecency: options.weightRecency ?? DEFAULTS.weightRecency,
      weightConfidence: options.weightConfidence ?? DEFAULTS.weightConfidence,
      recencyDays: options.recencyDays ?? DEFAULTS.recencyDays,
      touchOnRead: options.touchOnRead === undefined ? DEFAULTS.touchOnRead : options.touchOnRead,
      confidenceFloor: options.confidenceFloor ?? DEFAULTS.confidenceFloor,
      scorer: options.scorer,
      retriever: options.retriever ?? options.asyncRetriever,
      maxPerScope: options.maxPerScope ?? DEFAULTS.maxPerScope,
      sessionTtlDays: options.sessionTtlDays ?? DEFAULTS.sessionTtlDays,
    };

    const isFile = path !== ":memory:";
    if (isFile) {
      const dir = dirname(path);
      mkdirSync(dir, { recursive: true, ...(process.platform !== "win32" ? { mode: 0o700 } : {}) });
      if (process.platform !== "win32") {
        try {
          chmodSync(dir, 0o700);
        } catch {
          // ignore if directory permissions cannot be changed
        }
      }
    }

    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS memories(
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        tags TEXT NOT NULL,
        confidence REAL NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        version INTEGER NOT NULL,
        superseded_by TEXT
      );
      CREATE TABLE IF NOT EXISTS memory_audit(
        id TEXT PRIMARY KEY,
        record_id TEXT NOT NULL,
        previous_id TEXT,
        source_session TEXT,
        source_run TEXT,
        kind TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_meta(
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_pending_proposals(
        proposal_id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        content TEXT NOT NULL,
        tags TEXT NOT NULL,
        confidence REAL NOT NULL,
        target_record_id TEXT,
        target_expected_version INTEGER,
        reason TEXT,
        source_kind TEXT NOT NULL,
        source_session TEXT,
        source_run TEXT,
        created_at TEXT NOT NULL
      );`);

    this.ensureSchemaUpgrades();

    if (isFile && process.platform !== "win32") {
      try {
        chmodSync(path, 0o600);
      } catch {
        // ignore if permissions cannot be changed
      }
    }
  }

  private ensureSchemaUpgrades(): void {
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(memories)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!columns.has("origin")) {
      this.db.exec("ALTER TABLE memories ADD COLUMN origin TEXT NOT NULL DEFAULT 'legacy'");
    }
    if (!columns.has("locked")) {
      this.db.exec("ALTER TABLE memories ADD COLUMN locked INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.has("expires_at")) {
      this.db.exec("ALTER TABLE memories ADD COLUMN expires_at TEXT");
    }
    if (!columns.has("meta")) {
      this.db.exec("ALTER TABLE memories ADD COLUMN meta TEXT NOT NULL DEFAULT '{}'");
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_memories_scope_active
        ON memories(scope_key, superseded_by, updated_at);
      CREATE INDEX IF NOT EXISTS idx_memories_expires
        ON memories(expires_at);
    `);

    this.db
      .prepare("INSERT OR REPLACE INTO memory_meta(key, value) VALUES('schema_version', ?)")
      .run(SCHEMA_VERSION);
  }

  private convert(row: Row): VersionedMemory {
    const meta = parseMeta(row.meta);
    return {
      id: row.id,
      content: row.content,
      tags: JSON.parse(row.tags) as string[],
      confidence: row.confidence,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      scopeKey: row.scope_key,
      version: row.version,
      origin: parseOrigin(row.origin),
      locked: Boolean(row.locked),
      meta,
      ...(row.superseded_by ? { supersededBy: row.superseded_by } : {}),
      ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
    };
  }

  private convertPending(row: PendingRow): PendingMemoryProposal {
    return {
      proposalId: row.proposal_id,
      scopeKey: row.scope_key,
      content: row.content,
      tags: JSON.parse(row.tags) as string[],
      confidence: row.confidence,
      ...(row.target_record_id ? { targetRecordId: row.target_record_id } : {}),
      ...(row.target_expected_version !== null ? { targetExpectedVersion: row.target_expected_version } : {}),
      ...(row.reason ? { reason: row.reason } : {}),
      sourceKind: row.source_kind,
      ...(row.source_session ? { sourceSession: row.source_session } : {}),
      ...(row.source_run ? { sourceRun: row.source_run } : {}),
      createdAt: row.created_at,
    };
  }

  private notifyRetriever(record: MemoryRecord, action: "upsert" | "delete"): void {
    const hook = this.opts.retriever?.onRecordChanged;
    if (!hook) return;
    try {
      const result = hook(record, action);
      if (result && typeof (result as Promise<void>).catch === "function") {
        (result as Promise<void>).catch(() => {});
      }
    } catch {
      // never break storage operations on optional retriever hooks
    }
  }

  hasMigrated(): boolean {
    return !!this.db.prepare("SELECT 1 FROM memory_meta WHERE key='file_import'").get();
  }

  /** Copy existing file records once, preserving IDs, scopes and supersession. */
  migrate(records: Array<MemoryRecord & { supersededBy?: string }>): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.db.prepare("SELECT 1 FROM memory_meta WHERE key='file_import'").get()) {
        const insert = this.db.prepare(
          `INSERT OR IGNORE INTO memories(
            id, content, tags, confidence, created_at, updated_at, scope_key, version, superseded_by, origin, locked, expires_at, meta
          ) VALUES(?,?,?,?,?,?,?,?,?,'legacy',0,NULL,'{}')`,
        );
        for (const record of records) {
          insert.run(
            record.id,
            record.content,
            JSON.stringify(record.tags),
            record.confidence,
            record.createdAt,
            record.updatedAt,
            record.scopeKey,
            1,
            record.supersededBy ?? null,
          );
        }
        this.db.prepare("INSERT INTO memory_meta VALUES('file_import','done')").run();
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private validateInputs(
    content: string,
    scope: string,
    tags: readonly string[],
    confidence: number,
    expiresAt?: string,
  ): string {
    if (typeof content !== "string" || !content.trim() || content.length > 4000) {
      throw new Error("记忆内容不能为空或超过 4000 字");
    }
    if (
      !scope ||
      scope.length > 256 ||
      !Array.isArray(tags) ||
      tags.length > 50 ||
      tags.some((tag) => typeof tag !== "string" || tag.length > 100) ||
      !Number.isFinite(confidence) ||
      confidence < 0 ||
      confidence > 1
    ) {
      throw new Error("记忆参数无效");
    }
    if (expiresAt !== undefined && !isValidIsoTimestamp(expiresAt)) {
      throw new Error("记忆过期时间格式无效");
    }
    return content.trim();
  }

  private put(
    content: string,
    options: ExtendedMemoryWriteOptions,
    source?: MemoryProposal,
  ): VersionedMemory {
    const scope = options.scopeKey ?? "global";
    const tags = options.tags ?? [];
    const origin: MemoryOrigin = options.origin ?? (source ? source.origin ?? "model" : "legacy");
    const confidence = options.confidence ?? (source ? defaultConfidenceForOrigin(origin) : 1);
    const trimmed = this.validateInputs(content, scope, tags, confidence, options.expiresAt);
    const locked = options.locked ?? origin === "user";
    const baseMeta: MemoryMeta = { ...(options.meta ?? {}) };
    const topicFromTag = extractTopicKeyFromTags(tags);
    if (!baseMeta.topicKey && topicFromTag) {
      baseMeta.topicKey = topicFromTag;
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const now = new Date().toISOString();
      const id = `m-${randomUUID()}`;
      if (options.supersedeId) {
        const old = this.db.prepare("SELECT * FROM memories WHERE id=?").get(options.supersedeId) as Row | undefined;
        if (!old || old.superseded_by || old.scope_key !== scope) {
          throw new Error("原记忆不存在或已经更新");
        }
        if (source && (source.expectedVersion === undefined || old.version !== source.expectedVersion)) {
          throw new Error("记忆版本已变化，请重新读取后重试");
        }
        if (source && old.locked === 1 && !source.allowOverwriteLocked && origin !== "user") {
          throw new Error("该记忆已由用户锁定，禁止未授权覆盖");
        }
        this.db
          .prepare("UPDATE memories SET superseded_by=?, updated_at=?, version=version+1 WHERE id=?")
          .run(id, now, old.id);
      }

      this.db
        .prepare(
          `INSERT INTO memories(
            id, content, tags, confidence, created_at, updated_at, scope_key, version, superseded_by, origin, locked, expires_at, meta
          ) VALUES(?,?,?,?,?,?,?,?,NULL,?,?,?,?)`,
        )
        .run(
          id,
          trimmed,
          JSON.stringify(tags),
          confidence,
          now,
          now,
          scope,
          1,
          origin,
          locked ? 1 : 0,
          options.expiresAt ?? null,
          JSON.stringify(baseMeta),
        );

      const auditKind = options.auditKind ?? source?.auditKind ?? (source ? "model" : origin === "user" ? "user" : "write");
      this.db
        .prepare("INSERT INTO memory_audit VALUES(?,?,?,?,?,?,?)")
        .run(
          randomUUID(),
          id,
          options.supersedeId ?? null,
          source?.sessionId ?? options.sessionId ?? null,
          source?.runId ?? options.runId ?? null,
          auditKind,
          now,
        );

      this.db.exec("COMMIT");
      const created: VersionedMemory = {
        id,
        content: trimmed,
        tags: [...tags],
        confidence,
        createdAt: now,
        updatedAt: now,
        scopeKey: scope,
        version: 1,
        origin,
        locked,
        ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
        meta: baseMeta,
      };
      this.notifyRetriever(created, "upsert");
      return created;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  propose(input: MemoryProposal): VersionedMemory {
    if (
      !input ||
      typeof input.sessionId !== "string" ||
      !input.sessionId ||
      input.sessionId.length > 256 ||
      typeof input.runId !== "string" ||
      !input.runId ||
      input.runId.length > 256 ||
      (input.recordId !== undefined &&
        (typeof input.recordId !== "string" ||
          !input.recordId ||
          !Number.isSafeInteger(input.expectedVersion) ||
          input.expectedVersion! < 1))
    ) {
      throw new Error("记忆提案来源或版本无效");
    }

    const scope = input.scopeKey ?? "global";
    const tags = input.tags ?? [];
    const origin: MemoryOrigin = input.origin ?? "model";
    const confidence = input.confidence ?? defaultConfidenceForOrigin(origin);
    const trimmed = this.validateInputs(input.content, scope, tags, confidence, input.expiresAt);
    const meta: MemoryMeta = { ...(input.meta ?? {}) };
    const topicKey = meta.topicKey ?? extractTopicKeyFromTags(tags);
    if (topicKey) meta.topicKey = topicKey;

    if (input.recordId !== undefined) {
      return this.put(
        trimmed,
        {
          scopeKey: scope,
          tags,
          confidence,
          supersedeId: input.recordId,
          origin,
          locked: origin === "user",
          expiresAt: input.expiresAt,
          meta,
          auditKind: input.auditKind ?? "model",
        },
        input,
      );
    }

    const parsedIncoming = parseMemoryContent({ content: trimmed });

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const now = new Date().toISOString();
      const activeRows = this.db
        .prepare(
          `SELECT * FROM memories
           WHERE scope_key = ? AND superseded_by IS NULL AND (expires_at IS NULL OR expires_at > ?)
           ORDER BY updated_at DESC, rowid DESC`,
        )
        .all(scope, now) as unknown as Row[];

      const activeRecords = activeRows.map((row) => this.convert(row));

      const touchExisting = (existing: VersionedMemory): VersionedMemory => {
        const nextConfidence = Math.min(1, Math.max(existing.confidence, confidence) + 0.05);
        const nextMeta: MemoryMeta = {
          ...existing.meta,
          hitCount: (typeof existing.meta.hitCount === "number" ? existing.meta.hitCount : 0) + 1,
        };
        this.db
          .prepare("UPDATE memories SET confidence=?, updated_at=?, meta=? WHERE id=?")
          .run(nextConfidence, now, JSON.stringify(nextMeta), existing.id);
        this.db.exec("COMMIT");
        return {
          ...existing,
          confidence: nextConfidence,
          updatedAt: now,
          meta: nextMeta,
          deduplicated: true,
        };
      };

      const supersedeInsideTx = (
        existing: VersionedMemory,
        nextContent: string,
        nextTags: string[],
        nextMeta: MemoryMeta,
      ): VersionedMemory => {
        if (existing.locked && !input.allowOverwriteLocked && origin !== "user") {
          throw new Error("该记忆已由用户锁定，禁止未授权覆盖");
        }
        const newId = `m-${randomUUID()}`;
        const locked = origin === "user";
        this.db
          .prepare("UPDATE memories SET superseded_by=?, updated_at=?, version=version+1 WHERE id=?")
          .run(newId, now, existing.id);
        this.db
          .prepare(
            `INSERT INTO memories(
              id, content, tags, confidence, created_at, updated_at, scope_key, version, superseded_by, origin, locked, expires_at, meta
            ) VALUES(?,?,?,?,?,?,?,?,NULL,?,?,?,?)`,
          )
          .run(
            newId,
            nextContent,
            JSON.stringify(nextTags),
            confidence,
            now,
            now,
            scope,
            1,
            origin,
            locked ? 1 : 0,
            input.expiresAt ?? existing.expiresAt ?? null,
            JSON.stringify(nextMeta),
          );
        this.db
          .prepare("INSERT INTO memory_audit VALUES(?,?,?,?,?,?,?)")
          .run(
            randomUUID(),
            newId,
            existing.id,
            input.sessionId,
            input.runId,
            input.auditKind ?? "model",
            now,
          );
        this.db.exec("COMMIT");
        const created: VersionedMemory = {
          id: newId,
          content: nextContent,
          tags: nextTags,
          confidence,
          createdAt: now,
          updatedAt: now,
          scopeKey: scope,
          version: 1,
          origin,
          locked,
          ...(input.expiresAt ?? existing.expiresAt ? { expiresAt: input.expiresAt ?? existing.expiresAt } : {}),
          meta: nextMeta,
        };
        this.notifyRetriever(created, "upsert");
        return created;
      };

      // 1. EntityContent same (scopeKey, entityType, entityName) -> auto mergeEntity + supersede
      if (parsedIncoming?.type === "entity") {
        const sameEntity = activeRecords.find((rec) => {
          const parsed = parseMemoryContent(rec);
          return (
            parsed?.type === "entity" &&
            parsed.entityType === parsedIncoming.entityType &&
            parsed.entityName === parsedIncoming.entityName
          );
        });
        if (sameEntity) {
          const mergedContent = mergeEntity(sameEntity.content, parsedIncoming.attributes);
          const mergedTags = mergeTags(sameEntity.tags, tags);
          if (mergedContent === sameEntity.content && mergedTags.length === sameEntity.tags.length) {
            return touchExisting(sameEntity);
          }
          const nextMeta: MemoryMeta = { ...sameEntity.meta, ...meta };
          return supersedeInsideTx(sameEntity, mergedContent, mergedTags, nextMeta);
        }
      }

      // 2. Same (scopeKey, topicKey) -> mutually exclusive preference overwrite
      if (topicKey) {
        const sameTopic = activeRecords.find(
          (rec) => rec.meta.topicKey === topicKey || extractTopicKeyFromTags(rec.tags) === topicKey,
        );
        if (sameTopic) {
          if (normalizeForDedupe(sameTopic.content) === normalizeForDedupe(trimmed)) {
            return touchExisting(sameTopic);
          }
          const mergedTags = mergeTags(sameTopic.tags, tags);
          const nextMeta: MemoryMeta = { ...sameTopic.meta, ...meta, topicKey };
          return supersedeInsideTx(sameTopic, trimmed, mergedTags, nextMeta);
        }
      }

      // 3. Same scope exact / high-similarity deduplication (Jaccard >= 0.85)
      if (!input.skipDedupe) {
        const duplicate = activeRecords.find((rec) => isNearDuplicate(rec.content, trimmed));
        if (duplicate) {
          return touchExisting(duplicate);
        }
      }

      // 4. Normal insert
      const id = `m-${randomUUID()}`;
      const locked = origin === "user";
      this.db
        .prepare(
          `INSERT INTO memories(
            id, content, tags, confidence, created_at, updated_at, scope_key, version, superseded_by, origin, locked, expires_at, meta
          ) VALUES(?,?,?,?,?,?,?,?,NULL,?,?,?,?)`,
        )
        .run(
          id,
          trimmed,
          JSON.stringify(tags),
          confidence,
          now,
          now,
          scope,
          1,
          origin,
          locked ? 1 : 0,
          input.expiresAt ?? null,
          JSON.stringify(meta),
        );
      this.db
        .prepare("INSERT INTO memory_audit VALUES(?,?,?,?,?,?,?)")
        .run(randomUUID(), id, null, input.sessionId, input.runId, input.auditKind ?? "model", now);
      this.db.exec("COMMIT");

      const created: VersionedMemory = {
        id,
        content: trimmed,
        tags: [...tags],
        confidence,
        createdAt: now,
        updatedAt: now,
        scopeKey: scope,
        version: 1,
        origin,
        locked,
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        meta,
      };
      this.notifyRetriever(created, "upsert");
      return created;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  audit(limit?: number): MemoryAuditEntry[] {
    const sql =
      limit !== undefined
        ? "SELECT id, record_id, previous_id, source_session, source_run, kind, created_at FROM memory_audit ORDER BY rowid DESC LIMIT ?"
        : "SELECT id, record_id, previous_id, source_session, source_run, kind, created_at FROM memory_audit ORDER BY rowid";
    const rows = (
      limit !== undefined ? this.db.prepare(sql).all(limit) : this.db.prepare(sql).all()
    ) as Array<{
      id: string;
      record_id: string;
      previous_id: string | null;
      source_session: string | null;
      source_run: string | null;
      kind: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      recordId: row.record_id,
      previousId: row.previous_id,
      sessionId: row.source_session,
      runId: row.source_run,
      kind: row.kind,
      createdAt: row.created_at,
    }));
  }

  async write(content: string, options: ExtendedMemoryWriteOptions = {}): Promise<VersionedMemory> {
    return this.put(content, options);
  }

  async get(id: string): Promise<VersionedMemory | null> {
    const row = this.db.prepare("SELECT * FROM memories WHERE id=?").get(id) as Row | undefined;
    return row ? this.convert(row) : null;
  }

  async list(options: SqliteMemoryListOptions = {}): Promise<VersionedMemory[]> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (options.scopeKey !== undefined) {
      clauses.push("scope_key = ?");
      params.push(options.scopeKey);
    } else if (options.scopePrefix !== undefined) {
      clauses.push("scope_key LIKE ?");
      params.push(`${options.scopePrefix}%`);
    }

    if (options.includeSuperseded === false) {
      clauses.push("superseded_by IS NULL");
    }

    if (options.includeExpired === false) {
      clauses.push("(expires_at IS NULL OR expires_at > ?)");
      params.push(new Date().toISOString());
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const sql = `SELECT * FROM memories ${where} ORDER BY rowid`;
    const rows = this.db.prepare(sql).all(...params) as unknown as Row[];
    const sliced = options.limit !== undefined ? rows.slice(0, options.limit) : rows;
    return sliced.map((row) => this.convert(row));
  }

  async search(query: MemoryQueryInput, signal?: AbortSignal): Promise<ScoredMemory[]> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const text = query.text.trim();

    const clauses = ["superseded_by IS NULL", "(expires_at IS NULL OR expires_at > ?)"];
    const params: Array<string | number> = [nowIso];

    if (query.scopeKey !== undefined) {
      clauses.push("scope_key = ?");
      params.push(query.scopeKey);
    }
    if (query.minConfidence !== undefined) {
      clauses.push("confidence >= ?");
      params.push(query.minConfidence);
    }

    const rows = this.db
      .prepare(`SELECT * FROM memories WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, rowid DESC`)
      .all(...params) as unknown as Row[];

    let candidates = rows.map((row) => this.convert(row));
    if (query.tags && query.tags.length > 0) {
      candidates = candidates.filter((rec) => query.tags!.some((t) => rec.tags.includes(t)));
    }
    if (candidates.length === 0) return [];

    let asyncScores: Map<string, number> | null = null;
    if (this.opts.retriever) {
      asyncScores = await this.opts.retriever.scoreBatch(query, candidates, signal);
    }

    const results: ScoredMemory[] = [];
    for (const record of candidates) {
      const kw = computeKeywordScore(text, record.content, record.tags);

      let custom: number | null = null;
      if (this.opts.scorer) {
        const s = this.opts.scorer(query, record);
        if (s !== null && Number.isFinite(s) && s > 0) custom = s;
      }
      if (asyncScores) {
        const s = asyncScores.get(record.id);
        if (s !== undefined && Number.isFinite(s) && s > 0) {
          custom = custom !== null ? Math.max(custom, s) : s;
        }
      }

      if (kw === null && custom === null) continue;

      const ageDays = Math.max(0, (nowMs - Date.parse(record.createdAt)) / 86_400_000);
      const recency = Math.exp(-ageDays / this.opts.recencyDays);
      const baseScore =
        this.opts.weightKeyword * (kw ?? 0) +
        this.opts.weightRecency * recency +
        this.opts.weightConfidence * record.confidence;

      const matchReason = custom !== null && custom > baseScore ? "custom" : "keyword";
      const fused = Math.min(1, Math.max(baseScore, custom ?? 0));
      results.push({ record, score: fused, matchReason });
    }

    results.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const aRec = a.record as VersionedMemory;
      const bRec = b.record as VersionedMemory;
      if (bRec.updatedAt !== aRec.updatedAt) return bRec.updatedAt.localeCompare(aRec.updatedAt);
      return aRec.id.localeCompare(bRec.id);
    });

    const limited = results.slice(0, query.limit ?? 100);

    const touch = this.opts.touchOnRead;
    if (touch && touch > 0 && limited.length > 0) {
      const touchNow = new Date().toISOString();
      const updatedMap = new Map<string, VersionedMemory>();
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const stmt = this.db.prepare("UPDATE memories SET confidence=?, updated_at=?, meta=? WHERE id=?");
        for (const item of limited) {
          if (!TOUCH_MATCH_REASONS.has(item.matchReason)) continue;
          const rec = item.record as VersionedMemory;
          const nextConfidence = Math.min(1, rec.confidence + touch);
          const nextMeta: MemoryMeta = {
            ...rec.meta,
            hitCount: (typeof rec.meta.hitCount === "number" ? rec.meta.hitCount : 0) + 1,
          };
          stmt.run(nextConfidence, touchNow, JSON.stringify(nextMeta), rec.id);
          updatedMap.set(rec.id, {
            ...rec,
            confidence: nextConfidence,
            updatedAt: touchNow,
            meta: nextMeta,
          });
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }

      return limited.map((item) => {
        const updated = updatedMap.get(item.record.id);
        return updated ? { ...item, record: updated } : item;
      });
    }

    return limited;
  }

  async correct(id: string, correction: string): Promise<VersionedMemory> {
    if (typeof correction !== "string" || !correction.trim() || correction.length > 4000) {
      throw new Error("记忆内容不能为空或超过 4000 字");
    }
    const trimmed = correction.trim();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const oldRow = this.db.prepare("SELECT * FROM memories WHERE id=?").get(id) as Row | undefined;
      if (!oldRow || oldRow.superseded_by) {
        throw new Error("记忆不存在或已经更新");
      }
      const old = this.convert(oldRow);
      const now = new Date().toISOString();
      const newId = `m-${randomUUID()}`;
      const decayedOldConfidence = Math.max(this.opts.confidenceFloor, old.confidence * 0.5);
      const nextMeta: MemoryMeta = { ...old.meta };
      delete nextMeta.tainted;

      this.db
        .prepare("UPDATE memories SET superseded_by=?, confidence=?, updated_at=?, version=version+1 WHERE id=?")
        .run(newId, decayedOldConfidence, now, old.id);

      this.db
        .prepare(
          `INSERT INTO memories(
            id, content, tags, confidence, created_at, updated_at, scope_key, version, superseded_by, origin, locked, expires_at, meta
          ) VALUES(?,?,?,?,?,?,?,?,NULL,'user',1,?,?)`,
        )
        .run(
          newId,
          trimmed,
          JSON.stringify(old.tags),
          1,
          now,
          now,
          old.scopeKey,
          1,
          old.expiresAt ?? null,
          JSON.stringify(nextMeta),
        );

      this.db
        .prepare("INSERT INTO memory_audit VALUES(?,?,?,?,?,?,?)")
        .run(randomUUID(), newId, old.id, null, null, "user_correct", now);

      this.db.exec("COMMIT");
      const created: VersionedMemory = {
        id: newId,
        content: trimmed,
        tags: [...old.tags],
        confidence: 1,
        createdAt: now,
        updatedAt: now,
        scopeKey: old.scopeKey,
        version: 1,
        origin: "user",
        locked: true,
        ...(old.expiresAt ? { expiresAt: old.expiresAt } : {}),
        meta: nextMeta,
      };
      this.notifyRetriever(created, "upsert");
      return created;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async setLocked(id: string, locked: boolean): Promise<VersionedMemory> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM memories WHERE id=?").get(id) as Row | undefined;
      if (!row || row.superseded_by) {
        throw new Error("记忆不存在或已经更新");
      }
      const existing = this.convert(row);
      const now = new Date().toISOString();
      const nextMeta: MemoryMeta = { ...existing.meta };
      if (locked) {
        delete nextMeta.tainted;
      }
      this.db
        .prepare("UPDATE memories SET locked=?, updated_at=?, meta=? WHERE id=?")
        .run(locked ? 1 : 0, now, JSON.stringify(nextMeta), id);
      this.db
        .prepare("INSERT INTO memory_audit VALUES(?,?,?,?,?,?,?)")
        .run(randomUUID(), id, null, null, null, locked ? "user_lock" : "user_unlock", now);
      this.db.exec("COMMIT");
      return {
        ...existing,
        locked,
        updatedAt: now,
        meta: nextMeta,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async invalidate(
    id: string,
    expectedVersion?: number,
    meta?: { sessionId?: string; runId?: string; reason?: string; allowOverwriteLocked?: boolean },
  ): Promise<VersionedMemory> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM memories WHERE id=?").get(id) as Row | undefined;
      if (!row || row.superseded_by) {
        throw new Error("记忆不存在或已经作废");
      }
      if (expectedVersion !== undefined && row.version !== expectedVersion) {
        throw new Error("记忆版本已变化，请重新读取后重试");
      }
      if (row.locked === 1 && !meta?.allowOverwriteLocked) {
        throw new Error("该记忆已由用户锁定，禁止未授权作废");
      }
      const now = new Date().toISOString();
      const marker = `invalidated:${randomUUID()}`;
      this.db
        .prepare("UPDATE memories SET superseded_by=?, updated_at=?, version=version+1 WHERE id=?")
        .run(marker, now, id);
      this.db
        .prepare("INSERT INTO memory_audit VALUES(?,?,?,?,?,?,?)")
        .run(randomUUID(), id, id, meta?.sessionId ?? null, meta?.runId ?? null, "invalidate", now);
      this.db.exec("COMMIT");

      const updated = this.convert({
        ...row,
        superseded_by: marker,
        updated_at: now,
        version: row.version + 1,
      });
      this.notifyRetriever(updated, "delete");
      return updated;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async revert(recordId: string): Promise<MemoryRevertResult> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const targetRow = this.db.prepare("SELECT * FROM memories WHERE id=?").get(recordId) as Row | undefined;
      if (!targetRow) {
        throw new Error("记忆不存在");
      }
      const now = new Date().toISOString();

      // Case 1: Soft-invalidated record -> restore it directly
      if (targetRow.superseded_by && targetRow.superseded_by.startsWith("invalidated:")) {
        this.db
          .prepare("UPDATE memories SET superseded_by=NULL, updated_at=?, version=version+1 WHERE id=?")
          .run(now, recordId);
        this.db
          .prepare("INSERT INTO memory_audit VALUES(?,?,?,?,?,?,?)")
          .run(randomUUID(), recordId, recordId, null, null, "revert", now);
        this.db.exec("COMMIT");
        const restored = this.convert({
          ...targetRow,
          superseded_by: null,
          updated_at: now,
          version: targetRow.version + 1,
        });
        this.notifyRetriever(restored, "upsert");
        return { revertedId: recordId, restored };
      }

      // Case 2: Already superseded by a newer version -> reject middle-node revert
      if (targetRow.superseded_by !== null) {
        throw new Error("仅允许撤销当前活跃链头记忆，不可撤销历史中间版本");
      }

      // Case 3: Active chain head -> mark reverted and restore previous_id (if any)
      const auditRow = this.db
        .prepare(
          "SELECT previous_id FROM memory_audit WHERE record_id=? AND previous_id IS NOT NULL ORDER BY rowid DESC LIMIT 1",
        )
        .get(recordId) as { previous_id: string | null } | undefined;

      const revertMarker = `reverted:${randomUUID()}`;
      this.db
        .prepare("UPDATE memories SET superseded_by=?, updated_at=?, version=version+1 WHERE id=?")
        .run(revertMarker, now, recordId);

      let restored: VersionedMemory | null = null;
      const previousId = auditRow?.previous_id ?? null;
      if (previousId && previousId !== recordId) {
        const prevRow = this.db.prepare("SELECT * FROM memories WHERE id=?").get(previousId) as Row | undefined;
        if (prevRow && prevRow.superseded_by === recordId) {
          this.db
            .prepare("UPDATE memories SET superseded_by=NULL, updated_at=?, version=version+1 WHERE id=?")
            .run(now, previousId);
          restored = this.convert({
            ...prevRow,
            superseded_by: null,
            updated_at: now,
            version: prevRow.version + 1,
          });
        }
      }

      this.db
        .prepare("INSERT INTO memory_audit VALUES(?,?,?,?,?,?,?)")
        .run(randomUUID(), restored?.id ?? recordId, recordId, null, null, "revert", now);

      this.db.exec("COMMIT");
      const targetMem = this.convert(targetRow);
      this.notifyRetriever(targetMem, "delete");
      if (restored) this.notifyRetriever(restored, "upsert");
      return { revertedId: recordId, restored };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async clearScope(scopeKey: string, meta?: { sessionId?: string; runId?: string }): Promise<number> {
    if (!scopeKey || scopeKey.length > 256) {
      throw new Error("无效作用域");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const activeRows = this.db
        .prepare("SELECT * FROM memories WHERE scope_key=? AND superseded_by IS NULL")
        .all(scopeKey) as unknown as Row[];
      const activeCount = activeRows.length;
      this.db.prepare("DELETE FROM memories WHERE scope_key=?").run(scopeKey);
      this.db.prepare("DELETE FROM memory_pending_proposals WHERE scope_key=?").run(scopeKey);
      const now = new Date().toISOString();
      this.db
        .prepare("INSERT INTO memory_audit VALUES(?,?,?,?,?,?,?)")
        .run(
          randomUUID(),
          `scope:${scopeKey}`,
          null,
          meta?.sessionId ?? null,
          meta?.runId ?? null,
          "clear_scope",
          now,
        );
      this.db.exec("COMMIT");
      for (const row of activeRows) {
        this.notifyRetriever(this.convert(row), "delete");
      }
      return activeCount;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async forget(id: string): Promise<boolean> {
    const existing = await this.get(id);
    const changes = Number(this.db.prepare("DELETE FROM memories WHERE id=?").run(id).changes);
    if (changes > 0 && existing) {
      this.notifyRetriever(existing, "delete");
    }
    return changes > 0;
  }

  async decay(factor: number): Promise<number> {
    if (!Number.isFinite(factor) || factor < 0 || factor > 1) {
      throw new Error("无效衰减系数");
    }
    let count = 0;
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db.prepare("SELECT * FROM memories WHERE superseded_by IS NULL").all() as unknown as Row[];
      const updateStmt = this.db.prepare(
        "UPDATE memories SET confidence=?, updated_at=?, version=version+1 WHERE id=?",
      );
      for (const row of rows) {
        const record = this.convert(row);
        if (record.locked || isDecayExempt(record)) continue;
        const value = Math.max(this.opts.confidenceFloor, record.confidence * factor);
        if (value !== record.confidence) {
          updateStmt.run(value, now, record.id);
          count++;
        }
      }
      this.db.exec("COMMIT");
      return count;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * 24h 节流衰减与容量回收：
   * 1) 按 memory_meta('last_decay_at') 节流；
   * 2) 执行非豁免/非锁定记录衰减；
   * 3) 清理已过期记录（expires_at <= now）与孤立 >30 天 session:* 临时记忆；
   * 4) 按 maxPerScope 软上限淘汰 role:* / project:* 超限的普通非 persistent/非锁定记忆。
   */
  async maybeDecay(factor: number, minIntervalMs = 24 * 3600_000): Promise<number> {
    const metaRow = this.db
      .prepare("SELECT value FROM memory_meta WHERE key='last_decay_at'")
      .get() as { value: string } | undefined;
    if (metaRow?.value) {
      const elapsed = Date.now() - Date.parse(metaRow.value);
      if (Number.isFinite(elapsed) && elapsed < minIntervalMs) {
        return 0;
      }
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const sessionCutoffIso = new Date(nowMs - this.opts.sessionTtlDays * 86_400_000).toISOString();

    // Clean expired records and orphaned session:* records BEFORE decay refreshes updated_at
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("DELETE FROM memories WHERE expires_at IS NOT NULL AND expires_at <= ?")
        .run(nowIso);
      this.db
        .prepare("DELETE FROM memories WHERE scope_key LIKE 'session:%' AND updated_at < ?")
        .run(sessionCutoffIso);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    const decayedCount = await this.decay(factor);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Enforce per-scope soft cap on role:* and project:* for non-locked, non-persistent active records
      if (this.opts.maxPerScope > 0) {
        const scopes = this.db
          .prepare(
            `SELECT DISTINCT scope_key FROM memories
             WHERE superseded_by IS NULL AND (scope_key LIKE 'role:%' OR scope_key LIKE 'project:%')`,
          )
          .all() as Array<{ scope_key: string }>;

        const delStmt = this.db.prepare("DELETE FROM memories WHERE id=?");
        for (const { scope_key } of scopes) {
          const rows = this.db
            .prepare(
              `SELECT * FROM memories
               WHERE scope_key = ? AND superseded_by IS NULL AND locked = 0
               ORDER BY confidence ASC, updated_at ASC, id ASC`,
            )
            .all(scope_key) as unknown as Row[];
          const evictable = rows
            .map((row) => this.convert(row))
            .filter((rec) => !rec.tags.includes("persistent"));
          if (evictable.length > this.opts.maxPerScope) {
            const overflow = evictable.length - this.opts.maxPerScope;
            for (let i = 0; i < overflow; i++) {
              delStmt.run(evictable[i].id);
            }
          }
        }
      }

      this.db
        .prepare("INSERT OR REPLACE INTO memory_meta(key, value) VALUES('last_decay_at', ?)")
        .run(nowIso);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return decayedCount;
  }

  // ── Pending Proposals (Physically Isolated Queue) ──

  createPendingProposal(input: PendingMemoryProposalInput): PendingMemoryProposal {
    const scope = input.scopeKey || "global";
    const tags = input.tags ?? [];
    const confidence = input.confidence ?? 0.8;
    const trimmed = this.validateInputs(input.content, scope, tags, confidence);
    if (!input.sourceKind || typeof input.sourceKind !== "string") {
      throw new Error("待审提案来源类型无效");
    }
    const proposalId = `mp-${randomUUID()}`;
    const now = new Date().toISOString();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO memory_pending_proposals(
            proposal_id, scope_key, content, tags, confidence, target_record_id, target_expected_version,
            reason, source_kind, source_session, source_run, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          proposalId,
          scope,
          trimmed,
          JSON.stringify(tags),
          confidence,
          input.targetRecordId ?? null,
          input.targetExpectedVersion ?? null,
          input.reason ?? null,
          input.sourceKind,
          input.sourceSession ?? null,
          input.sourceRun ?? null,
          now,
        );
      this.db
        .prepare("INSERT INTO memory_audit VALUES(?,?,?,?,?,?,?)")
        .run(
          randomUUID(),
          proposalId,
          input.targetRecordId ?? null,
          input.sourceSession ?? null,
          input.sourceRun ?? null,
          "pending_create",
          now,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return {
      proposalId,
      scopeKey: scope,
      content: trimmed,
      tags: [...tags],
      confidence,
      ...(input.targetRecordId ? { targetRecordId: input.targetRecordId } : {}),
      ...(input.targetExpectedVersion !== undefined
        ? { targetExpectedVersion: input.targetExpectedVersion }
        : {}),
      ...(input.reason ? { reason: input.reason } : {}),
      sourceKind: input.sourceKind,
      ...(input.sourceSession ? { sourceSession: input.sourceSession } : {}),
      ...(input.sourceRun ? { sourceRun: input.sourceRun } : {}),
      createdAt: now,
    };
  }

  listPendingProposals(options: { scopeKey?: string; limit?: number } = {}): PendingMemoryProposal[] {
    const sql = options.scopeKey
      ? "SELECT * FROM memory_pending_proposals WHERE scope_key=? ORDER BY created_at DESC, rowid DESC"
      : "SELECT * FROM memory_pending_proposals ORDER BY created_at DESC, rowid DESC";
    const rows = (
      options.scopeKey ? this.db.prepare(sql).all(options.scopeKey) : this.db.prepare(sql).all()
    ) as unknown as PendingRow[];
    const sliced = options.limit !== undefined ? rows.slice(0, options.limit) : rows;
    return sliced.map((row) => this.convertPending(row));
  }

  approvePendingProposal(proposalId: string): VersionedMemory {
    const row = this.db
      .prepare("SELECT * FROM memory_pending_proposals WHERE proposal_id=?")
      .get(proposalId) as PendingRow | undefined;
    if (!row) {
      throw new Error("待审记忆提案不存在");
    }
    const proposal = this.convertPending(row);

    let targetVersion: number | undefined;
    let supersedeId: string | undefined;
    if (proposal.targetRecordId) {
      const target = this.db
        .prepare("SELECT * FROM memories WHERE id=?")
        .get(proposal.targetRecordId) as Row | undefined;
      if (target && !target.superseded_by && target.scope_key === proposal.scopeKey) {
        supersedeId = target.id;
        targetVersion = target.version;
      }
    }

    const created = this.propose({
      content: proposal.content,
      scopeKey: proposal.scopeKey,
      tags: proposal.tags,
      confidence: 1,
      origin: "user",
      sessionId: proposal.sourceSession ?? "user-approval",
      runId: proposal.sourceRun ?? proposal.proposalId,
      ...(supersedeId ? { recordId: supersedeId, expectedVersion: targetVersion } : {}),
      auditKind: "pending_approve",
      allowOverwriteLocked: true,
      skipDedupe: true,
    });

    this.db.prepare("DELETE FROM memory_pending_proposals WHERE proposal_id=?").run(proposalId);
    return created;
  }

  rejectPendingProposal(proposalId: string): boolean {
    const row = this.db
      .prepare("SELECT * FROM memory_pending_proposals WHERE proposal_id=?")
      .get(proposalId) as PendingRow | undefined;
    if (!row) return false;
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM memory_pending_proposals WHERE proposal_id=?").run(proposalId);
      this.db
        .prepare("INSERT INTO memory_audit VALUES(?,?,?,?,?,?,?)")
        .run(
          randomUUID(),
          proposalId,
          row.target_record_id ?? null,
          row.source_session ?? null,
          row.source_run ?? null,
          "pending_reject",
          now,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return true;
  }

  formatForPrompt(results: ScoredMemory[], section: "experience" | "entity" | "insights"): string {
    const title = section === "experience" ? "相关经验" : section === "entity" ? "实体认知" : "洞察";
    const lines: string[] = [`## ${title}`, ""];
    for (const { record } of results) {
      const parsed: MemoryContent | null = parseMemoryContent(record);
      if (section === "entity" && parsed?.type === "entity") {
        const attrs = Object.entries(parsed.attributes)
          .map(([k, v]) => `${k}: ${v}`)
          .join("; ");
        lines.push(`- **${parsed.entityName}**（${parsed.entityType}）${attrs ? " — " + attrs : ""}`);
      } else if (section === "experience" && parsed?.type === "episodic") {
        lines.push(`- [${parsed.taskType}/${parsed.outcome}] ${parsed.taskDescription}`);
        for (const l of parsed.lessons) lines.push(`  - 教训: ${l}`);
      } else {
        lines.push(`- ${record.content}`);
      }
    }
    lines.push("");
    return lines.join("\n");
  }

  close(): void {
    this.db.close();
  }
}
