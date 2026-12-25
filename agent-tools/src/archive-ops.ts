/**
 * archive-ops.ts — Pure-Node read-only archive inspection and paginated streaming reader.
 *
 * Designed for safe inspection of ZIP (and single-member GZIP) log archives without
 * spawning external Shell/Python processes, unpacking to disk, or modifying originals.
 * Defends against Zip-Slip (path traversal, absolute paths, symlinks), encrypted entries,
 * and Zip-Bomb decompression explosions.
 */

import { createReadStream } from "node:fs";
import { lstat, open as fsOpen } from "node:fs/promises";
import { basename, extname } from "node:path";
import { createGunzip } from "node:zlib";
import { open as yauzlOpen, type Entry, type ZipFile } from "yauzl";

export type ArchiveEncoding = "auto" | "utf-8" | "utf-16le" | "gb18030" | "latin1";

export const DEFAULT_ARCHIVE_MAX_ENTRIES = 1000;
export const DEFAULT_ARCHIVE_PAGE_MAX_BYTES = 64 * 1024;
export const DEFAULT_ARCHIVE_SCAN_MAX_BYTES = 64 * 1024 * 1024;
export const HARD_ARCHIVE_SCAN_MAX_BYTES = 128 * 1024 * 1024;
export const DEFAULT_ARCHIVE_LINE_LIMIT = 200;
export const MAX_ARCHIVE_LINE_LIMIT = 2000;
export const MAX_SINGLE_LINE_BYTES = 16 * 1024;
export const ZIP_BOMB_RATIO_THRESHOLD_BYTES = 10 * 1024 * 1024;
export const ZIP_BOMB_MAX_RATIO = 100;

export interface ArchiveEntryInfo {
  path: string;
  uncompressedSize: number;
  compressedSize: number;
  lastModified: string;
  isDirectory: boolean;
}

export interface ArchiveListOptions {
  maxEntries?: number;
  signal?: AbortSignal;
  noFollow?: boolean;
}

export interface ArchiveListResult {
  path: string;
  archiveKind: "zip" | "gzip";
  archiveSize: number;
  entryCount: number;
  totalUncompressedBytes: number;
  entries: ArchiveEntryInfo[];
  truncated: boolean;
}

export interface ArchiveReadOptions {
  startLine?: number;
  limit?: number;
  tail?: boolean;
  encoding?: ArchiveEncoding;
  maxBytes?: number;
  maxScanBytes?: number;
  signal?: AbortSignal;
  noFollow?: boolean;
}

export interface ArchiveReadResult {
  path: string;
  entry: string;
  encoding: string;
  content: string;
  startLine: number;
  endLine: number;
  linesReturned: number;
  totalLinesScanned: number;
  hasMore: boolean;
  nextLine: number | null;
  truncated: boolean;
  truncatedReason?: string;
  uncompressedSize: number;
}

export interface StreamLineInfo {
  lineNumber: number;
  text: string;
  byteCount: number;
}

export interface StreamLinesResult {
  encoding: string;
  totalLines: number;
  bytesScanned: number;
  stoppedEarly: boolean;
  truncated: boolean;
  truncatedReason?: string;
}

const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
let cachedGb18030Decoder: TextDecoder | null | undefined;

function getGb18030Decoder(): TextDecoder | null {
  if (cachedGb18030Decoder !== undefined) return cachedGb18030Decoder;
  try {
    cachedGb18030Decoder = new TextDecoder("gb18030");
  } catch {
    cachedGb18030Decoder = null;
  }
  return cachedGb18030Decoder;
}

