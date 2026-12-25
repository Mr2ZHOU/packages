import type { Tool, ToolResult, SandboxGate } from "@zero/agent-types";
import { smartTruncate } from "../shared/token-truncate.js";
import { getSandboxGate } from "@zero/agent-types";
import type { ToolFactoryCtx } from "../provider.js";
import { getShellExecutor } from "../shell/index.js";
import {
  explorationFailureHint,
  shellDescription,
  shouldAttachExplorationHint,
} from "./shell-routing.js";
import { resolveProjectRoot } from "../platform.js";
import type { RemoteEnvironment, RemoteShellResolver } from "../remote/types.js";

export { shellDescription };

const WINDOWS_PYTHON_CMD_RE = /(?:^|[\s;&|()])(?:python3?(?:\.exe)?|py(?:\.exe)?)(?=\s|$)/i;
const WINDOWS_STORE_PYTHON_OUTPUT_RE = /Microsoft Store|App Execution Aliases|WindowsApps[\\/]python/i;

export function buildWindowsPythonFailureHint(options: {
  command: string;
  output: string;
  exitCode: number | null;
  idleTimedOut: boolean;
  isWindowsPowerShell: boolean;
}): string | null {
  if (!options.isWindowsPowerShell || !WINDOWS_PYTHON_CMD_RE.test(options.command)) return null;
  if (options.exitCode === 9009 || WINDOWS_STORE_PYTHON_OUTPUT_RE.test(options.output)) {
    return "Hint: Windows `python` appears to hit the Microsoft Store app execution alias stub (WindowsApps\\python.exe) instead of a real Python runtime. For reading ZIP archives or analyzing logs, use the built-in read-only `archive_list` / `archive_read` / `log_query` tools (no Python required), or invoke an explicit Python executable path.";
  }
  if (options.idleTimedOut) {
    return "Hint: The Windows Python command produced no stdout/stderr before `idleTimeoutMs` expired (possibly stalled on input, Store alias, or a long silent scan). For inspecting ZIP files or aggregating logs, prefer the built-in `archive_list` / `archive_read` / `log_query` tools; otherwise flush progress (`python -u` / `flush=True`) or raise `idleTimeoutMs`.";
  }
  return null;
}

const MAX_OUTPUT = 16000;
const DEFAULT_TIMEOUT = 300_000;
const MAX_TIMEOUT = 1_800_000;
const DEFAULT_IDLE_TIMEOUT = 60_000;
const MAX_IDLE_TIMEOUT = 600_000;

function truncateOutput(text: string): string {
  return smartTruncate(text, {
    maxChars: MAX_OUTPUT,
    strategy: "head-tail",
    tailLines: 30,
  });
}

/**
 * 检测 command 是否应自动路由到临时文件模式。
 * - 包含 heredoc 语法（<< 后跟标识符）-> true
 * - 行数 >= 5 -> true
 * - 其他 -> false（走原有 bash -c 模式）
 */
