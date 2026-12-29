/**
 * 一键导出二次脱敏诊断包与 Minidump 硬红线隔离
 * （platform-diagnostics-and-symbolication Tasks 3.1 / 3.2，design D3）。
 *
 * 零外部依赖：使用 Node 内置 node:zlib (deflateRawSync) 生成标准 PKZIP 2.0 归档，
 * 避免引入外部 node_modules（兼容 Zero 全排 node_modules 打包策略）。
 *
 * 安全硬红线：
 * 1. 所有日志与文本产物导出前强制再过一遍双层 redactor（二次脱敏复检）+ 用户目录/SSH/IP 脱敏；
 * 2. 严格白名单采集：绝不包含 secrets.enc、凭据明文、聊天正文、源码文件或原始 SQLite 库；
 * 3. includeMinidumps 默认恒为 false（严禁包含任何 .dmp），仅当同时显式传入
 *    includeMinidumps: true 且 minidumpConfirmed: true 时，才附带最近至多 3 个 .dmp 至 crash-dumps/。
 */

import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  cpus as osCpus,
  freemem,
  homedir as osHomedir,
  release as osRelease,
  totalmem,
  userInfo,
} from "node:os";
import { basename, dirname, join } from "node:path";
import { deflateRawSync } from "node:zlib";
import {
  inspectSqliteDatabases,
  type SqliteHealthReport,
  type SqliteHealthTarget,
} from "@zero/agent-observability/sqlite-health";
import type { SecretRedactor } from "@zero/agent-secrets/redactor";
import type { BuildFingerprint } from "./diagnostics-logger.js";

export const DEFAULT_MAX_BUNDLE_LOG_BYTES = 2 * 1024 * 1024; // 单日志文件尾部 2MB
export const DEFAULT_MAX_BUNDLE_PLUGIN_LOG_BYTES = 512 * 1024; // 单插件日志尾部 512KB
export const MAX_INCLUDED_MINIDUMPS = 3;
export const DEFAULT_MAX_TOTAL_MINIDUMP_BYTES = 30 * 1024 * 1024; // 30MB

/** 仅允许白名单诊断通道日志及滚动分片进入 logs/ */
const ALLOWED_LOG_FILENAME_RE = /^(main|worker|renderer|updater|remote)\.jsonl(\.[1-4])?$/;

/** 插件元数据中强制脱敏的敏感键名 */
const SENSITIVE_META_KEY_RE =
  /(secret|token|password|passwd|api[_-]?key|private[_-]?key|cookie|sid|auth|credential)/i;

// ─────────────────────────────────────────────────────────────────────────────
// 零依赖标准 PKZIP 2.0 写入器（node:zlib DEFLATE + IEEE CRC32）
// ─────────────────────────────────────────────────────────────────────────────

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getUTCFullYear());
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

export interface ZipEntryInput {
  readonly name: string;
  readonly data: Buffer | string;
  /** true 时使用 STORE（方法 0，适合已压缩或大型二进制）；默认使用 DEFLATE（方法 8） */
  readonly store?: boolean;
}

