/**
 * file-ops.ts — 
 *
 *  agent-tools/tools/file.ts IDE FileService  Agent Tool 
 *  Tool 
 */

import { readFile, writeFile, mkdir, readdir, stat, lstat } from "node:fs/promises";
import { existsSync, createReadStream, openSync, readSync, closeSync } from "node:fs";
import readline from "node:readline";
import path from "node:path";

const MAX_READ = 64000;

// ── Types ──

export interface ReadFileOptions {
  offset?: number;
  limit?: number;
  encoding?: "auto" | "utf-8" | "gbk" | "latin1" | "utf-16le";
}

export interface ReadFileResult {
  content: string;
  size: number;
  lines: number;
  encoding: string;
  truncated: boolean;
  /** Total lines in the file (for pagination) */
  totalLines?: number;
  /** Whether more lines are available beyond this chunk */
  hasMore?: boolean;
  /** Next offset to use for continuation (null if no more) */
  nextOffset?: number | null;
  /** The offset used for this read */
  offset?: number;
  /** The limit used for this read (0 = no limit) */
  limit?: number;
}

export interface WriteFileResult {
  path: string;
  bytes: number;
}

export interface EditFileOptions {
  oldString: string;
  newString: string;
  replaceAll?: boolean;
  createIfMissing?: boolean;
}

export interface EditFileResult {
  path: string;
  replacements: number;
  created?: boolean;
}

export interface DirEntry {
  name: string;
  type: string;
  size?: number;
  modifiedTime?: string;
  isSymlink?: boolean;
  permissions?: string;
}

export interface ListDirResult {
  path: string;
  entries: DirEntry[];
}

// ──  ──

export interface MakeDirectoryResult {
  path: string;
  created: boolean;
}

export interface DiffResult {
  path: string;
  additions: number;
  deletions: number;
  diff: string;
}

/** 结构化行级 diff 中的单行（用于前端高亮渲染） */
export interface DiffLine {
  type: "context" | "add" | "delete";
  text: string;
  /** 1-based 原始行号（add 行为插入位置对应的原始行号，可能为空） */
  oldLine?: number;
  /** 1-based 修改后行号（delete 行为删除位置对应的修改后行号，可能为空） */
  newLine?: number;
}

