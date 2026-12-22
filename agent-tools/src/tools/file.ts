import { existsSync } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import type { Tool, FileReadGate, FileEditGate, SandboxGate, ToolResultImage } from "@zero/agent-types";
import { getSandboxGate } from "@zero/agent-types";
import { getPlatform, isBareUncServerRoot, translatePath } from "../platform.js";
import {
  readFileContent,
  writeFileContent,
  editFile as editFileOp,
  listDir,
  makeDirectory,
  diffFiles,
} from "../file-ops.js";
import { createRemoteFileOps } from "../remote/remote-file-ops.js";
import type { RemoteEnvironment, RemoteShellResolver } from "../remote/types.js";

export interface CreateFileToolsOptions {
  /** 文件读取门控（workspace 检查） */
  fileReadGate?: FileReadGate;
  /** 文件编辑门控 /diff 门控 */
  fileEditGate?: FileEditGate;
  /** 远程 shell 执行能力（可选）。注入后 file_* 工具支持 `environment` 参数，切到远程文件操作。 */
  remote?: RemoteShellResolver;
  /** 沙盒审批器；远程文件操作时请求用户确认 */
  sandbox?: SandboxGate;
  /**
   * 工具编辑下沉接缝（code-studio-services-impl 预留，首版不实装）。
   * 注入后 file_write/file_edit 本地写盘成功时回调 onToolEdit——宿主
   * （装配层）用它把工具编辑同步进 DocumentService（undo 栈/版本号）。
   * 缺省 undefined：保持现状直写磁盘，零回归。
   * 依赖方向：平台（agent-tools）不能依赖产品（DocumentService），
   * 故以接口注入；接口形状取最小面（path + 前后文本）。
   */
  editSink?: FileEditSink;
}

/**
 * 工具编辑下沉接缝（见 CreateFileToolsOptions.editSink）。
 * onToolEdit 在写盘成功后调用；抛错仅记日志不回滚写盘（磁盘已是真相源）。
 */
export interface FileEditSink {
  onToolEdit(path: string, oldText: string | null, newText: string): Promise<void>;
}

function parseRemote(ctx: Record<string, unknown>): RemoteShellResolver | undefined {
  const r = ctx.remote;
  return typeof r === "object" && r !== null && typeof (r as RemoteShellResolver).resolve === "function"
    ? (r as RemoteShellResolver)
    : undefined;
}

/**
 * 解析本次调用应使用的远程环境，三层回退：
 * 1) 工具显式 environment 参数（id 或 name）—— 显式但未知时返回 error（保持原语义）
 * 2) 会话当前环境（provider.resolve() 缺省入参时自行回退 activeHostId）
 * 3) 本地（env 为 null，由调用方走本地分支）
 *
 * 关键点：省略 environment 时也必须调用 resolve()，
 * 否则「Desktop 当前选中远程主机」永远不会生效，工具会误落回本地文件系统。
 */
async function resolveCurrentEnv(
  remote: RemoteShellResolver,
  environment: string | undefined,
): Promise<{ env: RemoteEnvironment | null; error?: string }> {
  if (environment) {
    try {
      const env = await remote.resolve(environment);
      if (!env) {
        return { env: null, error: `unknown remote environment '${environment}'` };
      }
      return { env };
    } catch (e) {
      return { env: null, error: e instanceof Error ? e.message : String(e) };
    }
  }
  try {
    const env = await remote.resolve(undefined);
    return { env: env ?? null };
  } catch (e) {
    return { env: null, error: e instanceof Error ? e.message : String(e) };
  }
}

function buildEnvironmentProperty(remote: RemoteShellResolver | undefined): Record<string, unknown> {
  if (!remote) return {};
  const desc = "Optional: target a remote SSH environment by host id or name. Omit to use session current environment (fallback to local if none).";
  const listSync = remote.listSync?.() ?? [];
  if (listSync.length > 0) {
    const enumValues: string[] = [];
    for (const item of listSync) {
      if (item.id && !enumValues.includes(item.id)) enumValues.push(item.id);
      if (item.name && !enumValues.includes(item.name)) enumValues.push(item.name);
    }
    if (enumValues.length > 0) {
      return { type: "string", description: desc, enum: enumValues };
    }
  }
  return { type: "string", description: desc };
}

