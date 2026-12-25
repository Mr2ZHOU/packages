/**
 * tools/archive.ts — Pure-Node read-only archive and streaming log-query tools:
 *   - archive_list
 *   - archive_read
 *   - log_query
 *
 * Works without external Shell/Python processes, without unpacking to disk, and
 * without mutating source ZIP/log files.
 */

import { resolve } from "node:path";
import type { FileReadGate, Tool, ToolResult } from "@zero/agent-types";
import {
  DEFAULT_ARCHIVE_LINE_LIMIT,
  DEFAULT_ARCHIVE_PAGE_MAX_BYTES,
  listArchiveEntries,
  readArchiveEntry,
  type ArchiveEncoding,
} from "../archive-ops.js";
import { queryLogs } from "../log-query.js";
import { translatePath } from "../platform.js";

export interface CreateArchiveToolsOptions {
  /** Optional read-path gate (workspace / sensitive path boundary check). */
  fileReadGate?: FileReadGate;
  /** Optional custom path validator (throws on denied/sensitive paths). */
  validatePath?: (resolvedPath: string) => Promise<void> | void;
  /** Optional AbortSignal resolver for cancellation propagation. */
  getSignal?: () => AbortSignal | undefined;
}

const VALID_ENCODINGS = new Set<ArchiveEncoding>(["auto", "utf-8", "utf-16le", "gb18030", "latin1"]);

async function resolveAndValidatePath(rawPath: string, options: CreateArchiveToolsOptions): Promise<string> {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    throw new Error("无效的文件路径");
  }
  const translated = translatePath(rawPath.trim());
  const absPath = resolve(translated);
  if (options.fileReadGate) {
    const scope = options.fileReadGate.checkPath(absPath);
    if (scope === "external") {
      const decision = await options.fileReadGate.requestApproval(absPath);
      if (decision === "deny") {
        throw new Error(`路径不允许读取（超出工作区）：${absPath}`);
      }
    }
  }
  if (options.validatePath) {
    await options.validatePath(absPath);
  }
  return absPath;
}

