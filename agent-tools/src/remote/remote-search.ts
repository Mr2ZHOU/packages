/**
 * 远程搜索操作（P3）—— 通过 SSH shell 实现 RemoteSearchOps 接口。
 *
 * 所有操作通过 ShellExecutor 执行 bash 命令完成，**不**调用 translatePath
 * （路径是 Linux 原生形式，如 /home/user/project）。
 *
 * 优先检测远程主机是否有 rg（ripgrep），有则用 rg 获得更好的性能；
 * 否则回退 grep -rn / find + xargs grep。
 */

import type { ShellExecutor } from "../shell/types.js";
import type {
  RemoteSearchOps,
  RemoteSearchGrepResult,
  RemoteSearchGlobResult,
} from "./types.js";

/** 单引号包裹 */
function sq(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

const MAX_MATCHES = 200;
const MAX_LINES = MAX_MATCHES * 5;

export class RemoteSearchOpsImpl implements RemoteSearchOps {
  constructor(private readonly shell: ShellExecutor) {}

  async grep(params: {
    pattern: string;
    path?: string;
    glob?: string;
    caseInsensitive?: boolean;
    context?: number;
    literal?: boolean;
    offset?: number;
  }): Promise<RemoteSearchGrepResult> {
    const matchOffset = params.offset ?? 0;
    const searchPath = params.path || ".";
    const caseInsensitive = params.caseInsensitive ?? false;
    const context = params.context ?? 0;
    const literal = params.literal ?? false;

    // 先检测 rg 是否存在
    const hasRg = await this.checkRg();

    let cmd: string;
    if (hasRg) {
      const args = [
        "--line-number", "--no-heading", "--color", "never",
        "--max-count", "50",
      ];
      if (caseInsensitive) args.push("-i");
      if (context > 0) args.push("-C", String(Math.min(context, 5)));
      if (params.glob) args.push("--glob", params.glob);
      if (literal) args.push("--fixed-strings");
      args.push("-e", params.pattern, "--", searchPath);

      // 用 rg 原生 --max-count 限制输出，避免截断太久
      cmd = `rg ${args.map((a) => sq(a)).join(" ")} 2>/dev/null | head -n ${MAX_LINES}`;
    } else {
      // 回退 grep -rn
      let grepOpts = "-rn";
      if (caseInsensitive) grepOpts += "i";
      if (literal) grepOpts += "F";
      if (context > 0) grepOpts += ` -C ${Math.min(context, 5)}`;

      const globFilter = params.glob
        ? `--include=${sq(params.glob)}`
        : "";

      cmd = `grep ${grepOpts} ${sq(params.pattern)} ${sq(searchPath)} ${globFilter} 2>/dev/null | head -n ${MAX_LINES}`;
    }

    const r = await this.shell.run(cmd, 30000, 15000);
    if (!r.success) {
      return {
        matches: [],
        total: 0,
        offset: matchOffset,
        hasMore: false,
        truncated: false,
        engine: "remote",
      };
    }

    const lines = r.output.split("\n").filter((l) => l.length > 0);
    const truncated = lines.length >= MAX_LINES;
    const paged = lines.slice(matchOffset, matchOffset + MAX_MATCHES);

    return {
      matches: paged,
      total: lines.length,
      offset: matchOffset,
      hasMore: matchOffset + MAX_MATCHES < lines.length,
      truncated,
      engine: "remote",
    };
  }

  async glob(params: {
    pattern: string;
    path?: string;
    offset?: number;
  }): Promise<RemoteSearchGlobResult> {
    const matchOffset = params.offset ?? 0;
    const searchPath = params.path || ".";
    const pattern = params.pattern;

    // 先检测 rg 是否存在
    const hasRg = await this.checkRg();

    let cmd: string;
    if (hasRg) {
      cmd = `rg --files --glob ${sq(pattern)} ${sq(searchPath)} 2>/dev/null | head -n 500`;
    } else {
      // 用 find 配合通配符模式（glob 转换为 find 风格的 -name）
      // 简化实现：用 find + grep 模拟 glob
      if (pattern.includes("**")) {
        // 递归
        const basePath = searchPath;
        const namePattern = pattern.replace(/^.*\//, "");
        cmd = `find ${sq(basePath)} -name ${sq(namePattern)} 2>/dev/null | head -n 500`;
      } else if (pattern.includes("*")) {
        const namePattern = pattern.replace(/^.*\//, "");
        const dir = pattern.includes("/") ? pattern.replace(/\/[^/]*$/, "") : searchPath;
        cmd = `find ${sq(dir)} -maxdepth 1 -name ${sq(namePattern)} 2>/dev/null | head -n 500`;
      } else {
        // 精确文件名查找
        cmd = `find ${sq(searchPath)} -name ${sq(pattern)} 2>/dev/null | head -n 500`;
      }
    }

    const r = await this.shell.run(cmd, 30000, 15000);
    if (!r.success) {
      return {
        files: [],
        total: 0,
        offset: matchOffset,
        hasMore: false,
        truncated: false,
        engine: "remote",
      };
    }

    const lines = r.output.split("\n").filter((l) => l.length > 0);
    const truncated = lines.length >= 500;
    const paged = lines.slice(matchOffset, matchOffset + MAX_MATCHES);

    return {
      files: paged,
      total: lines.length,
      offset: matchOffset,
      hasMore: matchOffset + MAX_MATCHES < lines.length,
      truncated,
      engine: "remote",
    };
  }

  /** 检测远程主机是否有 rg */
  private async checkRg(): Promise<boolean> {
    const r = await this.shell.run("which rg 2>/dev/null && echo 'found' || echo 'notfound'", 5000, 3000);
    return r.success && r.output.trim().includes("found");
  }
}

/** 工厂函数 */
export function createRemoteSearchOps(shell: ShellExecutor): RemoteSearchOpsImpl {
  return new RemoteSearchOpsImpl(shell);
}