export function looksLikeUtf16LeBuffer(buf: Buffer): boolean {
  if (buf.length < 2) return false;
  if (buf[0] === 0xff && buf[1] === 0xfe) return true;
  if (buf.length < 4 || buf.length % 2 !== 0) return false;
  let evenNul = 0;
  let oddNul = 0;
  let hasUtf16Newline = false;
  const pairs = Math.min(buf.length, 4096) / 2;
  const limit = pairs * 2;
  for (let i = 0; i < limit; i += 2) {
    const lo = buf[i]!;
    const hi = buf[i + 1]!;
    if (lo === 0) evenNul += 1;
    if (hi === 0) {
      oddNul += 1;
      if (lo === 0x0a || lo === 0x0d) hasUtf16Newline = true;
    }
  }
  if (oddNul < 2 || oddNul < evenNul * 4) return false;
  return hasUtf16Newline || oddNul / pairs >= 0.15;
}

export function detectTextEncoding(sample: Buffer, requested: ArchiveEncoding = "auto"): {
  encoding: Exclude<ArchiveEncoding, "auto">;
  isBinary: boolean;
} {
  if (requested !== "auto") {
    const isBinary = requested !== "utf-16le" && sample.includes(0);
    return { encoding: requested, isBinary };
  }
  if (sample.length === 0) return { encoding: "utf-8", isBinary: false };
  if (sample.length >= 3 && sample[0] === 0xef && sample[1] === 0xbb && sample[2] === 0xbf) {
    return { encoding: "utf-8", isBinary: sample.subarray(3).includes(0) };
  }
  if (looksLikeUtf16LeBuffer(sample)) {
    return { encoding: "utf-16le", isBinary: false };
  }
  if (sample.includes(0)) {
    return { encoding: "utf-8", isBinary: true };
  }
  try {
    UTF8_FATAL_DECODER.decode(sample);
    return { encoding: "utf-8", isBinary: false };
  } catch {
    if (getGb18030Decoder()) {
      return { encoding: "gb18030", isBinary: false };
    }
    return { encoding: "latin1", isBinary: false };
  }
}

export function decodeTextBuffer(buf: Buffer, encoding: Exclude<ArchiveEncoding, "auto">): string {
  if (buf.length === 0) return "";
  if (encoding === "utf-16le") {
    const slice = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe ? buf.subarray(2) : buf;
    return slice.toString("utf16le").replace(/^\uFEFF/, "");
  }
  if (encoding === "gb18030") {
    const gb = getGb18030Decoder();
    if (gb) {
      try {
        return gb.decode(buf).replace(/^\uFEFF/, "");
      } catch {
        // Fall through to permissive UTF-8
      }
    }
    return buf.toString("utf8").replace(/^\uFEFF/, "");
  }
  if (encoding === "latin1") {
    return buf.toString("latin1");
  }
  return buf.toString("utf8").replace(/^\uFEFF/, "");
}

export function isSafeArchiveEntryName(rawName: string): {
  safe: boolean;
  normalized?: string;
  isDirectory?: boolean;
  reason?: string;
} {
  if (typeof rawName !== "string" || !rawName) {
    return { safe: false, reason: "归档条目路径为空" };
  }
  if (rawName.length > 4096 || /[\u0000-\u001f\u007f]/.test(rawName)) {
    return { safe: false, reason: "归档条目路径包含非法控制字符" };
  }
  if (rawName.includes("\\") || rawName.startsWith("/") || /^[A-Za-z]:/.test(rawName)) {
    return { safe: false, reason: `归档条目路径不安全：${rawName}` };
  }
  const isDirectory = rawName.endsWith("/");
  const trimmed = isDirectory ? rawName.slice(0, -1) : rawName;
  if (!trimmed) {
    return { safe: false, reason: "归档条目路径无效" };
  }
  const segments = trimmed.split("/");
  if (segments.some(part => !part || part === "." || part === "..")) {
    return { safe: false, reason: `归档条目包含路径穿越段：${rawName}` };
  }
  return { safe: true, normalized: segments.join("/"), isDirectory };
}