const MAX_STANDALONE_IMAGE_BYTES = 8 * 1024 * 1024;
type SupportedImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

function detectStandaloneImageMime(bytes: Buffer): SupportedImageMime | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a")) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return undefined;
}

async function tryReadStandaloneImage(localPath: string): Promise<{
  data: Record<string, unknown>;
  images?: ToolResultImage[];
} | null> {
  let info;
  try {
    info = await stat(localPath);
  } catch {
    return null;
  }
  if (!info.isFile() || info.size < 3) return null;
  const fh = await open(localPath, "r");
  let header: Buffer;
  try {
    header = Buffer.alloc(16);
    const { bytesRead } = await fh.read(header, 0, 16, 0);
    header = header.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
  const mimeType = detectStandaloneImageMime(header);
  if (!mimeType) return null;
  if (info.size > MAX_STANDALONE_IMAGE_BYTES) {
    return {
      data: {
        path: localPath,
        kind: "image",
        mimeType,
        size: info.size,
        skippedVision: true,
        note: `图片大小 ${(info.size / (1024 * 1024)).toFixed(2)} MiB 超过 8 MiB 多模态直传上限，未附带图像内容。`,
      },
    };
  }
  const buf = await readFile(localPath);
  return {
    data: {
      path: localPath,
      kind: "image",
      mimeType,
      size: buf.byteLength,
      note: "已读取本地图片文件；若当前模型支持视觉多模态（vision），图片内容已自动附带供直接查看分析。",
    },
    images: [{
      mediaType: mimeType,
      data: buf.toString("base64"),
      label: basename(localPath),
    }],
  };
}

export function createFileTools(opts: CreateFileToolsOptions = {}): Tool[] {
  const { fileReadGate, fileEditGate } = opts;
  const remote = opts.remote ?? undefined;
  const sandbox = opts.sandbox ?? undefined;
  const editSink = opts.editSink ?? undefined;
  const envProp = buildEnvironmentProperty(remote);

  const fileRead: Tool = {
    definition: {
      name: "file_read",
      description:
        "Read a file by absolute path - prefer this over shell_exec cat/type/Get-Content. " +
        "Returns text content with chunk metadata (totalLines, hasMore, nextOffset) for paginated reads; " +
        "use offset + limit for streaming large files. " +
        "Also supports reading standalone local image files (PNG/JPEG/WEBP/GIF) for direct multimodal visual inspection when the active model supports vision. " +
        "Auto-detects file encoding (UTF-8 / GBK / Latin1); pass encoding param to override. " +
        "Works on Windows (git bash paths), WSL, and Linux.",
      input_schema: {
        type: "object",
        properties: {
          ...(remote ? { environment: envProp } : {}),
          path: { type: "string", description: "Absolute path to the file" },
          offset: { type: "number", description: "Start line number (1-based, optional)" },
          limit: { type: "number", description: "Number of lines to read (optional)" },
          encoding: {
            type: "string",
            enum: ["auto", "utf-8", "gbk", "latin1"],
            description: "File encoding (default: auto-detect)",
          },
        },
        required: ["path"],
      },
    },
    execute: async (params) => {
      const environment = params.environment as string | undefined;
      const filePath = params.path as string;
      const offset = (params.offset as number) || 1;
      const limit = (params.limit as number) || 0;
      const encodingMode = (params.encoding as string) || "auto";

      // 远程模式（省略 environment 时自动回退 Desktop 当前选中主机）
      if (remote) {
        const resolved = await resolveCurrentEnv(remote, environment);
        if (resolved.error) {
          return { success: false, data: null, error: resolved.error };
        }
        const env = resolved.env;
        if (env) {
          try {
            // 沙盒审批（P4：远程文件操作 + [env:hostname] 前缀）
            if (sandbox) {
              let decision;
              try {
                decision = await sandbox.check(`[env:${env.host}] read ${filePath}`, { source: "file_read:remote" });
              } catch (e) {
                return { success: false, data: null, error: `sandbox check failed: ${e instanceof Error ? e.message : String(e)}` };
              }
              if (decision.decision === "deny") {
                const reason = decision.reason ? ` (${decision.reason})` : "";
                return { success: false, data: null, error: `File read denied by user/sandbox${reason}: ${filePath}` };
              }
            }
            const result = await env.file.readFile(filePath, { offset, limit, encoding: encodingMode as any });
            return { success: true, data: result };
          } catch (e) {
            return { success: false, data: null, error: String(e) };
          } finally {
            await env.dispose().catch(() => {});
          }
        }
      }

      // 本地模式
      const localPath = translatePath(filePath);

      if (fileReadGate) {
        const scope = fileReadGate.checkPath(localPath);
        if (scope === "external") {
          const decision = await fileReadGate.requestApproval(localPath);
          if (decision === "deny") {
            return {
              success: false,
              data: null,
              error: `File read denied by user (outside workspace): ${localPath}`,
            };
          }
        }
      }

      try {
        const standaloneImage = await tryReadStandaloneImage(localPath);
        if (standaloneImage) {
          return {
            success: true,
            data: standaloneImage.data,
            ...(standaloneImage.images ? { images: standaloneImage.images } : {}),
          };
        }
        const result = await readFileContent(localPath, {
          offset,
          limit,
          encoding: encodingMode as "auto" | "utf-8" | "gbk" | "latin1",
        });
        return { success: true, data: result };
      } catch (e) {
        return { success: false, data: null, error: String(e) };
      }
    },
  };

  const fileWrite: Tool = {
    definition: {
      name: "file_write",
      description:
        "Write content to a file. Creates the file and parent directories if they don't exist. " +
        "Overwrites existing content.",
      input_schema: {
        type: "object",
        properties: {
          ...(remote ? { environment: envProp } : {}),
          path: { type: "string", description: "Absolute path to the file" },
          content: { type: "string", description: "Content to write" },
        },
        required: ["path", "content"],
      },
    },
    execute: async (params) => {
      const environment = params.environment as string | undefined;
      const filePath = params.path as string;
      const content = params.content as string;

      // 远程模式（省略 environment 时自动回退 Desktop 当前选中主机）
      if (remote) {
        const resolved = await resolveCurrentEnv(remote, environment);
        if (resolved.error) {
          return { success: false, data: null, error: resolved.error };
        }
        const env = resolved.env;
        if (env) {
          try {
            // 沙盒审批（P4：远程文件操作 + [env:hostname] 前缀）
            if (sandbox) {
              let decision;
              try {
                decision = await sandbox.check(`[env:${env.host}] write ${filePath}`, { source: "file_write:remote" });
              } catch (e) {
                return { success: false, data: null, error: `sandbox check failed: ${e instanceof Error ? e.message : String(e)}` };
              }
              if (decision.decision === "deny") {
                const reason = decision.reason ? ` (${decision.reason})` : "";
                return { success: false, data: null, error: `File write denied by user/sandbox${reason}: ${filePath}` };
              }
            }
            const result = await env.file.writeFile(filePath, content);
            return { success: true, data: result };
          } catch (e) {
            return { success: false, data: null, error: String(e) };
          } finally {
            await env.dispose().catch(() => {});
          }
        }
      }

      // 本地模式
      const localPath = translatePath(filePath);
      try {
        if (fileEditGate && fileEditGate.checkPath(localPath) === "external") {
          const decision = await fileEditGate.requestApproval(localPath);
          if (decision === "deny") {
            return {
              success: false,
              data: null,
              error: `File write denied by user (outside workspace): ${localPath}`,
            };
          }
        }
        const result = await writeFileContent(localPath, content);
        // editSink 下沉（缺省 undefined 零回归）：写盘成功后通知宿主同步 undo 栈/版本号
        if (editSink) {
          await editSink.onToolEdit(localPath, null, content).catch(() => {});
        }
        return { success: true, data: result };
      } catch (e) {
        return { success: false, data: null, error: String(e) };
      }
    },
  };

  const fileEdit: Tool = {
    definition: {
      name: "file_edit",
      description:
        "Edit a file by replacing an exact string match with new content. " +
        "By default the old_string must uniquely match a section of the file. " +
        "Set replace_all=true to replace every occurrence (e.g. for renaming a symbol). " +
        "Set create_if_missing=true with empty old_string to create a new file. " +
        "Use for surgical edits without rewriting the entire file.",
      input_schema: {
        type: "object",
        properties: {
          ...(remote ? { environment: envProp } : {}),
          path: { type: "string", description: "Absolute path to the file" },
          old_string: { type: "string", description: "Exact string to find" },
          new_string: { type: "string", description: "Replacement string" },
          replace_all: { type: "boolean", description: "Replace all occurrences (default: false)" },
          create_if_missing: {
            type: "boolean",
            description: "Create the file if it does not exist (requires empty old_string, default: false)",
          },
        },
        required: ["path", "old_string", "new_string"],
      },
    },
    execute: async (params) => {
      const environment = params.environment as string | undefined;
      const filePath = params.path as string;
      const oldStr = params.old_string as string;
      const newStr = params.new_string as string;
      const replaceAll = params.replace_all as boolean | undefined;
      const createIfMissing = params.create_if_missing as boolean | undefined;

      // 远程模式（省略 environment 时自动回退 Desktop 当前选中主机）
      if (remote) {
        const resolved = await resolveCurrentEnv(remote, environment);
        if (resolved.error) {
          return { success: false, data: null, error: resolved.error };
        }
        const env = resolved.env;
        if (env) {
          try {
            // 沙盒审批（P4：远程文件操作 + [env:hostname] 前缀）
            if (sandbox) {
              let decision;
              try {
                decision = await sandbox.check(`[env:${env.host}] edit ${filePath}`, { source: "file_edit:remote" });
              } catch (e) {
                return { success: false, data: null, error: `sandbox check failed: ${e instanceof Error ? e.message : String(e)}` };
              }
              if (decision.decision === "deny") {
                const reason = decision.reason ? ` (${decision.reason})` : "";
                return { success: false, data: null, error: `File edit denied by user/sandbox${reason}: ${filePath}` };
              }
            }
            const result = await env.file.editFile(filePath, {
              oldString: oldStr,
              newString: newStr,
              replaceAll,
              createIfMissing,
            });
            return { success: true, data: result };
          } catch (e) {
            return { success: false, data: null, error: String(e) };
          } finally {
            await env.dispose().catch(() => {});
          }
        }
      }

      // 本地模式
      const localPath = translatePath(filePath);

      if (createIfMissing && oldStr === "") {
        if (existsSync(localPath)) {
          return {
            success: false,
            data: null,
            error: "create_if_missing mode requires a non-existent file, but the file already exists",
          };
        }
        try {
          if (fileEditGate && fileEditGate.checkPath(localPath) === "external") {
            const decision = await fileEditGate.requestApproval(localPath);
            if (decision === "deny") {
              return {
                success: false,
                data: null,
                error: `File write denied by user (outside workspace): ${localPath}`,
              };
            }
          }
          const result = await editFileOp(localPath, {
            oldString: oldStr,
            newString: newStr,
            createIfMissing: true,
          });
          return { success: true, data: result };
        } catch (e) {
          return { success: false, data: null, error: String(e) };
        }
      }

      try {
        if (fileEditGate && fileEditGate.checkPath(localPath) === "external") {
          const decision = await fileEditGate.requestApproval(localPath);
          if (decision === "deny") {
            return {
              success: false,
              data: null,
              error: `File write denied by user (outside workspace): ${localPath}`,
            };
          }
        }
        const result = await editFileOp(localPath, {
          oldString: oldStr,
          newString: newStr,
          replaceAll,
        });
        // editSink 下沉（缺省 undefined 零回归）：oldText 未知传 null（宿主按重读磁盘处理）
        if (editSink) {
          await editSink.onToolEdit(localPath, null, newStr).catch(() => {});
        }
        return { success: true, data: result };
      } catch (e) {
        return { success: false, data: null, error: String(e) };
      }
    },
  };

  const listDirTool: Tool = {
    definition: {
      name: "list_directory",
      description:
        "List directory entries - prefer this over shell_exec ls/dir/Get-ChildItem for exploration. " +
        "Returns name, type (file/directory/symlink), size, modifiedTime (ISO 8601), isSymlink, and permissions. " +
        "Works on Windows, WSL, and Linux.",
      input_schema: {
        type: "object",
        properties: {
          ...(remote ? { environment: envProp } : {}),
          path: { type: "string", description: "Absolute path to the directory" },
          recursive: { type: "boolean", description: "List recursively (default: false, max depth 3)" },
        },
        required: ["path"],
      },
    },
    execute: async (params) => {
      const environment = params.environment as string | undefined;
      const dirPath = params.path as string;
      const recursive = params.recursive as boolean;

      if (remote) {
        const resolved = await resolveCurrentEnv(remote, environment);
        if (resolved.error) {
          return { success: false, data: null, error: resolved.error };
        }
        const env = resolved.env;
        if (env) {
          try {
            // 沙盒审批（P4：远程文件操作 + [env:hostname] 前缀）
            if (sandbox) {
              let decision;
              try {
                decision = await sandbox.check(`[env:${env.host}] list ${dirPath}`, { source: "list_directory:remote" });
              } catch (e) {
                return { success: false, data: null, error: `sandbox check failed: ${e instanceof Error ? e.message : String(e)}` };
              }
              if (decision.decision === "deny") {
                const reason = decision.reason ? ` (${decision.reason})` : "";
                return { success: false, data: null, error: `Directory listing denied by user/sandbox${reason}: ${dirPath}` };
              }
            }
            const result = await env.file.listDir(dirPath, recursive ? 3 : 1);
            return { success: true, data: result };
          } catch (e) {
            return { success: false, data: null, error: String(e) };
          } finally {
            await env.dispose().catch(() => {});
          }
        }
      }

      const localPath = translatePath(dirPath);

      if (getPlatform().isWindows && isBareUncServerRoot(localPath)) {
        const cleanRoot = localPath.replace(/\\+$/, "");
        return {
          success: false,
          data: null,
          error: `Cannot list bare UNC server root '${cleanRoot}' directly on Windows; specify a share/distribution path such as '${cleanRoot}\\Ubuntu\\...' (or run 'wsl -l -q' via shell_exec to list installed WSL distributions).`,
        };
      }

      if (fileReadGate) {
        const scope = fileReadGate.checkPath(localPath);
        if (scope === "external") {
          const decision = await fileReadGate.requestApproval(localPath);
          if (decision === "deny") {
            return {
              success: false,
              data: null,
              error: `Directory read denied by user (outside workspace): ${localPath}`,
            };
          }
        }
      }

      try {
        const result = await listDir(localPath, recursive ? 3 : 1);
        return { success: true, data: result };
      } catch (e) {
        return { success: false, data: null, error: String(e) };
      }
    },
  };

  const makeDirTool: Tool = {
    definition: {
      name: "make_directory",
      description:
        "Create a directory (and all parent directories if needed). " +
        "Uses native Node.js fs.mkdir with recursive=true. " +
        "Idempotent: succeeds silently if the directory already exists. " +
        "Prefer this over shell_exec mkdir -p.",
      input_schema: {
        type: "object",
        properties: {
          ...(remote ? { environment: envProp } : {}),
          path: { type: "string", description: "Absolute path to the directory to create" },
        },
        required: ["path"],
      },
    },
    execute: async (params) => {
      const environment = params.environment as string | undefined;
      const dirPath = params.path as string;

      if (remote) {
        const resolved = await resolveCurrentEnv(remote, environment);
        if (resolved.error) {
          return { success: false, data: null, error: resolved.error };
        }
        const env = resolved.env;
        if (env) {
          try {
            // 沙盒审批（P4：远程文件操作 + [env:hostname] 前缀）
            if (sandbox) {
              let decision;
              try {
                decision = await sandbox.check(`[env:${env.host}] mkdir ${dirPath}`, { source: "make_directory:remote" });
              } catch (e) {
                return { success: false, data: null, error: `sandbox check failed: ${e instanceof Error ? e.message : String(e)}` };
              }
              if (decision.decision === "deny") {
                const reason = decision.reason ? ` (${decision.reason})` : "";
                return { success: false, data: null, error: `Directory creation denied by user/sandbox${reason}: ${dirPath}` };
              }
            }
            const result = await env.file.makeDirectory(dirPath);
            return { success: true, data: result };
          } catch (e) {
            return { success: false, data: null, error: String(e) };
          } finally {
            await env.dispose().catch(() => {});
          }
        }
      }

      const localPath = translatePath(dirPath);

      if (getPlatform().isWindows && isBareUncServerRoot(localPath)) {
        const cleanRoot = localPath.replace(/\\+$/, "");
        return {
          success: false,
          data: null,
          error: `Cannot create bare UNC server root '${cleanRoot}' directly on Windows; specify a share/distribution path such as '${cleanRoot}\\Ubuntu\\...'.`,
        };
      }
      try {
        const result = await makeDirectory(localPath);
        return { success: true, data: result };
      } catch (e) {
        return { success: false, data: null, error: String(e) };
      }
    },
  };

  const fileDiffTool: Tool = {
    definition: {
      name: "file_diff",
      description:
        "Compute a unified diff between the current file content and proposed new content. " +
        "Returns additions, deletions, and the diff text. " +
        "Use this to preview changes before writing via file_write or file_edit. " +
        "Pass the full new content; the tool reads the existing file and computes the diff.",
      input_schema: {
        type: "object",
        properties: {
          ...(remote ? { environment: envProp } : {}),
          path: { type: "string", description: "Absolute path to the file" },
          new_content: { type: "string", description: "Proposed new content (full file)" },
        },
        required: ["path", "new_content"],
      },
    },
    execute: async (params) => {
      const environment = params.environment as string | undefined;
      const filePath = params.path as string;
      const newContent = params.new_content as string;

      if (remote) {
        const resolved = await resolveCurrentEnv(remote, environment);
        if (resolved.error) {
          return { success: false, data: null, error: resolved.error };
        }
        const env = resolved.env;
        if (env) {
          try {
            // 沙盒审批（P4：远程文件操作 + [env:hostname] 前缀）
            if (sandbox) {
              let decision;
              try {
                decision = await sandbox.check(`[env:${env.host}] diff ${filePath}`, { source: "file_diff:remote" });
              } catch (e) {
                return { success: false, data: null, error: `sandbox check failed: ${e instanceof Error ? e.message : String(e)}` };
              }
              if (decision.decision === "deny") {
                const reason = decision.reason ? ` (${decision.reason})` : "";
                return { success: false, data: null, error: `File diff denied by user/sandbox${reason}: ${filePath}` };
              }
            }
            const result = await env.file.diff(filePath, newContent);
            return { success: true, data: result };
          } catch (e) {
            return { success: false, data: null, error: String(e) };
          } finally {
            await env.dispose().catch(() => {});
          }
        }
      }

      const localPath = translatePath(filePath);
      try {
        if (fileReadGate) {
          const scope = fileReadGate.checkPath(localPath);
          if (scope === "external") {
            const decision = await fileReadGate.requestApproval(localPath);
            if (decision === "deny") {
              return {
                success: false,
                data: null,
                error: `File read denied by user (outside workspace): ${localPath}`,
              };
            }
          }
        }
        const result = await diffFiles(localPath, newContent);
        return { success: true, data: result };
      } catch (e) {
        return { success: false, data: null, error: String(e) };
      }
    },
  };

  return [fileRead, fileWrite, fileEdit, listDirTool, makeDirTool, fileDiffTool];
}