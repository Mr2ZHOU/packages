/**
 * FileMemoryEngine — 单 JSON 文件后端（agent-memory-impl design 决策 1、2）。
 *
 * 文件布局（缺省 ~/.zero/memory.json，构造参数可覆盖）：
 * {
 *   "version": 1,
 *   "lastDecayAt": "ISO 时间戳",       // maybeDecay 节流
 *   "records": [ MemoryRecord + { supersededBy? } ]
 * }
 *
 * 原子写：先写 <file>.tmp 再 rename（同目录原子操作）。
 * 损坏文件 fail-fast：JSON 解析失败显式报错，不静默清空（防数据无声丢失）。
 *
 * 检索（design 决策 3）：内存混合评分
 *   score = wKw·kw + wRecency·recency + wConfidence·confidence
 *   kw       content 子串命中 = 1.0；tag 精确命中 = 0.9；均不中 → 不返回
 *   recency  exp(-ageDays / 30)
 *   权重构造可调；scorer 注入点与内置评分取 max 融合（matchReason=custom）。
 *
 * 衰减（design 决策 4）：confidence ×= factor，floor 0.05；
 *   entity 豁免（编码 type=entity 或 tags 含 persistent）；
 *   touchOnRead（默认开）：search 命中 +0.05（cap 1.0）。
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import type {
  MemoryEngine,
  MemoryQueryInput,
  MemoryRecord,
  MemoryWriteOptions,
  ScoredMemory,
} from "./engine-contract.js";
import { parseMemoryContent, type MemoryContent } from "./content.js";

/** 实现层内部记录：MemoryRecord + supersededBy 标记（非契约字段）；存储层可变 */
interface StoredRecord {
  id: string;
  content: string;
  tags: string[];
  confidence: number;
  createdAt: string;
  updatedAt: string;
  scopeKey: string;
  supersededBy?: string;
}

interface MemoryFile {
  version: 1;
  lastDecayAt?: string;
  records: StoredRecord[];
}

/** 自定义评分函数：返回 null 表示不命中（不参与融合） */
export type MemoryScorer = (query: MemoryQueryInput, record: MemoryRecord) => number | null;

export interface FileMemoryEngineOptions {
  /** 存储文件路径；默认 ~/.zero/memory.json */
  filePath?: string;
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
  /** 自定义评分注入（vector 等），与内置评分取 max 融合 */
  scorer?: MemoryScorer;
}

const DEFAULTS = {
  weightKeyword: 0.5,
  weightRecency: 0.2,
  weightConfidence: 0.3,
  recencyDays: 30,
  touchOnRead: 0.05,
  confidenceFloor: 0.05,
} as const;

const TOUCH_MATCH_REASONS = new Set(["keyword", "custom"]);

function emptyFile(): MemoryFile {
  return { version: 1, records: [] };
}

export class FileMemoryEngine implements MemoryEngine {
  readonly filePath: string;
  private readonly opts: Required<Omit<FileMemoryEngineOptions, "filePath" | "scorer">> & {
    scorer?: MemoryScorer;
  };
  private file: MemoryFile = emptyFile();
  private loaded = false;

  constructor(options: FileMemoryEngineOptions = {}) {
    this.filePath = options.filePath ?? join(homedir(), ".zero", "memory.json");
    this.opts = {
      weightKeyword: options.weightKeyword ?? DEFAULTS.weightKeyword,
      weightRecency: options.weightRecency ?? DEFAULTS.weightRecency,
      weightConfidence: options.weightConfidence ?? DEFAULTS.weightConfidence,
      recencyDays: options.recencyDays ?? DEFAULTS.recencyDays,
      touchOnRead: options.touchOnRead === undefined ? DEFAULTS.touchOnRead : options.touchOnRead,
      confidenceFloor: options.confidenceFloor ?? DEFAULTS.confidenceFloor,
      scorer: options.scorer,
    };
  }

  // ── 持久化 ──