export function validateZipEntry(entry: Entry): { normalized: string; isDirectory: boolean } {
  if (entry.isEncrypted()) {
    throw new Error(`不支持加密的 ZIP 条目：${entry.fileName}`);
  }
  const checked = isSafeArchiveEntryName(entry.fileName);
  if (!checked.safe || !checked.normalized) {
    throw new Error(checked.reason ?? "ZIP 包含不安全的条目路径");
  }
  const mode = entry.externalFileAttributes >>> 16;
  const kind = mode & 0o170000;
  if (kind === 0o120000) {
    throw new Error(`拒绝读取符号链接 ZIP 条目：${checked.normalized}`);
  }
  if (kind !== 0 && kind !== 0o100000 && kind !== 0o040000) {
    throw new Error(`拒绝不支持的 ZIP 条目类型：${checked.normalized}`);
  }
  if (
    entry.uncompressedSize > ZIP_BOMB_RATIO_THRESHOLD_BYTES
    && entry.uncompressedSize / Math.max(1, entry.compressedSize) > ZIP_BOMB_MAX_RATIO
  ) {
    throw new Error(`检测到疑似 Zip-Bomb（条目压缩比过高）：${checked.normalized}`);
  }
  return { normalized: checked.normalized, isDirectory: Boolean(checked.isDirectory) };
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error("归档读取已取消");
  }
}

async function statRegularArchiveFile(filePath: string, noFollow = false): Promise<{ size: number }> {
  if (typeof filePath !== "string" || !filePath.trim() || filePath.includes("\0")) {
    throw new Error("无效的文件路径");
  }
  const info = await lstat(filePath);
  if (noFollow && info.isSymbolicLink()) {
    throw new Error("不允许通过符号链接读取归档文件");
  }
  if (info.isSymbolicLink()) {
    const handle = await fsOpen(filePath, "r");
    try {
      const targetInfo = await handle.stat();
      if (!targetInfo.isFile()) throw new Error("目标路径不是普通文件");
      return { size: targetInfo.size };
    } finally {
      await handle.close();
    }
  }
  if (!info.isFile()) {
    throw new Error("目标路径不是普通文件");
  }
  return { size: info.size };
}

export function isZipPath(filePath: string): boolean {
  return extname(filePath).toLowerCase() === ".zip";
}

export function isGzipPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".gz") && !lower.endsWith(".tar.gz");
}

function openYauzlFile(filePath: string): Promise<ZipFile> {
  return new Promise<ZipFile>((resolve, reject) => {
    yauzlOpen(
      filePath,
      { lazyEntries: true, strictFileNames: true, validateEntrySizes: true, autoClose: false },
      (error, zipFile) => {
        if (error || !zipFile) {
          reject(new Error(`无法打开 ZIP 归档：${error?.message ?? "未知错误"}`));
          return;
        }
        resolve(zipFile);
      },
    );
  });
}

function openZipEntryStream(zipFile: ZipFile, entry: Entry): Promise<NodeJS.ReadableStream> {
  return new Promise<NodeJS.ReadableStream>((resolve, reject) => {
    zipFile.openReadStream(entry, (error, stream) => {
      if (error || !stream) {
        reject(new Error(`无法读取 ZIP 条目 ${entry.fileName}：${error?.message ?? "未知错误"}`));
        return;
      }
      resolve(stream);
    });
  });
}