const HEREDOC_PATTERN = /<<-?\s*['"]?\w+['"]?/;

export function shouldUseScriptFile(command: string): boolean {
  if (HEREDOC_PATTERN.test(command)) return true;
  if (command.split("\n").length >= 5) return true;
  return false;
}

export interface CreateShellToolOptions {
  loadEnvironment?: (names: string[]) => Promise<Record<string, string>>;
  /** 沙盒审批器；不传则按「无沙盒」旧行为直接执行 */
  sandbox?: SandboxGate;
  /**
   * 远程 shell 能力（可选）。注入后 shell_exec 支持 `environment` 参数；
   * 未注入时 schema 与行为与改造前逐字节一致（向后兼容红线）。
   */
  remote?: RemoteShellResolver;
}

function parseRemote(ctx: Record<string, unknown>): RemoteShellResolver | undefined {
  const r = ctx.remote;
  return typeof r === "object" && r !== null && typeof (r as RemoteShellResolver).resolve === "function"
    ? (r as RemoteShellResolver)
    : undefined;
}

function buildEnvironmentProperty(remote: RemoteShellResolver | undefined): Record<string, unknown> {
  if (!remote) return {};
  const desc =
    "Optional: target a remote SSH environment by host id or name. Omit to use session current environment (fallback to local if none).";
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

/**
 * 构造 shell_exec 工具。按平台自动选择 bash（Linux/WSL）或 PowerShell（Windows）后端。
 * 优先用 options.sandbox；否则从 ctx.sandbox 取（由 factory 在 build 期注入）。
 * 当 options.remote 存在且 `params.environment` 指定时，切到远程 SSH shell 执行。
 */
export function createShellTool(optsOrCtx: CreateShellToolOptions | ToolFactoryCtx = {}): Tool {
  const ctx = optsOrCtx as Record<string, unknown>;
  const sandbox =
    (optsOrCtx as CreateShellToolOptions).sandbox ?? getSandboxGate(ctx) ?? undefined;
  const remote =
    (optsOrCtx as CreateShellToolOptions).remote ?? parseRemote(ctx) ?? undefined;
  const executor = getShellExecutor();
  const loadEnvironment = (optsOrCtx as CreateShellToolOptions).loadEnvironment;
  const projectRoot = resolveProjectRoot();

  return {
    definition: {
      name: "shell_exec",
      description: shellDescription(),
      input_schema: {
        type: "object",
        properties: {
          ...(remote ? { environment: buildEnvironmentProperty(remote) } : {}),
          ...(loadEnvironment ? { env_names: { type: "array", items: { type: "string" }, description: "Names of encrypted Zero environment variables to inject into this local process. Use env_list to discover names; never put secret values in commands." } } : {}),
          command: {
            type: "string",
            description:
              "The shell command to execute. For simple commands (1-4 lines, no heredoc). " +
              "Complex scripts with heredoc or 5+ lines auto-route to script file mode.",
          },
          script: {
            type: "string",
            description:
              "Complex shell script to execute via temp file (bypasses shell parsing layer). " +
              "Use for multi-line scripts, heredoc, nested quotes, or any content that may " +
              "break with shell escaping. Mutually exclusive with 'command'.",
          },
          stdin: {
            type: "string",
            description:
              "Optional stdin data to pipe to the command/script. Enables patterns like " +
              "feeding JSON to jq, piping data to filters, etc. Can be combined with " +
              "either 'command' or 'script'.",
          },
          timeout: {
            type: "number",
            description: "Hard total timeout (ms). Default 300000 = 5min, max 1800000 = 30min.",
          },
          idleTimeoutMs: {
            type: "number",
            description:
              "Progressive idle timeout (ms): if NO stdout/stderr arrives for this long, command is considered stuck and killed. Each output chunk resets it. Default 60000 (60s). Set to 0 to disable. Use a higher value for commands that legitimately stay silent for a while (e.g. compiling a large module).",
          },
        },
        required: [],
      },
    },
    execute: async (params): Promise<ToolResult> => {
      const command = params.command as string | undefined;
      const script = params.script as string | undefined;
      const stdin = params.stdin as string | undefined;
      const environment = params.environment as string | undefined;
      const envNames = params.env_names;

      // --- 互斥校验 ---
      if (command && script) {
        return {
          success: false,
          data: { output: "Error: 'command' and 'script' are mutually exclusive. Provide only one." },
          error: "Parameters 'command' and 'script' cannot be used together",
        };
      }
      if ((!command || !command.trim()) && (!script || !script.trim())) {
        return {
          success: false,
          data: { output: "Error: at least one of 'command' or 'script' must be provided." },
          error: "Missing required parameter: provide either 'command' or 'script'",
        };
      }

      const timeout = Math.min(
        (params.timeout as number) || DEFAULT_TIMEOUT,
        MAX_TIMEOUT,
      );
      const idleTimeoutMs =
        typeof params.idleTimeoutMs === "number"
          ? Math.max(0, Math.min(params.idleTimeoutMs as number, MAX_IDLE_TIMEOUT))
          : DEFAULT_IDLE_TIMEOUT;

      // --- 确定执行模式和审批内容 ---
      const useScriptMode = !!script || (command ? shouldUseScriptFile(command) : false);
      const approvalContent = script || command || "";
      const effectiveScript = script || (useScriptMode ? command : null);
      const effectiveCommand = useScriptMode ? null : command;

      // --- 远程环境解析（D7：工具参数 → 会话当前环境 → 本地）---
      let env: RemoteEnvironment | null = null;
      if (remote) {
        const resolved = await resolveCurrentEnv(remote, environment);
        if (resolved.error) {
          return {
            success: false,
            data: null,
            error: `failed to resolve remote environment: ${resolved.error}`,
          };
        }
        env = resolved.env;
      }

      const isRemote = !!env;

      try {
        if (envNames !== undefined && (!loadEnvironment || !Array.isArray(envNames) || envNames.some(name => typeof name !== "string") || isRemote)) throw new Error("Invalid local environment variable selection");
        const extraEnv = loadEnvironment && Array.isArray(envNames) ? await loadEnvironment(envNames) : undefined;
        const execCwd = isRemote ? (env!.remoteDir ?? undefined) : projectRoot;
        const activeExecutor = isRemote ? env!.shell : executor;

        // --- 沙盒审批（D8：远程命令走 shell_exec:remote + [env:<host>] 前缀）---
        if (sandbox) {
          let decision;
          try {
            decision = await sandbox.check(
              isRemote ? `[env:${env!.host}] ${approvalContent}` : approvalContent,
              { source: isRemote ? "shell_exec:remote" : "shell_exec" },
            );
          } catch (e) {
            return {
              success: false,
              data: null,
              error: `sandbox check failed: ${e instanceof Error ? e.message : String(e)}`,
            };
          }
          if (decision.decision === "deny") {
            const reason = decision.reason ? ` (${decision.reason})` : "";
            return {
              success: false,
              data: null,
              error: `Command denied by user/sandbox${reason}: ${approvalContent.slice(0, 200)}`,
            };
          }
        }

        // --- 执行 ---
        let res;
        if (effectiveScript) {
          res = await activeExecutor.runScript(effectiveScript, timeout, idleTimeoutMs, execCwd, stdin, extraEnv);
        } else {
          res = await activeExecutor.run(effectiveCommand!, timeout, idleTimeoutMs, execCwd, stdin, extraEnv);
        }

        let safeOutput = res.output;
        for (const value of Object.values(extraEnv ?? {}).sort((first, second) => second.length - first.length)) if (value) safeOutput = safeOutput.split(value).join("[REDACTED]");
        const output = truncateOutput(safeOutput);

        if (res.success) {
          return {
            success: true,
            data: { output, exitCode: res.exitCode, progress: res.progressFooter },
          };
        }

        const cause = res.idleTimedOut
          ? `stalled (no output for ${(idleTimeoutMs / 1000).toFixed(0)}s); `
          : res.timedOut
            ? `timed out after ${timeout}ms; `
            : "";
        const detail =
          (res.spawnError ? `spawn error: ${res.spawnError}; ` : "") +
          cause +
          `exit code ${res.exitCode ?? "?"}` +
          (res.signal ? ` (signal ${res.signal})` : "") +
          `; ${res.progressFooter}`;

        // 探索提示仅对 command 模式有意义
        const hintCommand = effectiveCommand || "";
        const explorationHint =
          hintCommand && shouldAttachExplorationHint(hintCommand, output, detail)
            ? explorationFailureHint()
            : null;
        const psQuotingHint =
          !isRemote
          && activeExecutor.kind === "powershell"
          && hintCommand.includes('\\"')
          && /SyntaxError|unterminated string|ParserError|MissingEndQuote|UnexpectedToken/i.test(output)
            ? "Hint: PowerShell does not treat \\\" as an escape inside double-quoted strings. Pass inline code via 'stdin' (e.g. command: 'python -', stdin: '...') or use a PowerShell single-quoted here-string (@'\\n...\\n'@) via 'script'."
            : null;
        const winPythonHint = buildWindowsPythonFailureHint({
          command: approvalContent,
          output,
          exitCode: res.exitCode,
          idleTimedOut: Boolean(res.idleTimedOut),
          isWindowsPowerShell: !isRemote && activeExecutor.kind === "powershell",
        });
        const hint = [explorationHint, psQuotingHint, winPythonHint].filter(Boolean).join("\n") || null;
        const outputWithHint = hint ? `${output}\n\n${hint}` : output;
        const label = effectiveScript
          ? (script ? "script" : "command (auto-routed to script)")
          : "command";
        const errorBase = `Command failed [${detail}]: ${label} = ${approvalContent.slice(0, 200)}`;

        return {
          success: false,
          data: {
            output: outputWithHint,
            exitCode: res.exitCode,
            signal: res.signal,
            detail,
            progress: res.progressFooter,
            idleTimedOut: res.idleTimedOut,
            timedOut: res.timedOut,
            explorationHint: hint ?? undefined,
          },
          error: hint ? `${errorBase}\n${hint}` : errorBase,
        };
      } finally {
        // 远程环境无论成功/审批拒绝/异常都归还连接（本地 executor 无 dispose 语义）
        if (isRemote) {
          await env!.dispose().catch(() => {});
        }
      }
    },
  };
}