/** 结构化行级 diff 的一个 hunk（一段连续改动，含上下文） */
export interface DiffHunk {
  /** 1-based 原始起始行号 */
  oldStart: number;
  oldCount: number;
  /** 1-based 修改后起始行号 */
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

/** 结构化行级 diff 结果（不依赖 git，纯字符串比对） */
export interface LineDiff {
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

// ── Core file operations ──

/**
 * Read file content with encoding detection, line range, and truncation.
 */
export async function readFileContent(
  filePath: string,
  opts: ReadFileOptions = {},
): Promise<ReadFileResult> {
  const offset = opts.offset || 1;
  const limit = opts.limit || 0;
  const encodingMode = opts.encoding || "auto";

  const statInfo = await stat(filePath);

  let usedEncoding: string;
  if (encodingMode === "auto") {
    usedEncoding = detectEncodingFromHeader(filePath);
  } else {
    usedEncoding = encodingMode;
  }

  // For GBK (not natively streamable without iconv-lite), fall back to full read
  if (usedEncoding === "gbk") {
    const rawBuf = await readFile(filePath);
    const raw = decodeBuffer(rawBuf, "gbk");
    let content: string;
    if (offset > 1 || limit) {
      const allLines = raw.split("\n");
      const start = Math.max(0, offset - 1);
      const end = limit ? start + limit : allLines.length;
      content = allLines.slice(start, end).join("\n");
    } else {
      content = raw;
    }
    if (content.length > MAX_READ) {
      content = content.slice(0, MAX_READ) + "\n... [truncated]";
    }
    const totalAllLines = raw.split("\n").length;
    const linesRead = offset > 1 || limit ? Math.min(limit || totalAllLines - offset + 1, totalAllLines - offset + 1) : totalAllLines;
    const hasMore = offset + linesRead - 1 < totalAllLines;
    return {
      content,
      size: rawBuf.length,
      lines: totalAllLines,
      encoding: usedEncoding,
      truncated: content.length >= MAX_READ,
      totalLines: totalAllLines,
      hasMore,
      nextOffset: hasMore ? offset + linesRead : null,
      offset,
      limit,
    };
  }

  // For UTF-16 LE (readline unreliable due to null bytes), use full buffer read
  if (usedEncoding === "utf-16le") {
    const rawBuf = await readFile(filePath);
    // Skip BOM if present (0xFF 0xFE)
    const decodeBuf = (rawBuf.length >= 2 && rawBuf[0] === 0xff && rawBuf[1] === 0xfe)
      ? rawBuf.subarray(2)
      : rawBuf;
    const raw = decodeBuf.toString("utf16le");
    let content: string;
    if (offset > 1 || limit) {
      const allLines = raw.split("\n");
      const start = Math.max(0, offset - 1);
      const end = limit ? start + limit : allLines.length;
      content = allLines.slice(start, end).join("\n");
    } else {
      content = raw;
    }
    if (content.length > MAX_READ) {
      content = content.slice(0, MAX_READ) + "\n... [truncated]";
    }
    const totalAllLines2 = raw.split("\n").length;
    const linesRead2 = offset > 1 || limit ? Math.min(limit || totalAllLines2 - offset + 1, totalAllLines2 - offset + 1) : totalAllLines2;
    const hasMore2 = offset + linesRead2 - 1 < totalAllLines2;
    return {
      content,
      size: rawBuf.length,
      lines: totalAllLines2,
      encoding: usedEncoding,
      truncated: content.length >= MAX_READ,
      totalLines: totalAllLines2,
      hasMore: hasMore2,
      nextOffset: hasMore2 ? offset + linesRead2 : null,
      offset,
      limit,
    };
  }

  // Streaming read for UTF-8 and Latin1
  const stream = createReadStream(filePath, { encoding: usedEncoding as BufferEncoding });
  const rl = readline.createInterface({ input: stream });

  const collected: string[] = [];
  let lineNum = 0;
  let totalBytes = 0;
  let truncated = false;

  for await (const line of rl) {
    lineNum++;
    if (lineNum < offset) continue;
    const lineBytes = Buffer.byteLength(line, "utf-8");
    if (totalBytes + lineBytes > MAX_READ) {
      truncated = true;
      break;
    }
    collected.push(line);
    totalBytes += lineBytes;
    if (limit && collected.length >= limit) break;
  }

  const linesRead = collected.length;
  const hasMore = truncated || (limit > 0 && linesRead >= limit && lineNum < /* total unknown for stream */ Infinity);
  // For streaming, we know if we broke early (truncated or limit hit)
  const didBreakEarly = truncated || (limit > 0 && collected.length >= limit);
  return {
    content: collected.join("\n") + (truncated ? "\n... [truncated]" : ""),
    size: statInfo.size,
    lines: lineNum,
    encoding: usedEncoding,
    truncated,
    totalLines: didBreakEarly ? undefined : lineNum,
    hasMore: didBreakEarly,
    nextOffset: didBreakEarly ? offset + linesRead : null,
    offset,
    limit,
  };
}

/**
 * Write content to a file, creating parent directories as needed.
 */
export async function writeFileContent(
  filePath: string,
  content: string,
): Promise<WriteFileResult> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf-8");
  return { path: filePath, bytes: Buffer.byteLength(content) };
}

/**
 * Edit a file by replacing an exact string match with new content.
 * Supports create_if_missing mode and replace_all.
 */
export async function editFile(
  filePath: string,
  opts: EditFileOptions,
): Promise<EditFileResult> {
  const { oldString, newString, replaceAll, createIfMissing } = opts;

  // create_if_missing mode: create new file
  if (createIfMissing && oldString === "") {
    if (existsSync(filePath)) {
      throw new Error(
        "create_if_missing mode requires a non-existent file, but the file already exists",
      );
    }
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, newString, "utf-8");
    return { path: filePath, replacements: 0, created: true };
  }

  const content = await readFile(filePath, "utf-8");
  const count = content.split(oldString).length - 1;
  if (count === 0) {
    throw new Error("old_string not found in file");
  }
  if (count > 1 && !replaceAll) {
    throw new Error(
      `old_string matches ${count} times; pass replace_all=true or provide a more specific string`,
    );
  }
  const updated = replaceAll
    ? content.split(oldString).join(newString)
    : content.replace(oldString, newString);
  await writeFile(filePath, updated, "utf-8");
  return { path: filePath, replacements: replaceAll ? count : 1 };
}

