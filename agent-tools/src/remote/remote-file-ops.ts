/**
 * 远程文件操作（P3）—— 通过 SSH shell 实现 RemoteFileOps 接口。
 *
 * 所有操作通过 ShellExecutor 执行 bash 命令完成，**不**调用 translatePath
 * （路径是 Linux 原生形式，如 /home/user/file.txt）。
 *
 * 安全约定：路径参数不传回凭据，错误消息脱敏由上层（ssh-client）保证。
 * 本层只做命令拼接与结果解析，不接触任何认证材料。
 */

import type {
  ReadFileOptions,
  ReadFileResult,
  WriteFileResult,
  EditFileOptions,
  EditFileResult,
  ListDirResult,
  MakeDirectoryResult,
  DiffResult,
  DirEntry,
} from "../file-ops.js";
import type { ShellExecutor } from "../shell/types.js";
import type { RemoteFileOps } from "./types.js";

/** 单引号包裹，内部 `'` 转义为 `'\''` */
function sq(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

const MAX_READ_BYTES = 64000;

/**
 * 远程文件操作实现。
 * 使用传入的 ShellExecutor 对远程主机执行文件操作。
 */
export class RemoteFileOpsImpl implements RemoteFileOps {
  constructor(private readonly shell: ShellExecutor) {}

  async readFile(path: string, opts?: ReadFileOptions): Promise<ReadFileResult> {
    const offset = opts?.offset ?? 1;
    const limit = opts?.limit ?? 0;

    // 先获取总行数
    const totalR = await this.shell.run(`wc -l < ${sq(path)} 2>/dev/null || echo "0"`, 5000, 3000);
    const totalLines = totalR.success ? parseInt(totalR.output.trim(), 10) || 0 : 0;

    if (limit > 0) {
      const endLine = offset + limit - 1;
      const cmd = `sed -n ${sq(`${offset},${endLine}p`)} ${sq(path)}`;
      const r = await this.shell.run(cmd, 15000, 5000);
      if (!r.success) {
        return {
          content: "",
          size: 0,
          lines: 0,
          encoding: "utf-8",
          truncated: false,
          totalLines,
          hasMore: false,
          nextOffset: null,
          offset,
          limit,
        };
      }
      const content = r.output;
      return {
        content,
        size: Buffer.byteLength(content, "utf-8"),
        lines: totalLines,
        encoding: "utf-8",
        truncated: false,
        totalLines,
        hasMore: offset + limit < totalLines,
        nextOffset: offset + limit < totalLines ? offset + limit : null,
        offset,
        limit,
      };
    }

    // 全量读取（截断到 MAX_READ_BYTES）
    const cmd = `head -c ${MAX_READ_BYTES} ${sq(path)}`;
    const r = await this.shell.run(cmd, 15000, 5000);
    if (!r.success) {
      return {
        content: "",
        size: 0,
        lines: 0,
        encoding: "utf-8",
        truncated: false,
        totalLines,
        hasMore: false,
        nextOffset: null,
        offset: 1,
        limit: 0,
      };
    }
    const content = r.output;
    const truncated = content.length >= MAX_READ_BYTES;
    return {
      content,
      size: Buffer.byteLength(content, "utf-8"),
      lines: totalLines,
      encoding: "utf-8",
      truncated,
      totalLines,
      hasMore: false,
      nextOffset: null,
      offset: 1,
      limit: 0,
    };
  }

  async writeFile(path: string, content: string): Promise<WriteFileResult> {
    const b64 = Buffer.from(content, "utf-8").toString("base64");
    const parent = path.replace(/\/[^/]+$/, "") || "/";
    const cmd = `mkdir -p ${sq(parent)} && echo ${sq(b64)} | base64 -d > ${sq(path)}`;
    const r = await this.shell.run(cmd, 30000, 10000);
    if (!r.success) {
      throw new Error(`remote writeFile failed: ${r.output.slice(0, 200)}`);
    }
    return { path, bytes: Buffer.byteLength(content, "utf-8") };
  }

  async editFile(path: string, opts: EditFileOptions): Promise<EditFileResult> {
    const { oldString, newString, replaceAll, createIfMissing } = opts;

    if (createIfMissing && !oldString) {
      const checkR = await this.shell.run(
        `test -f ${sq(path)} && echo "exists" || echo "missing"`,
        5000, 3000,
      );
      if (checkR.output.trim() === "exists") {
        return { path, replacements: 0, created: false };
      }
      await this.writeFile(path, newString);
      return { path, replacements: 1, created: true };
    }

    // 读取原文件，在本地做替换，再 base64 写回
    const r = await this.shell.run(`cat ${sq(path)}`, 30000, 10000);
    if (!r.success) {
      throw new Error(`remote editFile: cannot read ${path}: ${r.output.slice(0, 200)}`);
    }
    const oldContent = r.output;
    const newContent = replaceAll
      ? oldContent.split(oldString).join(newString)
      : oldContent.replace(oldString, newString);
    if (newContent === oldContent) {
      return { path, replacements: 0 };
    }
    await this.writeFile(path, newContent);
    return { path, replacements: 1, created: false };
  }

  async listDir(path: string, maxDepth?: number): Promise<ListDirResult> {
    if (maxDepth && maxDepth > 1) {
      const depth = Math.min(maxDepth, 3);
      const cmd = [
        `find ${sq(path)} -maxdepth ${depth} ! -name '.*' 2>/dev/null`,
        "| head -n 500",
      ].join(" ");
      const r = await this.shell.run(cmd, 15000, 5000);
      if (!r.success) {
        return { path, entries: [] };
      }
      const names = r.output.split("\n").filter((l) => l.length > 0 && l !== path);
      const entries: DirEntry[] = names.map((line) => {
        const name = line.replace(/.*\//, "") || line;
        const isDir = line.endsWith("/");
        return { name, type: isDir ? "directory" : "file" };
      });
      return { path, entries };
    }

    // ls -la 解析
    const cmd = [
      `ls -la ${sq(path)} 2>&1 || true`,
    ].join(" ");
    const r = await this.shell.run(cmd, 15000, 5000);

    const entries: DirEntry[] = [];
    for (const line of r.output.split("\n")) {
      if (line.startsWith("total ")) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 9) continue;
      const perms = parts[0];
      const name = parts.slice(8).join(" ");
      if (name === "." || name === ".." || name === "") continue;
      const type = perms.startsWith("d") ? "directory" : perms.startsWith("l") ? "symlink" : "file";
      entries.push({
        name,
        type,
        size: parseInt(parts[4], 10) || 0,
        modifiedTime: `${parts[5]} ${parts[6]} ${parts[7]}`,
        permissions: perms,
      });
    }
    return { path, entries };
  }

  async makeDirectory(path: string): Promise<MakeDirectoryResult> {
    const r = await this.shell.run(`mkdir -p ${sq(path)} && echo "ok"`, 10000, 5000);
    if (!r.success) {
      throw new Error(`remote makeDirectory failed: ${r.output.slice(0, 200)}`);
    }
    return { path, created: true };
  }

  async diff(path: string, newContent: string): Promise<DiffResult> {
    const readR = await this.readFile(path);
    if (!readR.content && readR.lines === 0) {
      const additions = newContent.split("\n").filter((l) => l.length > 0).length;
      const diff = [
        `--- ${path}`,
        `+++ ${path}`,
        `@@ -0,0 +1,${additions} @@`,
        ...newContent.split("\n").filter((l) => l.length > 0).map((l) => `+${l}`),
      ].join("\n");
      return { path, additions, deletions: 0, diff };
    }

    const oldLines = readR.content.split("\n");
    const newLines = newContent.split("\n");
    const additions = newLines.filter((l) => !oldLines.includes(l) && l.length > 0).length;
    const deletions = oldLines.filter((l) => !newLines.includes(l) && l.length > 0).length;

    const diffLines: string[] = [
      `--- ${path}`,
      `+++ ${path}`,
      `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
    ];
    const maxLen = Math.max(oldLines.length, newLines.length);
    for (let i = 0; i < maxLen; i++) {
      const o = oldLines[i] ?? "";
      const n = newLines[i] ?? "";
      if (o === n) {
        diffLines.push(` ${o}`);
      } else {
        if (oldLines[i] !== undefined) diffLines.push(`-${o}`);
        if (newLines[i] !== undefined) diffLines.push(`+${n}`);
      }
    }
    return { path, additions, deletions, diff: diffLines.join("\n") };
  }
}

/** 工厂函数：从 ShellExecutor 构造 RemoteFileOpsImpl */
export function createRemoteFileOps(shell: ShellExecutor): RemoteFileOpsImpl {
  return new RemoteFileOpsImpl(shell);
}