export async function listArchiveEntries(
  filePath: string,
  options: ArchiveListOptions = {},
): Promise<ArchiveListResult> {
  checkAbort(options.signal);
  const maxEntries = Math.max(1, Math.min(options.maxEntries ?? DEFAULT_ARCHIVE_MAX_ENTRIES, DEFAULT_ARCHIVE_MAX_ENTRIES));
  const { size: archiveSize } = await statRegularArchiveFile(filePath, options.noFollow);

  if (isGzipPath(filePath)) {
    const innerName = basename(filePath).replace(/\.gz$/i, "") || basename(filePath);
    return {
      path: filePath,
      archiveKind: "gzip",
      archiveSize,
      entryCount: 1,
      totalUncompressedBytes: archiveSize,
      entries: [
        {
          path: innerName,
          uncompressedSize: archiveSize,
          compressedSize: archiveSize,
          lastModified: new Date(0).toISOString(),
          isDirectory: false,
        },
      ],
      truncated: false,
    };
  }

  if (!isZipPath(filePath)) {
    throw new Error("仅支持检查 .zip 或单文件 .gz 归档");
  }

  const zip = await openYauzlFile(filePath);
  const entries: ArchiveEntryInfo[] = [];
  const seenNames = new Set<string>();
  let totalUncompressedBytes = 0;

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (error?: Error) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => done(new Error("归档读取已取消"));
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted) {
        onAbort();
        return;
      }

      zip.on("error", err => done(err instanceof Error ? err : new Error(String(err))));
      zip.on("end", () => done());
      zip.on("entry", (entry: Entry) => {
        try {
          checkAbort(options.signal);
          const { normalized, isDirectory } = validateZipEntry(entry);
          if (seenNames.has(normalized)) {
            throw new Error(`ZIP 包含重复条目路径：${normalized}`);
          }
          seenNames.add(normalized);
          if (seenNames.size > maxEntries) {
            throw new Error(`ZIP 条目数超过安全上限（最多 ${maxEntries} 项）`);
          }
          totalUncompressedBytes += entry.uncompressedSize;
          if (!isDirectory) {
            entries.push({
              path: normalized,
              uncompressedSize: entry.uncompressedSize,
              compressedSize: entry.compressedSize,
              lastModified: entry.getLastModDate().toISOString(),
              isDirectory: false,
            });
          }
          zip.readEntry();
        } catch (err) {
          done(err instanceof Error ? err : new Error(String(err)));
        }
      });
      zip.readEntry();
    });
  } finally {
    try {
      zip.close();
    } catch {
      // Ignore already-closed zip handle
    }
  }

  entries.sort((a, b) => a.path.localeCompare(b.path));
  return {
    path: filePath,
    archiveKind: "zip",
    archiveSize,
    entryCount: entries.length,
    totalUncompressedBytes,
    entries,
    truncated: false,
  };
}

/**
 * Streams a Node Readable byte stream line-by-line with encoding detection,
 * binary guard, Zip-Bomb ratio guard, byte cap, and abort signal support.
 */