/**
 * List directory entries with optional recursive depth.
 */
export async function listDir(
  dirPath: string,
  maxDepth: number = 1,
): Promise<ListDirResult> {
  const entries = await listEntries(dirPath, maxDepth, "");
  return { path: dirPath, entries: entries.slice(0, 200) };
}

// ──  ──

/**
 *  fs.mkdir recursive 
 *  shell_exec mkdir -p
 */
export async function makeDirectory(dirPath: string): Promise<MakeDirectoryResult> {
  const existed = existsSync(dirPath);
  if (!existed) {
    await mkdir(dirPath, { recursive: true });
  }
  return { path: dirPath, created: !existed };
}

/**
 *  unified diff 
 *  git diff   node:fs   diff
 * 
 *   - Line differ implementation (no external dependency)
 *   - Returns unified diff format string
 *   - Limited to files < 1MB to avoid memory issues
 */
export async function diffFiles(
  filePath: string,
  newContent: string,
): Promise<DiffResult> {
  const oldContent = existsSync(filePath)
    ? await readFile(filePath, "utf-8")
    : "";
  const diff = computeUnifiedDiff(oldContent, newContent, filePath);
  const { additions, deletions } = countChanges(diff);
  return { path: filePath, additions, deletions, diff };
}

export function computeLineDiff(oldText: string, newText: string): LineDiff {
  // 空字符串视为“无行”（而非 [\"\"]），避免 create/delete 场景出现多余的 +/- 空行
  const oldLines = oldText === "" ? [] : oldText.split("\n");
  const newLines = newText === "" ? [] : newText.split("\n");

  const lcs = computeLCS(oldLines, newLines);
  const rawHunks = buildHunks(oldLines, newLines, lcs);

  let additions = 0;
  let deletions = 0;
  const hunks: DiffHunk[] = [];

  for (const h of rawHunks) {
    const lines: DiffLine[] = [];
    let oldLine = h.oldStart;
    let newLine = h.newStart;
    let hunkAdditions = 0;
    let hunkDeletions = 0;

    for (const hl of h.lines) {
      if (hl.startsWith("+") && !hl.startsWith("+++")) {
        lines.push({ type: "add", text: hl.slice(1), newLine });
        newLine++;
        hunkAdditions++;
      } else if (hl.startsWith("-") && !hl.startsWith("---")) {
        lines.push({ type: "delete", text: hl.slice(1), oldLine });
        oldLine++;
        hunkDeletions++;
      } else if (hl.startsWith(" ")) {
        lines.push({ type: "context", text: hl.slice(1), oldLine, newLine });
        oldLine++;
        newLine++;
      }
    }

    additions += hunkAdditions;
    deletions += hunkDeletions;
    hunks.push({
      oldStart: h.oldStart,
      oldCount: h.oldCount,
      newStart: h.newStart,
      newCount: h.newCount,
      lines,
    });
  }

  return { additions, deletions, hunks };
}

// ── Diff  ──

function computeUnifiedDiff(
  oldText: string,
  newText: string,
  filename: string,
): string {
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");

  const lcs = computeLCS(oldLines, newLines);
  const hunks = buildHunks(oldLines, newLines, lcs);

  if (hunks.length === 0) return "";

  const parts: string[] = [
    `--- a/${filename}`,
    `+++ b/${filename}`,
  ];

  for (let i = 0; i < hunks.length; i++) {
    const h = hunks[i];
    const { oldStart, oldCount, newStart, newCount, lines: hunkLines } = h;
    parts.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const hl of hunkLines) {
      parts.push(hl);
    }
  }

  return parts.join("\n");
}

interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: string[];
}

/** LCS  (Myers) */
function computeLCS(a: string[], b: string[]): boolean[][] {
  const m = a.length;
  const n = b.length;
  // dp[i][j] = LCS length of a[0..i-1], b[0..j-1]
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (a[i - 1] === b[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
  }

  // Backtrack to build match matrix
  const match: boolean[][] = Array.from({ length: m }, () => new Array(n).fill(false));
  let i = m, j = n;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      match[i - 1][j - 1] = true;
      i--;
      j--;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      i--;
    } else {
      j--;
    }
  }
  return match;
}

