/**
 * log-query.ts — Pure-Node streaming multi-file & multi-ZIP log search and aggregation engine.
 *
 * Supports scanning plain text logs, single-member .gz logs, and multi-entry .zip archives
 * without Shell/Python, unpacking to disk, or modifying original files.
 */

import { createReadStream } from "node:fs";
import { lstat, open as fsOpen } from "node:fs/promises";
import { basename } from "node:path";
import { createGunzip } from "node:zlib";
import {
  DEFAULT_ARCHIVE_SCAN_MAX_BYTES,
  HARD_ARCHIVE_SCAN_MAX_BYTES,
  isGzipPath,
  isZipPath,
  streamByteStreamLines,
  visitZipEntries,
  type ArchiveEncoding,
} from "./archive-ops.js";

export const DEFAULT_LOG_QUERY_TIMEOUT_MS = 15_000;
export const HARD_LOG_QUERY_TIMEOUT_MS = 60_000;
export const DEFAULT_LOG_QUERY_MAX_MATCHES = 50;
export const HARD_LOG_QUERY_MAX_MATCHES = 200;
export const DEFAULT_LOG_QUERY_TOP_N = 20;
export const HARD_LOG_QUERY_TOP_N = 200;
export const MAX_REGEX_LENGTH = 512;
export const MAX_TRACKED_GROUPS = 5000;
export const MAX_CONTEXT_LINES = 5;
export const MAX_MATCH_LINE_CHARS = 1200;

export interface LogQueryTimeRange {
  from?: string;
  to?: string;
}

export interface LogQueryOptions {
  /** Optional glob filter applied to ZIP entry paths or file basenames (e.g. "*.log", "logs/*.txt"). */
  entryGlob?: string;
  /** Optional substring or regular expression to match lines. */
  pattern?: string;
  /** Interpret `pattern` as a JavaScript regular expression (default false: literal match). */
  regex?: boolean;
  /** Case-insensitive matching for `pattern` and `groupByRegex` (default false). */
  caseInsensitive?: boolean;
  /** Optional regex to aggregate matched lines by capture group (e.g. `request_id=([A-Za-z0-9_-]+)`). */
  groupByRegex?: string;
  /** 1-based capture group index for `groupByRegex` (default 1; falls back to full match 0). */
  groupIndex?: number;
  /** Optional ISO / YYYY-MM-DD HH:MM:SS timestamp window filter. */
  timeRange?: LogQueryTimeRange;
  /** Context lines (0..5) before and after each collected match sample. */
  contextLines?: number;
  /** Top N aggregated groups to return sorted by hit count descending (default 20, max 200). */
  topN?: number;
  /** Maximum sample matches to return (default 50, max 200). Total counts & groups still aggregate all scanned lines. */
  maxMatches?: number;
  /** Maximum total decompressed/read bytes to scan across all inputs (default 64 MiB, hard max 128 MiB). */
  maxScanBytes?: number;
  /** Wall-clock scan budget in ms (default 15s, hard max 60s). */
  timeoutMs?: number;
  /** Text encoding override (default "auto"). */
  encoding?: ArchiveEncoding;
  /** Reject symlinked input files when true. */
  noFollow?: boolean;
  /** Optional display labels mapped by resolved input path (used by Studio task_inputs). */
  displayLabels?: ReadonlyMap<string, string>;
  signal?: AbortSignal;
}

export interface LogQueryMatch {
  source: string;
  entry?: string;
  line: number;
  timestamp?: string;
  groupKey?: string;
  text: string;
  before?: string[];
  after?: string[];
}

export interface LogQueryGroupSummary {
  key: string;
  count: number;
  firstTimestamp?: string;
  lastTimestamp?: string;
  firstLocation: { source: string; entry?: string; line: number };
  samples: Array<{ source: string; entry?: string; line: number; text: string }>;
}

export interface LogQuerySourceSummary {
  source: string;
  entriesScanned: number;
  linesScanned: number;
  bytesScanned: number;
  matches: number;
  skippedEntries: number;
}

export interface LogQueryResult {
  sources: LogQuerySourceSummary[];
  totalLinesScanned: number;
  totalBytesScanned: number;
  totalMatches: number;
  matches: LogQueryMatch[];
  groups?: LogQueryGroupSummary[];
  distinctGroups?: number;
  groupsCapped?: boolean;
  truncated: boolean;
  truncatedReason?: string;
  durationMs: number;
}

// Guard against obvious catastrophic backtracking nested quantifiers before executing RegExp.
const NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*?{]/;
const TIMESTAMP_RE = /\b(\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?)\b/;