export function createArchiveListTool(options: CreateArchiveToolsOptions = {}): Tool {
  return {
    definition: {
      name: "archive_list",
      description:
        "Read-only tool to list members inside a local .zip or .gz archive without spawning Shell/Python, unpacking to disk, or modifying the original file. Returns member paths, uncompressed sizes, compressed sizes, and timestamps.",
      input_schema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Path to the .zip or .gz archive file.",
          },
          maxEntries: {
            type: "number",
            description: "Maximum entries to enumerate (default and max 1000).",
          },
        },
        required: ["path"],
      },
    },
    execute: async (params): Promise<ToolResult> => {
      try {
        const absPath = await resolveAndValidatePath(params.path as string, options);
        const maxEntries = typeof params.maxEntries === "number" ? params.maxEntries : undefined;
        const data = await listArchiveEntries(absPath, {
          ...(maxEntries !== undefined ? { maxEntries } : {}),
          signal: options.getSignal?.(),
        });
        return { success: true, data };
      } catch (error) {
        return {
          success: false,
          data: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}

export function createArchiveReadTool(options: CreateArchiveToolsOptions = {}): Tool {
  return {
    definition: {
      name: "archive_read",
      description:
        "Read-only tool to stream paginated lines (or tail lines) from a text member inside a local .zip or .gz archive without Shell/Python or unpacking to disk. Auto-detects UTF-8, UTF-16LE, and GB18030 encoding; caps each page to 64 KiB. For multi-file .zip archives, call archive_list first and pass the member path in `entry` (single-file .zip and .gz auto-select the sole member); to search or aggregate across multiple members/ZIPs directly, prefer `log_query`.",
      input_schema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Path to the .zip or .gz archive file.",
          },
          entry: {
            type: "string",
            description: "Member path inside a multi-file ZIP archive (from archive_list). Optional for single-file .zip and .gz.",
          },
          startLine: {
            type: "number",
            description: "1-based starting line number (default 1). Ignored when tail=true.",
          },
          limit: {
            type: "number",
            description: `Maximum lines to return (default ${DEFAULT_ARCHIVE_LINE_LIMIT}, max 2000).`,
          },
          tail: {
            type: "boolean",
            description: "When true, read the last `limit` lines of the member.",
          },
          encoding: {
            type: "string",
            enum: ["auto", "utf-8", "utf-16le", "gb18030", "latin1"],
            description: "Text encoding override (default 'auto').",
          },
        },
        required: ["path"],
      },
    },
    execute: async (params): Promise<ToolResult> => {
      try {
        const absPath = await resolveAndValidatePath(params.path as string, options);
        const rawEntry =
          typeof params.entry === "string" ? params.entry
          : typeof params.entryPath === "string" ? params.entryPath
          : typeof params.member === "string" ? params.member
          : typeof params.file === "string" ? params.file
          : undefined;
        const entry = rawEntry;
        const startLine = typeof params.startLine === "number" ? params.startLine : undefined;
        const limit = typeof params.limit === "number" ? params.limit : undefined;
        const tail = params.tail === true;
        const rawEncoding = typeof params.encoding === "string" ? params.encoding : "auto";
        if (!VALID_ENCODINGS.has(rawEncoding as ArchiveEncoding)) {
          return { success: false, data: null, error: `不支持的编码：${rawEncoding}` };
        }
        const data = await readArchiveEntry(absPath, entry, {
          ...(startLine !== undefined ? { startLine } : {}),
          ...(limit !== undefined ? { limit } : {}),
          tail,
          encoding: rawEncoding as ArchiveEncoding,
          maxBytes: DEFAULT_ARCHIVE_PAGE_MAX_BYTES,
          signal: options.getSignal?.(),
        });
        return { success: true, data };
      } catch (error) {
        return {
          success: false,
          data: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}

export function createLogQueryTool(options: CreateArchiveToolsOptions = {}): Tool {
  return {
    definition: {
      name: "log_query",
      description:
        "Read-only streaming log search and aggregation across one or more local log files, .gz files, and .zip archives without Shell/Python or unpacking to disk. Ideal for checking version lines, filtering errors/time ranges, and aggregating counts + first/last timestamps by capture group (e.g. request_id).",
      input_schema: {
        type: "object",
        properties: {
          paths: {
            type: "array",
            items: { type: "string" },
            description: "List of .zip, .gz, or plain-text log file paths to scan.",
          },
          entryGlob: {
            type: "string",
            description: "Optional glob filter for ZIP member paths or filenames (e.g. '*.log', 'server/*.txt').",
          },
          pattern: {
            type: "string",
            description: "Optional literal substring or regex pattern to match lines.",
          },
          regex: {
            type: "boolean",
            description: "Treat `pattern` as a regular expression when true (default false).",
          },
          caseInsensitive: {
            type: "boolean",
            description: "Case-insensitive matching for `pattern` and `groupByRegex` (default false).",
          },
          groupByRegex: {
            type: "string",
            description: "Optional regex whose capture group aggregates matched lines (e.g. 'request_id=([A-Za-z0-9_-]+)').",
          },
          groupIndex: {
            type: "number",
            description: "Capture group index for `groupByRegex` (default 1).",
          },
          timeRange: {
            type: "object",
            properties: {
              from: { type: "string", description: "Start timestamp (ISO-8601 or YYYY-MM-DD HH:MM:SS)." },
              to: { type: "string", description: "End timestamp (ISO-8601 or YYYY-MM-DD HH:MM:SS)." },
            },
          },
          contextLines: {
            type: "number",
            description: "Context lines (0-5) before and after each returned sample match.",
          },
          topN: {
            type: "number",
            description: "Maximum aggregated groups to return sorted by count descending (default 20, max 200).",
          },
          maxMatches: {
            type: "number",
            description: "Maximum sample matching lines to return (default 50, max 200). Group counts still cover all scanned lines.",
          },
          maxScanBytes: {
            type: "number",
            description: "Maximum total bytes to scan across inputs (default 64 MiB, max 128 MiB).",
          },
          timeoutMs: {
            type: "number",
            description: "Maximum wall-clock scan duration in ms (default 15000, max 60000).",
          },
          encoding: {
            type: "string",
            enum: ["auto", "utf-8", "utf-16le", "gb18030", "latin1"],
            description: "Text encoding override (default 'auto').",
          },
        },
        required: ["paths"],
      },
    },
    execute: async (params): Promise<ToolResult> => {
      try {
        const rawPaths = params.paths;
        if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
          return { success: false, data: null, error: "paths 必须为非空文件路径数组" };
        }
        const resolvedPaths: string[] = [];
        for (const item of rawPaths) {
          if (typeof item !== "string") {
            return { success: false, data: null, error: "paths 中的每一项必须为字符串" };
          }
          resolvedPaths.push(await resolveAndValidatePath(item, options));
        }
        const rawEncoding = typeof params.encoding === "string" ? params.encoding : "auto";
        if (!VALID_ENCODINGS.has(rawEncoding as ArchiveEncoding)) {
          return { success: false, data: null, error: `不支持的编码：${rawEncoding}` };
        }
        const rawTimeRange = params.timeRange;
        const timeRange = rawTimeRange && typeof rawTimeRange === "object" && !Array.isArray(rawTimeRange)
          ? {
              ...(typeof (rawTimeRange as Record<string, unknown>).from === "string" ? { from: (rawTimeRange as Record<string, unknown>).from as string } : {}),
              ...(typeof (rawTimeRange as Record<string, unknown>).to === "string" ? { to: (rawTimeRange as Record<string, unknown>).to as string } : {}),
            }
          : undefined;
        const data = await queryLogs(resolvedPaths, {
          ...(typeof params.entryGlob === "string" ? { entryGlob: params.entryGlob } : {}),
          ...(typeof params.pattern === "string" ? { pattern: params.pattern } : {}),
          regex: params.regex === true,
          caseInsensitive: params.caseInsensitive === true,
          ...(typeof params.groupByRegex === "string" ? { groupByRegex: params.groupByRegex } : {}),
          ...(typeof params.groupIndex === "number" ? { groupIndex: params.groupIndex } : {}),
          ...(timeRange && (timeRange.from || timeRange.to) ? { timeRange } : {}),
          ...(typeof params.contextLines === "number" ? { contextLines: params.contextLines } : {}),
          ...(typeof params.topN === "number" ? { topN: params.topN } : {}),
          ...(typeof params.maxMatches === "number" ? { maxMatches: params.maxMatches } : {}),
          ...(typeof params.maxScanBytes === "number" ? { maxScanBytes: params.maxScanBytes } : {}),
          ...(typeof params.timeoutMs === "number" ? { timeoutMs: params.timeoutMs } : {}),
          encoding: rawEncoding as ArchiveEncoding,
          signal: options.getSignal?.(),
        });
        return { success: true, data };
      } catch (error) {
        return {
          success: false,
          data: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}

export function createArchiveTools(options: CreateArchiveToolsOptions = {}): Tool[] {
  return [
    createArchiveListTool(options),
    createArchiveReadTool(options),
    createLogQueryTool(options),
  ];
}
