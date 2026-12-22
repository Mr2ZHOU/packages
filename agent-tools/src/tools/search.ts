import type { Tool, SandboxGate } from "@zero/agent-types";
import { getSandboxGate } from "@zero/agent-types";
import { runManagedProcess } from "../shared/run-process.js";
import { resolveRipgrepBinary, getCachedRipgrepPath } from "../shared/ripgrep-resolve.js";
import { translatePath, resolveProjectRoot } from "../platform.js";
import { fallbackGlob, fallbackGrep } from "../shared/search-fallback.js";
import { createRemoteSearchOps } from "../remote/remote-search.js";
import type { RemoteEnvironment, RemoteShellResolver } from "../remote/types.js";

const MAX_MATCHES = 200;
const HARD_LINE_CAP = MAX_MATCHES * 5;

export interface CreateSearchToolsOptions {
  /** 远程 shell 执行能力（可选）。注入后 grep/glob 工具支持 `environment` 参数，切到远程搜索。 */
  remote?: RemoteShellResolver;
  /** 沙盒审批器；远程搜索操作时请求用户确认 */
  sandbox?: SandboxGate;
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

async function runRipgrep(
  rg: string,
  args: string[],
  timeoutMs = 30_000,
): Promise<{ lines: string[]; truncated: boolean; error?: string }> {
  const r = await runManagedProcess(rg, args, {
    timeoutMs,
    idleTimeoutMs: 15_000,
    shell: false,
    maxOutputBytes: 2 * 1024 * 1024,
  });

  if (r.spawnError) {
    return { lines: [], truncated: false, error: r.spawnError };
  }

  // ripgrep exit code 0 = matches found, 1 = no matches, both are OK
  const raw = r.stdout + (r.stderr ? "\n" + r.stderr : "");
  const lines = raw.split("\n").filter((l) => l.length > 0);

  const truncated = r.overflowed || lines.length > HARD_LINE_CAP;

  let error: string | undefined;
  if (r.timedOut) {
    error = `ripgrep timed out after ${timeoutMs}ms`;
  } else if (r.idleTimedOut) {
    error = "ripgrep idle-timeout (no output for 15s)";
  } else if (r.exitCode !== null && r.exitCode !== 0 && r.exitCode !== 1) {
    error = r.stderr.trim() || `ripgrep exited with code ${r.exitCode}`;
  }

  return {
    lines: lines.slice(0, HARD_LINE_CAP),
    truncated,
    error,
  };
}

export function createSearchTools(opts: CreateSearchToolsOptions = {}): Tool[] {
  const remote = opts.remote ?? undefined;
  const sandbox = opts.sandbox ?? undefined;
  const envProp = buildEnvironmentProperty(remote);

  const grep: Tool = {
    definition: {
      name: "grep",
      description:
        "Search file contents with regex ? prefer this over shell_exec grep/findstr/rg for exploration. " +
        "Uses ripgrep when available (else built-in walker). Returns path + line number. " +
        "Optional glob filter (e.g. '*.ts').",
      input_schema: {
        type: "object",
        properties: {
          ...(remote ? { environment: envProp } : {}),
          pattern: { type: "string", description: "Regular expression to search for" },
          path: { type: "string", description: "Directory or file to search in (absolute path). 省略时默认项目根目录" },
          glob: { type: "string", description: "Glob to filter files, e.g. '*.ts', '*.{ts,tsx}' (optional)" },
          case_insensitive: { type: "boolean", description: "Case-insensitive search (default: false)" },
          context: { type: "number", description: "Lines of context before/after each match (optional)" },
          literal: { type: "boolean", description: "Treat pattern as literal string, not regex (default: false)" },
          offset: { type: "number", description: "Skip first N matches (for pagination). Default 0." },
        },
        required: ["pattern"],
      },
    },
    execute: async (params) => {
      const environment = params.environment as string | undefined;

      // 远程模式（省略 environment 时自动回退 Desktop 当前选中主机）
      if (remote) {
        const resolved = await resolveCurrentEnv(remote, environment);
        if (resolved.error) {
          return { success: false, data: null, error: resolved.error };
        }
        const env = resolved.env;
        if (env) {
          try {
            // 沙盒审批（P4：远程搜索操作 + [env:hostname] 前缀）
            if (sandbox) {
              let decision;
              try {
                decision = await sandbox.check(`[env:${env.host}] grep ${params.pattern}`, { source: "grep:remote" });
              } catch (e) {
                return { success: false, data: null, error: `sandbox check failed: ${e instanceof Error ? e.message : String(e)}` };
              }
              if (decision.decision === "deny") {
                const reason = decision.reason ? ` (${decision.reason})` : "";
                return { success: false, data: null, error: `Remote grep denied by user/sandbox${reason}: ${params.pattern}` };
              }
            }
            const result = await env.search.grep({
              pattern: params.pattern as string,
              path: params.path as string | undefined,
              glob: params.glob as string | undefined,
              caseInsensitive: params.case_insensitive as boolean | undefined,
              context: params.context as number | undefined,
              literal: params.literal as boolean | undefined,
              offset: (params.offset as number) || 0,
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
      const pattern = params.pattern as string;
      const searchPath = translatePath((params.path as string) || resolveProjectRoot());
      const glob = params.glob as string | undefined;
      const caseInsensitive = params.case_insensitive as boolean | undefined;
      const context = params.context as number | undefined;
      const literal = params.literal as boolean | undefined;
      const matchOffset = (params.offset as number) || 0;

      const cached = getCachedRipgrepPath();
      const rg = cached !== undefined ? cached : await resolveRipgrepBinary();
      if (rg) {
        const args = ["--line-number", "--no-heading", "--color", "never", "--max-count", "50"];
        if (caseInsensitive) args.push("-i");
        if (context && context > 0) args.push("-C", String(Math.min(context, 5)));
        if (glob) args.push("--glob", glob);
        if (literal) args.push("--fixed-strings");
        args.push("-e", pattern, "--", searchPath);

        const { lines, truncated, error } = await runRipgrep(rg, args);
        if (error && lines.length === 0) {
          return { success: false, data: null, error };
        }
        const overflow = truncated || lines.length > MAX_MATCHES;
        const pagedMatches = lines.slice(matchOffset, matchOffset + MAX_MATCHES);
        return {
          success: true,
          data: {
            matches: pagedMatches,
            total: lines.length,
            offset: matchOffset,
            hasMore: matchOffset + MAX_MATCHES < lines.length,
            truncated: overflow,
            engine: "ripgrep",
          },
        };
      }

      const fb = await fallbackGrep({
        pattern,
        path: searchPath,
        glob,
        caseInsensitive,
        context,
        literal,
        maxMatches: MAX_MATCHES,
      });
      if (fb.error && fb.matches.length === 0) {
        return { success: false, data: null, error: fb.error };
      }
      return {
        success: true,
        data: {
          matches: fb.matches.slice(matchOffset, matchOffset + MAX_MATCHES),
          total: fb.matches.length,
          offset: matchOffset,
          hasMore: matchOffset + MAX_MATCHES < fb.matches.length,
          truncated: fb.truncated,
          engine: "fallback",
        },
      };
    },
  };

  const globTool: Tool = {
    definition: {
      name: "glob",
      description:
        "Find files by name pattern ? prefer this over shell_exec find/dir /s for exploration. " +
        "Uses ripgrep when available (else built-in walker). Examples: '**/*.ts', 'src/**/*.tsx'.",
      input_schema: {
        type: "object",
        properties: {
          ...(remote ? { environment: envProp } : {}),
          pattern: { type: "string", description: "Glob pattern, e.g. '**/*.ts', 'src/**/*.tsx'" },
          path: { type: "string", description: "Directory to search in (absolute path). 省略时默认项目根目录" },
          offset: { type: "number", description: "Skip first N results (for pagination). Default 0." },
        },
        required: ["pattern"],
      },
    },
    execute: async (params) => {
      const environment = params.environment as string | undefined;

      // 远程模式（省略 environment 时自动回退 Desktop 当前选中主机）
      if (remote) {
        const resolved = await resolveCurrentEnv(remote, environment);
        if (resolved.error) {
          return { success: false, data: null, error: resolved.error };
        }
        const env = resolved.env;
        if (env) {
          try {
            // 沙盒审批（P4：远程搜索操作 + [env:hostname] 前缀）
            if (sandbox) {
              let decision;
              try {
                decision = await sandbox.check(`[env:${env.host}] glob ${params.pattern}`, { source: "glob:remote" });
              } catch (e) {
                return { success: false, data: null, error: `sandbox check failed: ${e instanceof Error ? e.message : String(e)}` };
              }
              if (decision.decision === "deny") {
                const reason = decision.reason ? ` (${decision.reason})` : "";
                return { success: false, data: null, error: `Remote glob denied by user/sandbox${reason}: ${params.pattern}` };
              }
            }
            const result = await env.search.glob({
              pattern: params.pattern as string,
              path: params.path as string | undefined,
              offset: (params.offset as number) || 0,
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
      const pattern = params.pattern as string;
      const searchPath = translatePath((params.path as string) || resolveProjectRoot());
      const matchOffset = (params.offset as number) || 0;

      const cached = getCachedRipgrepPath();
      const rg = cached !== undefined ? cached : await resolveRipgrepBinary();
      if (rg) {
        const args = ["--files", "--glob", pattern, "--", searchPath];
        const { lines, truncated, error } = await runRipgrep(rg, args);
        if (error && lines.length === 0) {
          return { success: false, data: null, error };
        }
        const overflow = truncated || lines.length > MAX_MATCHES;
        return {
          success: true,
          data: {
            files: lines.slice(matchOffset, matchOffset + MAX_MATCHES),
            total: lines.length,
            offset: matchOffset,
            hasMore: matchOffset + MAX_MATCHES < lines.length,
            truncated: overflow,
            engine: "ripgrep",
          },
        };
      }

      const fb = await fallbackGlob(pattern, searchPath, MAX_MATCHES);
      return {
        success: true,
        data: {
          files: fb.files.slice(matchOffset, matchOffset + MAX_MATCHES),
          total: fb.files.length,
          offset: matchOffset,
          hasMore: matchOffset + MAX_MATCHES < fb.files.length,
          truncated: fb.truncated,
          engine: "fallback",
        },
      };
    },
  };

  return [grep, globTool];
}