function buildHunks(
  oldLines: string[],
  newLines: string[],
  match: boolean[][],
): Hunk[] {
  const m = oldLines.length;
  const n = newLines.length;

  // Build edit script: 0=equal, -1=del, +1=add
  const edits: { type: number; oldIdx: number; newIdx: number }[] = [];
  let oi = 0, ni = 0;

  while (oi < m || ni < n) {
    if (oi < m && ni < n && match[oi][ni]) {
      edits.push({ type: 0, oldIdx: oi, newIdx: ni });
      oi++;
      ni++;
    } else if (oi < m && (ni >= n || !hasMatchInRow(match, oi, ni))) {
      edits.push({ type: -1, oldIdx: oi, newIdx: ni });
      oi++;
    } else if (ni < n) {
      edits.push({ type: 1, oldIdx: oi, newIdx: ni });
      ni++;
    } else {
      break;
    }
  }

  // Group into hunks with 3 lines context
  const hunks: Hunk[] = [];
  let idx = 0;
  while (idx < edits.length) {
    // Skip equal lines until we find a change
    let start = idx;
    while (start < edits.length && edits[start].type === 0) start++;
    if (start >= edits.length) break;

    // Include 3 context lines before
    const ctxStart = Math.max(0, start - 3);
    // Include 3 context lines after
    let end = start;
    while (end < edits.length && (edits[end].type !== 0 || end - start < 3)) {
      end++;
      if (end - start > 6 && edits[end]?.type === 0) break; // stop after 3 context
    }

    const lines: string[] = [];
    let oldStart = edits[ctxStart]?.oldIdx ?? 0;
    let oldCount = 0;
    let newStart = edits[ctxStart]?.newIdx ?? 0;
    let newCount = 0;

    for (let e = ctxStart; e < end && e < edits.length; e++) {
      const edit = edits[e];
      if (edit.type === 0) {
        lines.push(` ${oldLines[edit.oldIdx]}`);
        oldCount++;
        newCount++;
      } else if (edit.type === -1) {
        lines.push(`-${oldLines[edit.oldIdx]}`);
        oldCount++;
      } else {
        lines.push(`+${newLines[edit.newIdx]}`);
        newCount++;
      }
    }

    hunks.push({
      oldStart: oldStart + 1,  // 1-based
      oldCount,
      newStart: newStart + 1,
      newCount,
      lines,
    });

    idx = end;
  }

  return hunks;
}

function hasMatchInRow(match: boolean[][], oi: number, fromNi: number): boolean {
  const row = match[oi];
  for (let j = fromNi; j < row.length; j++) {
    if (row[j]) return true;
  }
  return false;
}

function countChanges(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions++;
  }
  return { additions, deletions };
}

// ── Helpers ──

async function listEntries(
  dirPath: string,
  maxDepth: number,
  prefix: string,
): Promise<DirEntry[]> {
  if (maxDepth <= 0) return [];
  const items = await readdir(dirPath, { withFileTypes: true });
  const results: DirEntry[] = [];
  for (const item of items) {
    // 仅跳过 node_modules；`.` 开头的隐藏条目（如 .agent、.gitignore）必须保留，
    // 否则 IDE 文件树无法展示 .agent 等隐藏目录。
    if (item.name === "node_modules") continue;
    const fullPath = path.join(dirPath, item.name);
    const relName = prefix ? `${prefix}/${item.name}` : item.name;

    const isSymlink = item.isSymbolicLink();
    let entryType: string;
    if (isSymlink) {
      entryType = "symlink";
    } else if (item.isDirectory()) {
      entryType = "directory";
    } else {
      entryType = "file";
    }

    let s: Awaited<ReturnType<typeof stat>> | null = null;
    try {
      s = await stat(fullPath);
    } catch {
      // symlink target may not exist
    }

    const entry: DirEntry = {
      name: relName,
      type: entryType,
    };

    if (s) {
      entry.size = s.size;
      entry.modifiedTime = s.mtime.toISOString();
    }
    entry.isSymlink = isSymlink;
    entry.permissions = formatPermissions(s, isSymlink);

    if (entryType === "directory") {
      if (maxDepth > 1) {
        const sub = await listEntries(fullPath, maxDepth - 1, relName);
        results.push(entry);
        results.push(...sub);
      } else {
        results.push(entry);
      }
    } else {
      results.push(entry);
    }
  }
  return results;
}