/** 生成标准 PKZIP 2.0 缓冲（UTF-8 文件名 + DEFLATE/STORE + CRC32） */
export function createZipBuffer(entries: readonly ZipEntryInput[], mtime = new Date()): Buffer {
  const { dosTime, dosDate } = dosDateTime(mtime);
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanName = entry.name.replace(/^\/+/, "").replace(/\\/g, "/");
    const nameBuf = Buffer.from(cleanName, "utf8");
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const checksum = crc32(rawBuf);

    let method = 0;
    let compressedBuf = rawBuf;
    if (!entry.store && rawBuf.length > 0) {
      const deflated = deflateRawSync(rawBuf, { level: 6 });
      if (deflated.length < rawBuf.length) {
        method = 8;
        compressedBuf = deflated;
      }
    }

    // Local File Header (30 bytes + name)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressedBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, compressedBuf);

    // Central Directory Header (46 bytes + name)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressedBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative local header offset

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressedBuf.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

// ─────────────────────────────────────────────────────────────────────────────
// 脱敏与环境摘要辅助函数
// ─────────────────────────────────────────────────────────────────────────────

function shortHash(prefix: string, value: string): string {
  const hex = createHash("sha256").update(value.trim().toLowerCase(), "utf8").digest("hex").slice(0, 8);
  return `${prefix}#${hex}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function resolveCurrentUsername(explicit?: string): string | null {
  if (explicit && explicit.trim().length > 0) return explicit.trim();
  const envUser = process.env.USERNAME || process.env.USER;
  if (envUser && envUser.trim().length > 0) return envUser.trim();
  try {
    const info = userInfo();
    return info.username || null;
  } catch {
    return null;
  }
}

/** 替换文本中的用户主目录路径与操作系统用户目录段（兼容 Windows 与 POSIX） */
export function sanitizeDiagnosticPath(
  text: string,
  options: { homeDir?: string; username?: string | null } = {},
): string {
  if (!text) return text;
  let out = text;
  const home = options.homeDir ?? osHomedir();
  if (home && home.length > 1) {
    const normalizedHome = home.replace(/[\\/]+$/, "");
    const winHome = normalizedHome.replace(/\//g, "\\");
    const variants = new Set<string>([
      normalizedHome,
      normalizedHome.replace(/\\/g, "/"),
      winHome,
      winHome.replace(/\\/g, "\\\\"),
    ]);
    // 长路径优先替换（JSON 双反斜杠长于单反斜杠，避免先替单反斜杠残留多余反斜杠）
    for (const v of [...variants].sort((a, b) => b.length - a.length)) {
      if (v.length <= 1) continue;
      const re = new RegExp(escapeRegExp(v), "gi");
      out = out.replace(re, "~");
    }
  }
  // 常见多平台用户目录模式回退兜底（含 Windows 单/双反斜杠、macOS /Users/<name>、Linux /home/<name>）
  out = out.replace(/([A-Za-z]:\\\\Users\\\\)[^\\/\s"']+/gi, "$1<user>");
  out = out.replace(/([A-Za-z]:\\Users\\)[^\\/\s"']+/gi, "$1<user>");
  out = out.replace(/([A-Za-z]:\/Users\/)[^\\/\s"']+/gi, "$1<user>");
  out = out.replace(/(\/(?:Users|home)\/)[^/\s"']+/g, "$1<user>");

  if (options.username && options.username.length >= 2) {
    // 仅替换典型环境变量/用户路径形态，避免误伤通用英文单词
    const userRe = new RegExp(`(\\b(?:USERNAME|USER|LOGNAME)=)${escapeRegExp(options.username)}\\b`, "gi");
    out = out.replace(userRe, "$1<user>");
  }
  return out;
}

export interface RemoteTopologyEntry {
  readonly kind: "ssh" | "wsl" | string;
  readonly host?: string;
  readonly ip?: string;
  readonly username?: string;
  readonly distro?: string;
  readonly arch?: string;
  readonly status?: string;
}

export interface SanitizedRemoteTopologyEntry {
  readonly kind: string;
  readonly host?: string;
  readonly ip?: string;
  readonly username?: string;
  readonly distro?: string;
  readonly arch?: string;
  readonly status?: string;
}

/** 远端 SSH/WSL 拓扑脱敏：主机名与 IP 不可逆短哈希，用户名掩码 */
export function maskRemoteTopology(
  entries: readonly RemoteTopologyEntry[],
): SanitizedRemoteTopologyEntry[] {
  return entries.map((item) => ({
    kind: item.kind,
    ...(item.host ? { host: shortHash("host", item.host) } : {}),
    ...(item.ip ? { ip: shortHash("ip", item.ip) } : {}),
    ...(item.username ? { username: "<redacted>" } : {}),
    ...(item.distro ? { distro: item.distro } : {}),
    ...(item.arch ? { arch: item.arch } : {}),
    ...(item.status ? { status: item.status } : {}),
  }));
}

function scrubSensitiveMeta(
  value: unknown,
  redact: (s: string) => string,
  pathOpts: { homeDir?: string; username?: string | null },
  depth = 0,
): unknown {
  if (typeof value === "string") {
    return redact(sanitizeDiagnosticPath(value, pathOpts));
  }
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (depth > 6) return "[MaxDepth]";
  if (Array.isArray(value)) {
    return value.map((item) => scrubSensitiveMeta(item, redact, pathOpts, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (SENSITIVE_META_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = scrubSensitiveMeta(v, redact, pathOpts, depth + 1);
      }
    }
    return out;
  }
  return redact(String(value));
}

function readTailUtf8(filePath: string, maxBytes: number): { content: string; truncated: boolean } {
  const st = statSync(filePath);
  if (st.size === 0) return { content: "", truncated: false };
  const toRead = Math.min(st.size, maxBytes);
  const startOffset = Math.max(0, st.size - toRead);
  const buf = Buffer.alloc(toRead);
  const fd = openSync(filePath, "r");
  try {
    readSync(fd, buf, 0, toRead, startOffset);
  } finally {
    closeSync(fd);
  }
  let text = buf.toString("utf8");
  const truncated = startOffset > 0;
  if (truncated) {
    // 尾部截断时对齐到第一条完整换行，避免破坏 JSONL 首行
    const firstNl = text.indexOf("\n");
    if (firstNl >= 0) {
      text = text.slice(firstNl + 1);
    }
  }
  return { content: text, truncated };
}

function sanitizePluginDirSegment(id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
  return safe || "plugin";
}

function collectRecentMinidumps(
  crashDumpsDir: string,
  maxCount: number,
  maxTotalBytes: number,
): Array<{ name: string; fullPath: string; size: number }> {
  if (!existsSync(crashDumpsDir)) return [];
  const searchDirs = [
    crashDumpsDir,
    join(crashDumpsDir, "completed"),
    join(crashDumpsDir, "reports"),
  ];
  const candidates: Array<{ name: string; fullPath: string; mtimeMs: number; size: number }> = [];
  const seenPaths = new Set<string>();

  for (const dir of searchDirs) {
    if (!existsSync(dir)) continue;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.toLowerCase().endsWith(".dmp")) continue;
      const fullPath = join(dir, name);
      if (seenPaths.has(fullPath)) continue;
      seenPaths.add(fullPath);
      try {
        const st = lstatSync(fullPath);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        candidates.push({ name, fullPath, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        /* ignore */
      }
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const selected: Array<{ name: string; fullPath: string; size: number }> = [];
  const usedNames = new Set<string>();
  let totalBytes = 0;

  for (const item of candidates) {
    if (selected.length >= maxCount) break;
    if (totalBytes + item.size > maxTotalBytes) continue;
    let finalName = basename(item.name).replace(/[^a-zA-Z0-9._-]/g, "_");
    let suffix = 1;
    while (usedNames.has(finalName)) {
      finalName = `${finalName.replace(/\.dmp$/i, "")}-${suffix++}.dmp`;
    }
    usedNames.add(finalName);
    totalBytes += item.size;
    selected.push({ name: finalName, fullPath: item.fullPath, size: item.size });
  }
  return selected;
}

// ─────────────────────────────────────────────────────────────────────────────
// 导出诊断包主入口
// ─────────────────────────────────────────────────────────────────────────────

export interface PluginDiagnosticEntry {
  readonly id: string;
  readonly version?: string;
  readonly status?: string;
  readonly enabled?: boolean;
  readonly meta?: Record<string, unknown>;
  /** 可选插件滚动日志文件路径（如 <dataRoot>/plugins-data/<id>/logs/plugin.log） */
  readonly logPath?: string;
}

export interface PluginDiagnosticsProvider {
  collect(): Promise<readonly PluginDiagnosticEntry[]> | readonly PluginDiagnosticEntry[];
}

export interface ExportDiagnosticBundleOptions {
  readonly dataRoot: string;
  readonly fingerprint: BuildFingerprint;
  /** 强制双层脱敏器（导出时对全部日志与文本产物二次脱敏） */
  readonly redactor: Pick<SecretRedactor, "redact">;
  /** 输出完整 ZIP 文件路径（与 outputDir 二选一；若两者都提供优先 outputPath） */
  readonly outputPath?: string;
  /** 输出目录（按 <product>-diag-<YYYYMMDD-HHmmss>.zip 命名） */
  readonly outputDir?: string;
  /** 待只读体检的 SQLite 库列表（缺省自动检查 <dataRoot>/observability/events.sqlite） */
  readonly sqliteDatabases?: readonly SqliteHealthTarget[];
  /** 可选插件诊断提供方（Zero 接入；无插件或 Code Studio 省略即优雅跳过） */
  readonly pluginDiagProvider?: PluginDiagnosticsProvider;
  /** 附加环境信息（安装形态、远端拓扑——内部强制脱敏） */
  readonly environment?: {
    readonly installType?: string;
    readonly remoteTopology?: readonly RemoteTopologyEntry[];
    readonly extra?: Record<string, unknown>;
  };
  /** 本地 crashDumps 目录（仅在 includeMinidumps && minidumpConfirmed 均为 true 时读取） */
  readonly crashDumpsDir?: string;
  /**
   * 硬红线：默认恒为 false，绝不包含任何 .dmp。
   * 仅当显式传入 includeMinidumps: true 且 minidumpConfirmed: true 时，
   * 方可附带最近至多 3 个 .dmp 文件至 crash-dumps/。
   */
  readonly includeMinidumps?: boolean;
  readonly minidumpConfirmed?: boolean;
  readonly maxLogFileBytes?: number;
  readonly maxPluginLogBytes?: number;
  readonly maxTotalMinidumpBytes?: number;
  readonly now?: () => Date;
  readonly homeDir?: string;
  readonly username?: string;
}

export interface ExportDiagnosticBundleResult {
  readonly outputPath: string;
  readonly sizeBytes: number;
  readonly entries: string[];
  readonly includedMinidumps: string[];
  readonly sqliteHealth: SqliteHealthReport[];
}

export function formatDiagnosticBundleFilename(product: string, date = new Date()): string {
  const safeProduct = product.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "app";
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
  return `${safeProduct}-diag-${stamp}.zip`;
}

function assertBundleSafetyRedlines(
  entries: readonly ZipEntryInput[],
  allowMinidumps: boolean,
): void {
  for (const entry of entries) {
    const lower = entry.name.toLowerCase();
    if (lower.includes("secrets.enc") || lower.endsWith(".sqlite") || lower.endsWith(".sqlite-wal")) {
      throw new Error(`Diagnostic bundle redline violation: forbidden file ${entry.name}`);
    }
    if (/\.(ts|tsx|mts|cts|js|mjs|cjs|jsc|map)$/.test(lower)) {
      throw new Error(`Diagnostic bundle redline violation: source/code file ${entry.name}`);
    }
    if (!allowMinidumps && (lower.endsWith(".dmp") || lower.startsWith("crash-dumps/"))) {
      throw new Error(`Diagnostic bundle redline violation: minidump not permitted (${entry.name})`);
    }
  }
}

export async function exportDiagnosticBundle(
  options: ExportDiagnosticBundleOptions,
): Promise<ExportDiagnosticBundleResult> {
  const nowDate = options.now ? options.now() : new Date();
  const outputPath =
    options.outputPath ??
    join(
      options.outputDir ?? options.dataRoot,
      formatDiagnosticBundleFilename(options.fingerprint.product, nowDate),
    );
  const pathOpts = {
    homeDir: options.homeDir ?? osHomedir(),
    username: resolveCurrentUsername(options.username),
  };
  const redactText = (text: string): string =>
    options.redactor.redact(sanitizeDiagnosticPath(text, pathOpts));

  const maxLogBytes = Math.max(4096, Math.floor(options.maxLogFileBytes ?? DEFAULT_MAX_BUNDLE_LOG_BYTES));
  const maxPluginLogBytes = Math.max(
    4096,
    Math.floor(options.maxPluginLogBytes ?? DEFAULT_MAX_BUNDLE_PLUGIN_LOG_BYTES),
  );
  const maxTotalMinidumpBytes = Math.max(
    1024,
    Math.floor(options.maxTotalMinidumpBytes ?? DEFAULT_MAX_TOTAL_MINIDUMP_BYTES),
  );

  const entries: ZipEntryInput[] = [];

  // 1. build-fingerprint.json
  const fingerprintJson = redactText(JSON.stringify(options.fingerprint, null, 2) + "\n");
  entries.push({ name: "build-fingerprint.json", data: fingerprintJson });

  // 2. logs/*.jsonl（严格白名单 + 强制二次脱敏复检）
  const logsDir = join(options.dataRoot, "logs");
  if (existsSync(logsDir)) {
    let files: string[] = [];
    try {
      files = readdirSync(logsDir).filter((f) => ALLOWED_LOG_FILENAME_RE.test(f)).sort();
    } catch {
      files = [];
    }
    for (const fileName of files) {
      const fullPath = join(logsDir, fileName);
      try {
        const st = lstatSync(fullPath);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        const { content } = readTailUtf8(fullPath, maxLogBytes);
        entries.push({
          name: `logs/${fileName}`,
          data: redactText(content),
        });
      } catch {
        /* 跳过不可读日志，不中断导出 */
      }
    }
  }

  // 3. plugins/（可选，仅在提供 provider 且有插件时写入；无插件优雅跳过）
  if (options.pluginDiagProvider) {
    let pluginEntries: readonly PluginDiagnosticEntry[] = [];
    try {
      pluginEntries = await options.pluginDiagProvider.collect();
    } catch {
      pluginEntries = [];
    }
    if (pluginEntries.length > 0) {
      const summary = pluginEntries.map((p) => ({
        id: p.id,
        ...(p.version !== undefined ? { version: p.version } : {}),
        ...(p.status !== undefined ? { status: p.status } : {}),
        ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
        ...(p.meta !== undefined
          ? { meta: scrubSensitiveMeta(p.meta, options.redactor.redact, pathOpts) }
          : {}),
      }));
      entries.push({
        name: "plugins/summary.json",
        data: redactText(JSON.stringify(summary, null, 2) + "\n"),
      });

      for (const p of pluginEntries) {
        if (!p.logPath || !existsSync(p.logPath)) continue;
        try {
          const st = lstatSync(p.logPath);
          if (!st.isFile() || st.isSymbolicLink()) continue;
          const { content } = readTailUtf8(p.logPath, maxPluginLogBytes);
          const safeId = sanitizePluginDirSegment(p.id);
          entries.push({
            name: `plugins/${safeId}/plugin.log`,
            data: redactText(content),
          });
        } catch {
          /* 跳过不可读插件日志 */
        }
      }
    }
  }

  // 4. environment.json（严禁暴露用户名、未脱敏路径或明文 SSH/IP）
  const envPayload = {
    collectedAt: nowDate.toISOString(),
    os: {
      platform: process.platform,
      release: osRelease(),
      arch: process.arch,
      cpuCount: osCpus().length,
      totalMemBytes: totalmem(),
      freeMemBytes: freemem(),
    },
    runtime: {
      nodeVersion: process.version,
      electronVersion: options.fingerprint.electronVersion,
      v8Version: process.versions.v8 ?? "unknown",
    },
    installType: options.environment?.installType ?? "unknown",
    dataRoot: sanitizeDiagnosticPath(options.dataRoot, pathOpts),
    ...(options.environment?.remoteTopology
      ? { remoteTopology: maskRemoteTopology(options.environment.remoteTopology) }
      : {}),
    ...(options.environment?.extra
      ? { extra: scrubSensitiveMeta(options.environment.extra, options.redactor.redact, pathOpts) }
      : {}),
  };
  entries.push({
    name: "environment.json",
    data: redactText(JSON.stringify(envPayload, null, 2) + "\n"),
  });

  // 5. sqlite-health.json（严格只读元数据：quick_check + 体积 + 表行数，零行正文）
  const sqliteTargets: readonly SqliteHealthTarget[] = options.sqliteDatabases ?? [
    { label: "observability", dbPath: join(options.dataRoot, "observability", "events.sqlite") },
  ];
  const sqliteHealth = inspectSqliteDatabases(sqliteTargets);
  entries.push({
    name: "sqlite-health.json",
    data: redactText(JSON.stringify(sqliteHealth, null, 2) + "\n"),
  });

  // 6. crash-dumps/*.dmp（硬红线：仅当 includeMinidumps === true && minidumpConfirmed === true 时附带至多 3 个）
  const allowMinidumps = options.includeMinidumps === true && options.minidumpConfirmed === true;
  const includedMinidumps: string[] = [];
  if (allowMinidumps && options.crashDumpsDir) {
    const dumps = collectRecentMinidumps(
      options.crashDumpsDir,
      MAX_INCLUDED_MINIDUMPS,
      maxTotalMinidumpBytes,
    );
    for (const d of dumps) {
      try {
        const fd = openSync(d.fullPath, "r");
        const buf = Buffer.alloc(d.size);
        try {
          let offset = 0;
          while (offset < d.size) {
            const read = readSync(fd, buf, offset, d.size - offset, offset);
            if (read <= 0) break;
            offset += read;
          }
        } finally {
          closeSync(fd);
        }
        const entryName = `crash-dumps/${d.name}`;
        entries.push({ name: entryName, data: buf, store: true });
        includedMinidumps.push(entryName);
      } catch {
        /* 跳过不可读 dmp */
      }
    }
  }

  assertBundleSafetyRedlines(entries, allowMinidumps);

  const zipBuf = createZipBuffer(entries, nowDate);
  const outDir = dirname(outputPath);
  mkdirSync(outDir, { recursive: true });
  const tmpPath = `${outputPath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmpPath, zipBuf, { mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      /* ignore */
    }
  }
  renameSync(tmpPath, outputPath);

  return {
    outputPath,
    sizeBytes: zipBuf.length,
    entries: entries.map((e) => e.name),
    includedMinidumps,
    sqliteHealth,
  };
}