  private async load(): Promise<MemoryFile> {
    if (this.loaded) return this.file;
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.file = emptyFile();
        this.loaded = true;
        return this.file;
      }
      throw err;
    }
    // fail-fast：损坏文件显式报错，不静默清空
    const parsed = JSON.parse(raw) as MemoryFile;
    if (!parsed || !Array.isArray(parsed.records)) {
      throw new Error(`FileMemoryEngine: malformed memory file ${this.filePath}`);
    }
    this.file = parsed;
    this.loaded = true;
    return this.file;
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + ".tmp." + process.pid;
    await writeFile(tmp, JSON.stringify(this.file, null, 2), "utf8");
    await rename(tmp, this.filePath);
  }

  // ── MemoryEngine ──

  async write(content: string, options: MemoryWriteOptions = {}): Promise<MemoryRecord> {
    const f = await this.load();
    const now = new Date().toISOString();
    const record: StoredRecord = {
      id: "m-" + randomUUID(),
      content,
      tags: options.tags ? [...options.tags] : [],
      confidence: options.confidence ?? 1,
      createdAt: now,
      updatedAt: now,
      scopeKey: options.scopeKey ?? "global",
    };
    if (options.supersedeId) {
      const old = f.records.find((r) => r.id === options.supersedeId);
      if (!old) throw new Error(`FileMemoryEngine: supersedeId not found: ${options.supersedeId}`);
      old.supersededBy = record.id;
      old.updatedAt = now;
    }
    f.records.push(record);
    await this.persist();
    return { ...record };
  }

  async search(query: MemoryQueryInput): Promise<ScoredMemory[]> {
    const f = await this.load();
    const now = Date.now();
    const text = query.text.trim();
    const results: Array<{ scored: ScoredMemory; index: number }> = [];

    for (let i = 0; i < f.records.length; i++) {
      const r = f.records[i];
      if (r.supersededBy) continue;
      if (query.scopeKey !== undefined && r.scopeKey !== query.scopeKey) continue;
      if (query.minConfidence !== undefined && r.confidence < query.minConfidence) continue;

      // kw：content 子串 1.0 / tag 精确 0.9 / 均不中 → 不返回
      let kw: number | null = null;
      let reason = "keyword";
      if (text.length > 0 && r.content.includes(text)) {
        kw = 1.0;
      } else if (text.length > 0 && r.tags.includes(text)) {
        kw = 0.9;
      }
      // tags 过滤（OR 匹配）
      if (query.tags && query.tags.length > 0 && !query.tags.some((t) => r.tags.includes(t))) continue;

      // 自定义 scorer 融合（取 max）
      let custom: number | null = null;
      if (this.opts.scorer) {
        const s = this.opts.scorer(query, { ...r });
        if (s !== null && s > 0) custom = s;
      }
      if (kw === null && custom === null) continue;

      const ageDays = Math.max(0, (now - new Date(r.createdAt).getTime()) / 86_400_000);
      const recency = Math.exp(-ageDays / this.opts.recencyDays);
      const score =
        this.opts.weightKeyword * (kw ?? 0) +
        this.opts.weightRecency * recency +
        this.opts.weightConfidence * r.confidence;
      // matchReason 与 fused 的 max 语义一致：custom 赢则标 custom
      if (custom !== null && custom > score) reason = "custom";
      const fused = Math.max(score, custom ?? 0);
      results.push({ scored: { record: { ...r }, score: Math.min(1, fused), matchReason: reason }, index: i });
    }

    results.sort((a, b) => b.scored.score - a.scored.score);
    const limited = query.limit !== undefined ? results.slice(0, query.limit) : results;

    // touchOnRead：命中强化（design 决策 4）
    const touch = this.opts.touchOnRead;
    if (touch && touch > 0) {
      let dirty = false;
      for (const item of limited) {
        if (!TOUCH_MATCH_REASONS.has(item.scored.matchReason)) continue;
        const r = f.records[item.index];
        const next = Math.min(1, r.confidence + touch);
        if (next !== r.confidence) {
          r.confidence = next;
          r.updatedAt = new Date().toISOString();
          dirty = true;
        }
        item.scored = { ...item.scored, record: { ...r } };
      }
      if (dirty) await this.persist();
    }
    return limited.map((x) => x.scored);
  }

  async get(id: string): Promise<MemoryRecord | null> {
    const f = await this.load();
    const r = f.records.find((x) => x.id === id);
    return r ? { ...r } : null;
  }

  async list(options: { scopeKey?: string; limit?: number } = {}): Promise<MemoryRecord[]> {
    const f = await this.load();
    let out = f.records.filter((r) => options.scopeKey === undefined || r.scopeKey === options.scopeKey);
    if (options.limit !== undefined) out = out.slice(0, options.limit);
    return out.map((r) => ({ ...r }));
  }

  async correct(id: string, correction: string): Promise<MemoryRecord> {
    const f = await this.load();
    const old = f.records.find((x) => x.id === id);
    if (!old) throw new Error(`FileMemoryEngine: correct target not found: ${id}`);
    const now = new Date().toISOString();
    const record: StoredRecord = {
      id: "m-" + randomUUID(),
      content: correction,
      tags: [...old.tags],
      confidence: 1,
      createdAt: now,
      updatedAt: now,
      scopeKey: old.scopeKey,
    };
    old.supersededBy = record.id;
    old.confidence = Math.max(this.opts.confidenceFloor, old.confidence * 0.5);
    old.updatedAt = now;
    f.records.push(record);
    await this.persist();
    return { ...record };
  }

  async forget(id: string): Promise<boolean> {
    const f = await this.load();
    const idx = f.records.findIndex((x) => x.id === id);
    if (idx < 0) return false;
    f.records.splice(idx, 1);
    await this.persist();
    return true;
  }

  async decay(factor: number): Promise<number> {
    const f = await this.load();
    const now = new Date().toISOString();
    let count = 0;
    for (const r of f.records) {
      if (isDecayExempt(r)) continue;
      const next = Math.max(this.opts.confidenceFloor, r.confidence * factor);
      if (next !== r.confidence) {
        r.confidence = next;
        r.updatedAt = now;
        count++;
      }
    }
    if (count > 0) {
      f.lastDecayAt = now;
      await this.persist();
    }
    return count;
  }

  /** maybeDecay：距上次衰减 >24h 才真执行（design 决策 4；宿主启动时顺手调一次） */
  async maybeDecay(factor: number, minIntervalMs = 24 * 3600_000): Promise<number> {
    const f = await this.load();
    if (f.lastDecayAt) {
      const elapsed = Date.now() - new Date(f.lastDecayAt).getTime();
      if (elapsed < minIntervalMs) return 0;
    }
    return this.decay(factor);
  }

  formatForPrompt(results: ScoredMemory[], section: "experience" | "entity" | "insights"): string {
    const title = section === "experience" ? "相关经验" : section === "entity" ? "实体认知" : "洞察";
    const lines: string[] = [`## ${title}`, ""];
    for (const { record } of results) {
      const parsed: MemoryContent | null = parseMemoryContent(record);
      if (section === "entity" && parsed?.type === "entity") {
        const attrs = Object.entries(parsed.attributes).map(([k, v]) => `${k}: ${v}`).join("; ");
        lines.push(`- **${parsed.entityName}**（${parsed.entityType}）${attrs ? " — " + attrs : ""}`);
      } else if (section === "experience" && parsed?.type === "episodic") {
        lines.push(`- [${parsed.taskType}/${parsed.outcome}] ${parsed.taskDescription}`);
        for (const l of parsed.lessons) lines.push(`  - 教训: ${l}`);
      } else {
        // 裸文本 / 编码不匹配 → insights 降级渲染
        lines.push(`- ${record.content}`);
      }
    }
    lines.push("");
    return lines.join("\n");
  }
}

/** entity 豁免判定：编码 type=entity 或 tags 含 persistent（design 决策 4） */
export function isDecayExempt(record: MemoryRecord): boolean {
  if (record.tags.includes("persistent")) return true;
  const parsed = parseMemoryContent(record);
  return parsed?.type === "entity";
}