export async function streamByteStreamLines(
  stream: NodeJS.ReadableStream,
  options: {
    encoding?: ArchiveEncoding;
    maxScanBytes: number;
    compressedSize?: number;
    signal?: AbortSignal;
    deadlineMs?: number;
    allowBinarySkip?: boolean;
  },
  onLine: (line: StreamLineInfo) => boolean | void,
): Promise<StreamLinesResult> {
  const requestedEncoding = options.encoding ?? "auto";
  const maxScanBytes = Math.max(1024, Math.min(options.maxScanBytes, HARD_ARCHIVE_SCAN_MAX_BYTES));
  let detectedEncoding: Exclude<ArchiveEncoding, "auto"> | undefined = requestedEncoding === "auto" ? undefined : requestedEncoding;

  let bytesScanned = 0;
  let totalLines = 0;
  let stoppedEarly = false;
  let truncated = false;
  let truncatedReason: string | undefined;

  let pendingBytes = Buffer.alloc(0);
  let headerChunks: Buffer[] = [];
  let headerBytes = 0;
  let startedDecoding = detectedEncoding !== undefined;

  const destroyStream = () => {
    const destroyable = stream as NodeJS.ReadableStream & { destroy?: () => void };
    try {
      destroyable.destroy?.();
    } catch {
      // Ignore destroy errors
    }
  };

  const emitLine = (rawLineBuf: Buffer): boolean => {
    totalLines += 1;
    const clamped = rawLineBuf.length > MAX_SINGLE_LINE_BYTES
      ? rawLineBuf.subarray(0, MAX_SINGLE_LINE_BYTES)
      : rawLineBuf;
    let text = decodeTextBuffer(clamped, detectedEncoding ?? "utf-8");
    if (text.endsWith("\r")) text = text.slice(0, -1);
    const keepGoing = onLine({
      lineNumber: totalLines,
      text,
      byteCount: rawLineBuf.length,
    });
    if (keepGoing === false) {
      stoppedEarly = true;
      return false;
    }
    return true;
  };

  const processBuffer = (buf: Buffer): boolean => {
    if (buf.length === 0) return true;
    const combined = pendingBytes.length > 0 ? Buffer.concat([pendingBytes, buf]) : buf;
    if (detectedEncoding === "utf-16le") {
      // Search for 0x0a 0x00 on 2-byte boundary
      let start = 0;
      const evenLen = combined.length - (combined.length % 2);
      for (let i = 0; i < evenLen; i += 2) {
        if (combined[i] === 0x0a && combined[i + 1] === 0x00) {
          const lineSlice = combined.subarray(start, i);
          start = i + 2;
          if (!emitLine(lineSlice)) {
            pendingBytes = Buffer.alloc(0);
            return false;
          }
        }
      }
      pendingBytes = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
      // Prevent unbounded pending buffer on giant lines without newlines
      if (pendingBytes.length > MAX_SINGLE_LINE_BYTES * 2) {
        const cut = pendingBytes.length - (pendingBytes.length % 2);
        const keepGoing = emitLine(pendingBytes.subarray(0, cut));
        pendingBytes = Buffer.from(pendingBytes.subarray(cut));
        if (!keepGoing) return false;
      }
      return true;
    }

    let start = 0;
    let nl = combined.indexOf(0x0a, start);
    while (nl >= 0) {
      const lineSlice = combined.subarray(start, nl);
      start = nl + 1;
      if (!emitLine(lineSlice)) {
        pendingBytes = Buffer.alloc(0);
        return false;
      }
      nl = combined.indexOf(0x0a, start);
    }
    pendingBytes = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
    if (pendingBytes.length > MAX_SINGLE_LINE_BYTES * 2) {
      const keepGoing = emitLine(pendingBytes);
      pendingBytes = Buffer.alloc(0);
      if (!keepGoing) return false;
    }
    return true;
  };

  const finalizeHeader = (): boolean => {
    if (startedDecoding) return true;
    startedDecoding = true;
    const sample = headerChunks.length === 1 ? headerChunks[0]! : Buffer.concat(headerChunks);
    headerChunks = [];
    const detected = detectTextEncoding(sample, requestedEncoding);
    detectedEncoding = detected.encoding;
    if (detected.isBinary) {
      if (options.allowBinarySkip) {
        stoppedEarly = true;
        truncatedReason = "binary_content";
        return false;
      }
      throw new Error("目标成员包含二进制内容，无法作为文本日志读取");
    }
    return processBuffer(sample);
  };

  const onAbort = () => destroyStream();
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    for await (const rawChunk of stream) {
      if (options.signal?.aborted) {
        throw new Error("归档读取已取消");
      }
      if (options.deadlineMs !== undefined && Date.now() > options.deadlineMs) {
        truncated = true;
        truncatedReason = "timeout";
        destroyStream();
        break;
      }
      const chunk = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : typeof rawChunk === "string"
          ? Buffer.from(rawChunk, "utf8")
          : Buffer.from(rawChunk);
      if (chunk.length === 0) continue;

      bytesScanned += chunk.length;
      if (
        options.compressedSize !== undefined
        && bytesScanned > ZIP_BOMB_RATIO_THRESHOLD_BYTES
        && bytesScanned / Math.max(1, options.compressedSize) > ZIP_BOMB_MAX_RATIO
      ) {
        destroyStream();
        throw new Error("检测到疑似 Zip-Bomb（解压输出倍率超过安全阈值）");
      }

      let usable = chunk;
      let hitScanCap = false;
      if (bytesScanned > maxScanBytes) {
        const overflow = bytesScanned - maxScanBytes;
        usable = chunk.subarray(0, Math.max(0, chunk.length - overflow));
        bytesScanned = maxScanBytes;
        hitScanCap = true;
        truncated = true;
        truncatedReason = "scan_byte_limit";
      }

      if (!startedDecoding) {
        headerChunks.push(usable);
        headerBytes += usable.length;
        if (headerBytes >= 4096 || hitScanCap) {
          if (!finalizeHeader()) {
            destroyStream();
            break;
          }
        }
      } else if (!processBuffer(usable)) {
        destroyStream();
        break;
      }

      if (hitScanCap) {
        destroyStream();
        break;
      }
    }

    if (!startedDecoding) {
      finalizeHeader();
    }
    if (!stoppedEarly && pendingBytes.length > 0) {
      emitLine(pendingBytes);
      pendingBytes = Buffer.alloc(0);
    }
  } catch (err) {
    if (options.signal?.aborted) {
      throw new Error("归档读取已取消");
    }
    throw err;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }

  return {
    encoding: detectedEncoding ?? "utf-8",
    totalLines,
    bytesScanned,
    stoppedEarly,
    truncated,
    ...(truncatedReason ? { truncatedReason } : {}),
  };
}