export function compileSafeRegex(pattern: string, flags: string, label: string): RegExp {
  if (typeof pattern !== "string" || !pattern) {
    throw new Error(`${label} 不能为空`);
  }
  if (pattern.length > MAX_REGEX_LENGTH) {
    throw new Error(`${label} 长度超过安全上限（最多 ${MAX_REGEX_LENGTH} 字符）`);
  }
  if (NESTED_QUANTIFIER_RE.test(pattern)) {
    throw new Error(`${label} 包含可能导致回溯风暴的嵌套量词，请简化正则`);
  }
  try {
    return new RegExp(pattern, flags);
  } catch (error) {
    throw new Error(`${label} 正则语法无效：${error instanceof Error ? error.message : String(error)}`);
  }
}

export function compileSimpleGlob(glob: string): RegExp {
  const trimmed = glob.trim();
  if (!trimmed || trimmed.length > 256) {
    throw new Error("entryGlob 参数无效或过长");
  }
  let out = "^";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "*") {
      if (trimmed[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out, "i");
}

function parseTimestampMs(raw: string): number | null {
  const normalized = raw.trim().replace(/\//g, "-").replace(" ", "T");
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

export function extractLineTimestamp(line: string): { raw: string; ms: number } | null {
  const match = TIMESTAMP_RE.exec(line);
  if (!match?.[1]) return null;
  const ms = parseTimestampMs(match[1]);
  if (ms === null) return null;
  return { raw: match[1], ms };
}

function clampText(text: string): string {
  return text.length > MAX_MATCH_LINE_CHARS ? `${text.slice(0, MAX_MATCH_LINE_CHARS)}…` : text;
}

export async function queryLogs(paths: string[], options: LogQueryOptions = {}): Promise<LogQueryResult> {
  const startedAt = Date.now();
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error("请至少提供一个日志文件或归档路径");
  }
  if (paths.length > 50) {
    throw new Error("单次 log_query 最多支持 50 个输入路径");
  }
  if (options.signal?.aborted) {
    throw new Error("日志检索已取消");
  }

  const caseInsensitive = options.caseInsensitive === true;
  const flags = caseInsensitive ? "i" : "";
  const patternRegex = options.pattern !== undefined && options.pattern !== ""
    ? (options.regex ? compileSafeRegex(options.pattern, flags, "pattern") : undefined)
    : undefined;
  const literalNeedle = options.pattern !== undefined && options.pattern !== "" && !options.regex
    ? (caseInsensitive ? options.pattern.toLowerCase() : options.pattern)
    : undefined;
  const groupRegex = options.groupByRegex !== undefined && options.groupByRegex !== ""
    ? compileSafeRegex(options.groupByRegex, flags, "groupByRegex")
    : undefined;
  const groupIndex = options.groupIndex !== undefined && Number.isSafeInteger(options.groupIndex) && options.groupIndex >= 0
    ? options.groupIndex
    : 1;
  const entryGlobRe = options.entryGlob ? compileSimpleGlob(options.entryGlob) : undefined;

  let fromMs: number | undefined;
  let toMs: number | undefined;
  if (options.timeRange?.from) {
    const parsed = parseTimestampMs(options.timeRange.from);
    if (parsed === null) throw new Error(`无效的 timeRange.from 时间格式：${options.timeRange.from}`);
    fromMs = parsed;
  }
  if (options.timeRange?.to) {
    const parsed = parseTimestampMs(options.timeRange.to);
    if (parsed === null) throw new Error(`无效的 timeRange.to 时间格式：${options.timeRange.to}`);
    toMs = parsed;
  }
  if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
    throw new Error("timeRange.from 不能晚于 timeRange.to");
  }

  const contextLines = Math.max(0, Math.min(Math.floor(options.contextLines ?? 0), MAX_CONTEXT_LINES));
  const maxMatches = Math.max(1, Math.min(Math.floor(options.maxMatches ?? DEFAULT_LOG_QUERY_MAX_MATCHES), HARD_LOG_QUERY_MAX_MATCHES));
  const topN = Math.max(1, Math.min(Math.floor(options.topN ?? DEFAULT_LOG_QUERY_TOP_N), HARD_LOG_QUERY_TOP_N));
  const maxScanBytes = Math.max(64 * 1024, Math.min(options.maxScanBytes ?? DEFAULT_ARCHIVE_SCAN_MAX_BYTES, HARD_ARCHIVE_SCAN_MAX_BYTES));
  const timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? DEFAULT_LOG_QUERY_TIMEOUT_MS, HARD_LOG_QUERY_TIMEOUT_MS));
  const deadlineMs = startedAt + timeoutMs;

  const sources: LogQuerySourceSummary[] = [];
  const matches: LogQueryMatch[] = [];
  const groups = new Map<string, {
    key: string;
    count: number;
    firstTimestamp?: string;
    firstMs?: number;
    lastTimestamp?: string;
    lastMs?: number;
    firstLocation: { source: string; entry?: string; line: number };
    samples: Array<{ source: string; entry?: string; line: number; text: string }>;
  }>();
  let groupsCapped = false;
  let totalLinesScanned = 0;
  let totalBytesScanned = 0;
  let totalMatches = 0;
  let truncated = false;
  let truncatedReason: string | undefined;

  const matchesLine = (text: string): boolean => {
    if (patternRegex) return patternRegex.test(text);
    if (literalNeedle !== undefined) {
      return (caseInsensitive ? text.toLowerCase() : text).includes(literalNeedle);
    }
    return true;
  };

  const scanStream = async (
    stream: NodeJS.ReadableStream,
    sourceLabel: string,
    sourceSummary: LogQuerySourceSummary,
    entryName?: string,
    compressedSize?: number,
  ): Promise<boolean> => {
    const remainingBytes = maxScanBytes - totalBytesScanned;
    if (remainingBytes <= 0) {
      truncated = true;
      truncatedReason = "scan_byte_limit";
      return false;
    }
    if (Date.now() > deadlineMs) {
      truncated = true;
      truncatedReason = "timeout";
      return false;
    }

    const beforeRing: string[] = [];
    const pendingAfter: Array<{ match: LogQueryMatch; remaining: number }> = [];

    const streamRes = await streamByteStreamLines(
      stream,
      {
        encoding: options.encoding,
        maxScanBytes: remainingBytes,
        compressedSize,
        signal: options.signal,
        deadlineMs,
        allowBinarySkip: true,
      },
      line => {
        const clamped = clampText(line.text);
        for (let i = pendingAfter.length - 1; i >= 0; i--) {
          const tracker = pendingAfter[i]!;
          tracker.match.after = [...(tracker.match.after ?? []), clamped];
          tracker.remaining -= 1;
          if (tracker.remaining <= 0) pendingAfter.splice(i, 1);
        }

        const isPatternHit = matchesLine(line.text);
        let groupKey: string | undefined;
        let isHit = isPatternHit;

        if (isHit && groupRegex) {
          const gm = groupRegex.exec(line.text);
          if (gm) {
            const candidate = gm[groupIndex] ?? gm[0];
            if (candidate !== undefined && candidate !== "") {
              groupKey = candidate.slice(0, 256);
            } else if (!patternRegex && literalNeedle === undefined) {
              isHit = false;
            }
          } else if (!patternRegex && literalNeedle === undefined) {
            // When pattern is omitted and groupByRegex is set, only lines matching groupByRegex count.
            isHit = false;
          }
        }

        let extractedTs: { raw: string; ms: number } | null = null;
        if (isHit && (fromMs !== undefined || toMs !== undefined || groupKey !== undefined || matches.length < maxMatches)) {
          extractedTs = extractLineTimestamp(line.text);
        }
        if (isHit && (fromMs !== undefined || toMs !== undefined)) {
          if (!extractedTs) {
            isHit = false;
          } else if ((fromMs !== undefined && extractedTs.ms < fromMs) || (toMs !== undefined && extractedTs.ms > toMs)) {
            isHit = false;
          }
        }

        if (isHit) {
          totalMatches += 1;
          sourceSummary.matches += 1;

          if (groupKey !== undefined) {
            let bucket = groups.get(groupKey);
            if (!bucket) {
              if (groups.size < MAX_TRACKED_GROUPS) {
                bucket = {
                  key: groupKey,
                  count: 0,
                  firstLocation: { source: sourceLabel, ...(entryName ? { entry: entryName } : {}), line: line.lineNumber },
                  samples: [],
                };
                groups.set(groupKey, bucket);
              } else {
                groupsCapped = true;
              }
            }
            if (bucket) {
              bucket.count += 1;
              if (extractedTs) {
                if (bucket.firstMs === undefined || extractedTs.ms < bucket.firstMs) {
                  bucket.firstMs = extractedTs.ms;
                  bucket.firstTimestamp = extractedTs.raw;
                }
                if (bucket.lastMs === undefined || extractedTs.ms > bucket.lastMs) {
                  bucket.lastMs = extractedTs.ms;
                  bucket.lastTimestamp = extractedTs.raw;
                }
              }
              if (bucket.samples.length < 2) {
                bucket.samples.push({
                  source: sourceLabel,
                  ...(entryName ? { entry: entryName } : {}),
                  line: line.lineNumber,
                  text: clamped,
                });
              }
            }
          }

          if (matches.length < maxMatches) {
            const matchObj: LogQueryMatch = {
              source: sourceLabel,
              ...(entryName ? { entry: entryName } : {}),
              line: line.lineNumber,
              ...(extractedTs ? { timestamp: extractedTs.raw } : {}),
              ...(groupKey !== undefined ? { groupKey } : {}),
              text: clamped,
              ...(contextLines > 0 && beforeRing.length > 0 ? { before: [...beforeRing] } : {}),
            };
            matches.push(matchObj);
            if (contextLines > 0) {
              pendingAfter.push({ match: matchObj, remaining: contextLines });
            }
          }
        }

        if (contextLines > 0) {
          beforeRing.push(clamped);
          if (beforeRing.length > contextLines) beforeRing.shift();
        }
        return true;
      },
    );

    if (streamRes.truncatedReason === "binary_content") {
      sourceSummary.skippedEntries += 1;
      return true;
    }

    sourceSummary.entriesScanned += 1;
    sourceSummary.linesScanned += streamRes.totalLines;
    sourceSummary.bytesScanned += streamRes.bytesScanned;
    totalLinesScanned += streamRes.totalLines;
    totalBytesScanned += streamRes.bytesScanned;

    if (streamRes.truncated) {
      truncated = true;
      truncatedReason = streamRes.truncatedReason ?? "scan_byte_limit";
      return false;
    }
    return true;
  };

  for (const rawPath of paths) {
    if (options.signal?.aborted) throw new Error("日志检索已取消");
    if (truncated) break;

    const info = await lstat(rawPath);
    if (options.noFollow && info.isSymbolicLink()) {
      throw new Error(`不允许通过符号链接读取日志：${rawPath}`);
    }
    let isRegular = info.isFile();
    let fileSize = info.size;
    if (info.isSymbolicLink()) {
      const handle = await fsOpen(rawPath, "r");
      try {
        const targetInfo = await handle.stat();
        isRegular = targetInfo.isFile();
        fileSize = targetInfo.size;
      } finally {
        await handle.close();
      }
    }
    if (!isRegular) {
      throw new Error(`日志路径不是普通文件：${rawPath}`);
    }

    const sourceLabel = options.displayLabels?.get(rawPath) ?? rawPath;
    const sourceSummary: LogQuerySourceSummary = {
      source: sourceLabel,
      entriesScanned: 0,
      linesScanned: 0,
      bytesScanned: 0,
      matches: 0,
      skippedEntries: 0,
    };
    sources.push(sourceSummary);

    if (isZipPath(rawPath)) {
      await visitZipEntries(
        rawPath,
        { signal: options.signal, noFollow: options.noFollow },
        async (entry, openStream) => {
          if (entryGlobRe && !entryGlobRe.test(entry.path) && !entryGlobRe.test(basename(entry.path))) {
            sourceSummary.skippedEntries += 1;
            return true;
          }
          const stream = await openStream();
          return scanStream(stream, sourceLabel, sourceSummary, entry.path, entry.compressedSize);
        },
      );
    } else if (isGzipPath(rawPath)) {
      const innerName = basename(rawPath).replace(/\.gz$/i, "") || basename(rawPath);
      if (entryGlobRe && !entryGlobRe.test(innerName) && !entryGlobRe.test(basename(rawPath))) {
        sourceSummary.skippedEntries += 1;
        continue;
      }
      const rawStream = createReadStream(rawPath);
      const gunzip = createGunzip();
      rawStream.on("error", err => gunzip.destroy(err));
      rawStream.pipe(gunzip);
      await scanStream(gunzip, sourceLabel, sourceSummary, innerName, fileSize);
    } else {
      if (entryGlobRe && !entryGlobRe.test(basename(rawPath))) {
        sourceSummary.skippedEntries += 1;
        continue;
      }
      const rawStream = createReadStream(rawPath);
      await scanStream(rawStream, sourceLabel, sourceSummary);
    }
  }

  let groupSummaries: LogQueryGroupSummary[] | undefined;
  if (groupRegex) {
    groupSummaries = [...groups.values()]
      .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
      .slice(0, topN)
      .map(bucket => ({
        key: bucket.key,
        count: bucket.count,
        ...(bucket.firstTimestamp ? { firstTimestamp: bucket.firstTimestamp } : {}),
        ...(bucket.lastTimestamp ? { lastTimestamp: bucket.lastTimestamp } : {}),
        firstLocation: bucket.firstLocation,
        samples: bucket.samples,
      }));
  }

  return {
    sources,
    totalLinesScanned,
    totalBytesScanned,
    totalMatches,
    matches,
    ...(groupSummaries !== undefined ? {
      groups: groupSummaries,
      distinctGroups: groups.size,
      groupsCapped,
    } : {}),
    truncated,
    ...(truncatedReason ? { truncatedReason } : {}),
    durationMs: Date.now() - startedAt,
  };
}