function formatPermissions(
  s: Awaited<ReturnType<typeof stat>> | null,
  isSymlink: boolean,
): string {
  if (!s) return isSymlink ? "l---------" : "----------";
  const mode = Number(s.mode);
  const owner = (mode >> 6) & 7;
  const group = (mode >> 3) & 7;
  const other = mode & 7;
  const permChar = (bits: number, shift: number) =>
    (bits & shift) ? (shift === 1 ? "x" : shift === 2 ? "w" : "r") : "-";
  const triplet = (bits: number) =>
    permChar(bits, 4) + permChar(bits, 2) + permChar(bits, 1);
  const typeChar = isSymlink ? "l" : s.isDirectory() ? "d" : "-";
  return typeChar + triplet(owner) + triplet(group) + triplet(other);
}

// ── Encoding detection ──

function detectEncodingFromHeader(filePath: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(8192);
    const bytesRead = readSync(fd, buf, 0, 8192, 0);
    const sample = buf.subarray(0, bytesRead);
    const detected = detectEncoding(sample);
    return detected.encoding;
  } catch {
    return "utf-8";
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

interface EncodingResult {
  encoding: "utf-8" | "gbk" | "latin1" | "utf-16le";
}

function detectEncoding(buf: Buffer): EncodingResult {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { encoding: "utf-8" };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { encoding: "utf-16le" };
  }
  const utf8Valid = isValidUtf8(buf);
  if (utf8Valid) {
    return { encoding: "utf-8" };
  }
  if (looksLikeGbk(buf)) {
    return { encoding: "gbk" };
  }
  return { encoding: "latin1" };
}

function isValidUtf8(buf: Buffer): boolean {
  let i = 0;
  while (i < buf.length) {
    const byte = buf[i];
    if (byte < 0x80) {
      i++;
    } else if (byte >= 0xc2 && byte <= 0xdf) {
      if (i + 1 >= buf.length) return false;
      if ((buf[i + 1] & 0xc0) !== 0x80) return false;
      i += 2;
    } else if (byte >= 0xe0 && byte <= 0xef) {
      if (i + 2 >= buf.length) return false;
      if ((buf[i + 1] & 0xc0) !== 0x80) return false;
      if ((buf[i + 2] & 0xc0) !== 0x80) return false;
      i += 3;
    } else if (byte >= 0xf0 && byte <= 0xf4) {
      if (i + 3 >= buf.length) return false;
      if ((buf[i + 1] & 0xc0) !== 0x80) return false;
      if ((buf[i + 2] & 0xc0) !== 0x80) return false;
      if ((buf[i + 3] & 0xc0) !== 0x80) return false;
      i += 4;
    } else {
      return false;
    }
  }
  return true;
}

function looksLikeGbk(buf: Buffer): boolean {
  let gbkPairs = 0;
  let totalPairs = 0;
  for (let i = 0; i < buf.length - 1; i++) {
    const b0 = buf[i];
    if (b0 >= 0x81 && b0 <= 0xfe) {
      const b1 = buf[i + 1];
      totalPairs++;
      if (b1 >= 0x40 && b1 <= 0xfe && b1 !== 0x7f) {
        gbkPairs++;
      }
    }
  }
  return totalPairs > 5 && gbkPairs / totalPairs > 0.6;
}

function decodeBuffer(buf: Buffer, encoding: string): string {
  switch (encoding) {
    case "utf-8":
      return buf.toString("utf8");
    case "latin1":
      return buf.toString("latin1");
    case "utf-16le":
      // Skip BOM if present (0xFF 0xFE)
      if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
        return buf.subarray(2).toString("utf16le");
      }
      return buf.toString("utf16le");
    case "gbk":
      try {
        const iconv = require("iconv-lite");
        return iconv.decode(buf, "gbk");
      } catch {
        return buf.toString("latin1");
      }
    default:
      return buf.toString("utf8");
  }
}