/**
 * Iterates validated non-directory entries of a ZIP archive and calls `visitor`
 * with a lazy stream opener so callers only decompress matching entries.
 */
export async function visitZipEntries(
  filePath: string,
  options: { maxEntries?: number; signal?: AbortSignal; noFollow?: boolean },
  visitor: (entry: ArchiveEntryInfo, openStream: () => Promise<NodeJS.ReadableStream>) => Promise<boolean | void>,
): Promise<void> {
  checkAbort(options.signal);
  const maxEntries = Math.max(1, Math.min(options.maxEntries ?? DEFAULT_ARCHIVE_MAX_ENTRIES, DEFAULT_ARCHIVE_MAX_ENTRIES));
  await statRegularArchiveFile(filePath, options.noFollow);
  const zip = await openYauzlFile(filePath);
  const seenNames = new Set<string>();

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (error?: Error) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => done(new Error("归档读取已取消"));
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted) {
        onAbort();
        return;
      }

      zip.on("error", err => done(err instanceof Error ? err : new Error(String(err))));
      zip.on("end", () => done());
      zip.on("entry", (entry: Entry) => {
        void (async () => {
          checkAbort(options.signal);
          const { normalized, isDirectory } = validateZipEntry(entry);
          if (seenNames.has(normalized)) {
            throw new Error(`ZIP 包含重复条目路径：${normalized}`);
          }
          seenNames.add(normalized);
          if (seenNames.size > maxEntries) {
            throw new Error(`ZIP 条目数超过安全上限（最多 ${maxEntries} 项）`);
          }
          if (!isDirectory) {
            const info: ArchiveEntryInfo = {
              path: normalized,
              uncompressedSize: entry.uncompressedSize,
              compressedSize: entry.compressedSize,
              lastModified: entry.getLastModDate().toISOString(),
              isDirectory: false,
            };
            const keepGoing = await visitor(info, () => openZipEntryStream(zip, entry));
            if (keepGoing === false) {
              done();
              return;
            }
          }
          zip.readEntry();
        })().catch(err => done(err instanceof Error ? err : new Error(String(err))));
      });
      zip.readEntry();
    });
  } finally {
    try {
      zip.close();
    } catch {
      // Ignore already-closed zip handle
    }
  }
}

