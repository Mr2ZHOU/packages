/**
 * 远程执行环境抽象（D4）。
 *
 * 「远程 Linux 环境」被建模为与「本地工作区」并列的第二类执行后端：
 * - `RemoteEnvironment.shell` 实现现有 `ShellExecutor` 接口，因此 tools/shell.ts
 *   的执行分支无需感知底层是 ssh2 还是本地进程。
 * - `file` / `search` 是 P3 才落地的抽象；P2 只定义接口 + 占位实现，先聚焦 shell。
 *
 * 本文件只定义「结构」，不 import ssh2 —— 把 ssh2 的硬依赖隔离在
 * `remote/remote-shell.ts`（P2）与 `remote/remote-file-ops.ts`（P3），
 * 使 apps/server 之外的使用方可以按结构化类型复用这些接口。
 */

import type { ShellExecutor } from "../shell/types.js";
import type {
  ReadFileOptions,
  ReadFileResult,
  WriteFileResult,
  EditFileOptions,
  EditFileResult,
  ListDirResult,
  MakeDirectoryResult,
  DiffResult,
} from "../file-ops.js";

/** 远程文件读写/列表/diff 抽象（P3 实现，结构与 file-ops.ts 返回对齐） */
export interface RemoteFileOps {
  readFile(path: string, opts?: ReadFileOptions): Promise<ReadFileResult>;
  writeFile(path: string, content: string): Promise<WriteFileResult>;
  editFile(path: string, opts: EditFileOptions): Promise<EditFileResult>;
  listDir(path: string, maxDepth?: number): Promise<ListDirResult>;
  makeDirectory(path: string): Promise<MakeDirectoryResult>;
  diff(path: string, newContent: string): Promise<DiffResult>;
}

export interface RemoteSearchGrepResult {
  matches: string[];
  total: number;
  offset: number;
  hasMore: boolean;
  truncated: boolean;
  engine: "remote";
}

export interface RemoteSearchGlobResult {
  files: string[];
  total: number;
  offset: number;
  hasMore: boolean;
  truncated: boolean;
  engine: "remote";
}

/** 远程 grep/glob 抽象（P3 实现，结构与 search.ts 返回对齐） */
export interface RemoteSearchOps {
  grep(params: {
    pattern: string;
    path?: string;
    glob?: string;
    caseInsensitive?: boolean;
    context?: number;
    literal?: boolean;
    offset?: number;
  }): Promise<RemoteSearchGrepResult>;
  glob(params: {
    pattern: string;
    path?: string;
    offset?: number;
  }): Promise<RemoteSearchGlobResult>;
}

/** 远程主机上的一个项目目录（rootId 编码的唯一目录依据） */
export interface RemoteProject {
  /** 项目稳定 ID（crypto.randomUUID） */
  id: string;
  /** 远程绝对 posix 路径（如 /srv/app-a） */
  path: string;
  /** 展示名（可选；缺省取 path 的 basename） */
  name?: string;
  /** 加入时间（ISO8601） */
  addedAt: string;
}

/** 从 rootId 反解出的远程项目引用（不含连接信息） */
export interface RemoteProjectRef {
  hostId: string;
  projectId: string | null;
  projectPath: string | null; // null 表示主机级（无明确项目）
}

/** 一个可执行命令/读写文件的远程环境（当前仅 ssh） */
export interface RemoteEnvironment {
  /** hostId（来自 remote-hosts.json 的 host.id） */
  readonly id: string;
  readonly name: string;
  readonly kind: "ssh";
  readonly host: string;
  /** 默认远程工作目录；空则登录后取 remoteHome（P2 先透传 host.remoteDir ?? null） */
  readonly remoteDir: string | null;
  /** [新增] 当前解析出的项目路径（resolveProject 注入）；缺省表示主机级环境 */
  readonly projectPath?: string | null;
  /** 远程命令执行（实现 ShellExecutor，kind 恒为 "bash"） */
  readonly shell: ShellExecutor;
  /** 远程文件读写/列表/diff（P3 实现；P2 占位） */
  readonly file: RemoteFileOps;
  /** 远程 grep/glob（P3 实现；P2 占位） */
  readonly search: RemoteSearchOps;
  /**
   * 底层 ssh2 连接（已 ready）。用 unknown 隔离 ssh2 硬依赖；
   * server 端可据此复用连接建立 exec channel / SFTP（如远程 LSP、远程索引）。
   * 仅元信息环境（list() 未解析）时为 null。
   */
  readonly conn?: unknown;
  /** 释放该环境持有的连接（回到连接池） */
  dispose(): Promise<void>;
}

/**
 * 远程环境提供者（server 端实现，单例）。
 * D7 的三层解析（工具参数 → 会话级 currentEnvironmentId → 默认本地）中，
 * P2 只落地「工具参数」这一层；currentEnvironmentId 字段先保留（P4 完善）。
 */
export interface RemoteEnvironmentProvider {
  /** 列出全部远程环境（用于工具参数 enum 提示） */
  list(): Promise<RemoteEnvironment[]>;
  /**
   * 按 environmentId 解析出一个远程环境。
   * environmentId 缺省时由实现决定（P4 回退 currentEnvironmentId / activeHostId）。
   */
  resolve(environmentId?: string): Promise<RemoteEnvironment | null>;
  /**
   * [新增] 按 rootId 解析出 { env, root }，root 含项目路径。
   * rootId 形如 `remote:<hostId>`（兼容）或 `remote:<hostId>:<encodedPath>`。
   */
  resolveProject?(rootId: string): Promise<{ env: RemoteEnvironment; root: RemoteProjectRef } | null>;
  /** 释放全部连接 */
  disposeAll(): Promise<void>;
}

/**
 * shell_exec 工具所需的最小远程能力（BuiltinProviderOptions.remote 的类型）。
 * 比完整 RemoteEnvironmentProvider 更窄：只要求「按 id 解析环境」+「枚举提示」。
 * apps/server 注入的 RemoteEnvironmentProvider 单例在结构上满足本接口。
 */
export interface RemoteShellResolver {
  resolve(environmentId?: string): Promise<RemoteEnvironment | null>;
  /** 可选：用于 input_schema 的 environment enum 提示；缺省时只加 description 不加 enum */
  list?(): Promise<RemoteEnvironment[]>;
  /**
   * 可选：同步枚举（用于 tool 构建期填充 input_schema 的 enum，构建期无法 await）。
   * 缺失或返回空时只加 description 不加 enum（见 tasks 2.8）。
   */
  listSync?(): Array<{ id: string; name: string }>;
}