export async function readArchiveEntry(
  filePath: string,
  entryName: string | undefined,
  options: ArchiveReadOptions = {},
): Promise<ArchiveReadResult> {
  checkAbort(options.signal);
  const { size: archiveSize } = await statRegularArchiveFile(filePath, options.noFollow);
  const startLine = Math.max(1, Math.floor(options.startLine ?? 1));
  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? DEFAULT_ARCHIVE_LINE_LIMIT), MAX_ARCHIVE_LINE_LIMIT));
  const tail = options.tail === true;
  const maxPageBytes = Math.max(1024, Math.min(options.maxBytes ?? DEFAULT_ARCHIVE_PAGE_MAX_BYTES, DEFAULT_ARCHIVE_PAGE_MAX_BYTES));
  const maxScanBytes = Math.max(64 * 1024, Math.min(options.maxScanBytes ?? DEFAULT_ARCHIVE_SCAN_MAX_BYTES, HARD_ARCHIVE_SCAN_MAX_BYTES));

  const readFromStream = async (
    stream: NodeJS.ReadableStream,
    resolvedEntry: string,
    uncompressedSize: number,
    compressedSize?: number,
  ): Promise<ArchiveReadResult> => {
    if (tail) {
      const ring: Array<{ lineNumber: number; text: string }> = [];
      const streamRes = await streamByteStreamLines(
        stream,
        {
          encoding: options.encoding,
          maxScanBytes,
          compressedSize,
          signal: options.signal,
        },
        line => {
          ring.push({ lineNumber: line.lineNumber, text: line.text });
          if (ring.length > limit) ring.shift();
          return true;
        },
      );
      // Trim from the oldest end of the tail window if total output exceeds maxPageBytes
      const selected: Array<{ lineNumber: number; text: string }> = [];
      let usedBytes = 0;
      let pageTruncated = false;
      for (let i = ring.length - 1; i >= 0; i--) {
        const item = ring[i]!;
        const lineBytes = Buffer.byteLength(item.text, "utf8") + (selected.length > 0 ? 1 : 0);
        if (selected.length > 0 && usedBytes + lineBytes > maxPageBytes) {
          pageTruncated = true;
          break;
        }
        let text = item.text;
        if (usedBytes + lineBytes > maxPageBytes) {
          text = Buffer.from(text, "utf8").subarray(0, Math.max(0, maxPageBytes)).toString("utf8");
          pageTruncated = true;
        }
        selected.unshift({ lineNumber: item.lineNumber, text });
        usedBytes += Buffer.byteLength(text, "utf8") + 1;
      }
      const firstLine = selected[0]?.lineNumber ?? 0;
      const lastLine = selected.at(-1)?.lineNumber ?? 0;
      const truncated = streamRes.truncated || pageTruncated;
      const truncatedReason = pageTruncated
        ? "page_byte_limit"
        : streamRes.truncatedReason;
      return {
        path: filePath,
        entry: resolvedEntry,
        encoding: streamRes.encoding,
        content: selected.map(item => item.text).join("\n"),
        startLine: firstLine,
        endLine: lastLine,
        linesReturned: selected.length,
        totalLinesScanned: streamRes.totalLines,
        hasMore: streamRes.truncated,
        nextLine: streamRes.truncated ? lastLine + 1 : null,
        truncated,
        ...(truncatedReason ? { truncatedReason } : {}),
        uncompressedSize,
      };
    }

    const lines: string[] = [];
    let firstReturned = 0;
    let lastReturned = 0;
    let usedBytes = 0;
    let hitPageLimit = false;
    let hasMore = false;

    const streamRes = await streamByteStreamLines(
      stream,
      {
        encoding: options.encoding,
        maxScanBytes,
        compressedSize,
        signal: options.signal,
      },
      line => {
        if (line.lineNumber < startLine) return true;
        if (lines.length >= limit) {
          hasMore = true;
          return false;
        }
        const extraBytes = Buffer.byteLength(line.text, "utf8") + (lines.length > 0 ? 1 : 0);
        if (lines.length > 0 && usedBytes + extraBytes > maxPageBytes) {
          hitPageLimit = true;
          hasMore = true;
          return false;
        }
        let text = line.text;
        if (extraBytes > maxPageBytes) {
          text = Buffer.from(text, "utf8").subarray(0, maxPageBytes).toString("utf8");
          hitPageLimit = true;
          hasMore = true;
        }
        if (firstReturned === 0) firstReturned = line.lineNumber;
        lastReturned = line.lineNumber;
        lines.push(text);
        usedBytes += Buffer.byteLength(text, "utf8") + (lines.length > 1 ? 1 : 0);
        if (hitPageLimit) return false;
        return true;
      },
    );

    if (streamRes.truncated) hasMore = true;
    const truncated = hitPageLimit || streamRes.truncated;
    const truncatedReason = hitPageLimit ? "page_byte_limit" : streamRes.truncatedReason;
    return {
      path: filePath,
      entry: resolvedEntry,
      encoding: streamRes.encoding,
      content: lines.join("\n"),
      startLine: firstReturned,
      endLine: lastReturned,
      linesReturned: lines.length,
      totalLinesScanned: streamRes.totalLines,
      hasMore,
      nextLine: hasMore ? (lastReturned > 0 ? lastReturned + 1 : startLine) : null,
      truncated,
      ...(truncatedReason ? { truncatedReason } : {}),
      uncompressedSize,
    };
  };

  if (isGzipPath(filePath)) {
    const innerName = basename(filePath).replace(/\.gz$/i, "") || basename(filePath);
    if (entryName && entryName !== innerName && entryName !== basename(filePath)) {
      throw new Error(`GZIP 归档仅包含成员 ${innerName}，未找到 ${entryName}`);
    }
    const rawStream = createReadStream(filePath);
    const gunzip = createGunzip();
    rawStream.on("error", err => gunzip.destroy(err));
    rawStream.pipe(gunzip);
    return readFromStream(gunzip, innerName, archiveSize, archiveSize);
  }

  if (!isZipPath(filePath)) {
    throw new Error("仅支持读取 .zip 或单文件 .gz 归档成员");
  }

  let targetEntry: string;
  if (!entryName || !entryName.trim()) {
    const listed = await listArchiveEntries(filePath, {
      maxEntries: 50,
      signal: options.signal,
      noFollow: options.noFollow,
    });
    const fileEntries = listed.entries.filter(e => !e.isDirectory);
    if (fileEntries.length === 0) {
      throw new Error("ZIP 归档为空，不包含可读取的文件成员");
    }
    if (fileEntries.length === 1 && !listed.truncated) {
      targetEntry = fileEntries[0]!.path;
    } else {
      const preview = fileEntries.slice(0, 20).map(e => e.path).join(", ");
      const countLabel = `${fileEntries.length}${listed.truncated ? "+" : ""}`;
      throw new Error(
        `请提供要读取的 ZIP 成员路径（entry）。该 ZIP 包含 ${countLabel} 个文件成员：${preview}（请指定其中一个作为 entry，或先用 archive_list 查看完整清单 / 用 log_query 跨成员检索）`,
      );
    }
  } else {
    const checkedRequested = isSafeArchiveEntryName(entryName.trim());
    if (!checkedRequested.safe || !checkedRequested.normalized || checkedRequested.isDirectory) {
      throw new Error(checkedRequested.reason ?? "无效的 ZIP 成员路径");
    }
    targetEntry = checkedRequested.normalized;
  }

  let result: ArchiveReadResult | undefined;
  const availablePreview: string[] = [];
  await visitZipEntries(
    filePath,
    { signal: options.signal, noFollow: options.noFollow },
    async (entry, openStream) => {
      if (availablePreview.length < 10) availablePreview.push(entry.path);
      if (entry.path !== targetEntry) return true;
      const stream = await openStream();
      result = await readFromStream(stream, entry.path, entry.uncompressedSize, entry.compressedSize);
      return false;
    },
  );

  if (!result) {
    const hint = availablePreview.length > 0 ? `；可用成员示例：${availablePreview.join(", ")}` : "";
    throw new Error(`ZIP 归档中未找到成员：${targetEntry}${hint}`);
  }
  return result;
}
