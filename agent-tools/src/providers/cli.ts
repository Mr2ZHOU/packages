import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { Tool, ToolResult, SandboxGate } from "@zero/agent-types";
import { getSandboxGate } from "@zero/agent-types";
import type { ToolProvider, ToolDescriptor, ToolFactoryCtx } from "../provider.js";
import { runManagedProcess, formatProgressFooter } from "../shared/run-process.js";
import { logEntry } from "../shared/event-sink.js";

const MAX_OUTPUT_BYTES = 8 * 1024;
// 同步抬高 CLI yaml 工具的默认/最大超时（原 120s / 600s），让长任务有更多余量。
// 与 shell_exec / opencli 工具对齐：300s / 1800s。
const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 1_800_000;
// 默认 idle 60s：yaml 配的命令五花八门（gh / docker / npm / kubectl），普遍会持续
// 输出；60s 没动静就 kill，避免一条 hang 命令吃掉整个工具调用窗口。
const DEFAULT_IDLE_MS = 60_000;

/**
 * CLI yaml schema v1 —— `config/tools/<name>.yaml`
 *
 * ```yaml
 * name: my-grep                 # 必填；kebab-case
 * description: 调用 rg 搜索文件
 * command: rg                   # 必填；可执行二进制名（PATH 内或绝对路径）
 * defaultArgs: ["--json"]      # 可选；总是放在前面
 * argsTemplate: ["{{pattern}}", "{{path}}"]  # 可选；按顺序占位拼 argv
 * paramsSchema:                 # 可选；JSON Schema 风格（最小子集）
 *   type: object
 *   properties:
 *     pattern: { type: string }
 *     path:    { type: string }
 *   required: [pattern]
 * timeoutMs: 30000              # 可选
 * ```
 */
export interface CliToolDef {
  name: string;
  description?: string;
  command: string;
  defaultArgs?: string[];
  argsTemplate?: string[];
  paramsSchema?: Record<string, unknown>;
  timeoutMs?: number;
}

/**
 * CliProvider —— 扫描 `config/tools/*.yaml`，每 yaml 生成一个 spawn-based 工具。
 *
 * 安全模型：
 * - 永远走 `child_process.spawn` 的 argv 形式（shell:false），不走字符串 shell；
 * - `argsTemplate` 用 `{{var}}` 占位替换，参数值整体作为一个 argv 元素，不会被 shell 解释；
 * - 不限制可执行二进制（单用户本机场景信任用户）。
 */
export class CliProvider implements ToolProvider {
  readonly id = "cli";

  private dir: string;
  private tools: Map<string, CliToolDef> = new Map();

  constructor(opts: { dir: string }) {
    this.dir = opts.dir;
    this.reload();
  }

  list(): ToolDescriptor[] {
    return [...this.tools.values()].map((d) => ({
      name: d.name,
      description: d.description || `External CLI: ${d.command}`,
      provider: this.id,
      paramsSchema: d.paramsSchema,
      source: path.join(this.dir, `${d.name}.yaml`),
    }));
  }

  build(name: string, ctx: ToolFactoryCtx): Tool | null {
    const def = this.tools.get(name);
    if (!def) return null;
    return makeCliTool(def, getSandboxGate(ctx));
  }

  reload(): void {
    this.tools.clear();
    if (!fs.existsSync(this.dir)) return;
    const files = fs.readdirSync(this.dir).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"));
    for (const file of files) {
      const abs = path.join(this.dir, file);
      try {
        const raw = fs.readFileSync(abs, "utf-8");
        const parsed = parseYaml(raw) as CliToolDef | null;
        if (!parsed || typeof parsed !== "object") continue;
        const def = validateAndNormalize(parsed, abs);
        if (def) this.tools.set(def.name, def);
      } catch (e) {
        logEntry("warn", "CliProvider", `failed to parse '${abs}': ${e}`);
      }
    }
  }

  /** 工具来源目录（绝对路径） */
  getDir(): string {
    return this.dir;
  }

  /** 检查某 name 是否由本 provider 提供（不构造实例） */
  hasTool(name: string): boolean {
    return this.tools.has(name);
  }
}

/** 校验 yaml 解析结果并归一化字段；失败返回 null 并打印 warn */
function validateAndNormalize(raw: CliToolDef, sourcePath: string): CliToolDef | null {
  if (!raw.name || typeof raw.name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,60}$/i.test(raw.name)) {
    logEntry("warn", "CliProvider", `'${sourcePath}': invalid 'name'`);
    return null;
  }
  if (!raw.command || typeof raw.command !== "string") {
    logEntry("warn", "CliProvider", `'${sourcePath}': 'command' is required`);
    return null;
  }
  return {
    name: raw.name,
    description: raw.description || `External CLI: ${raw.command}`,
    command: raw.command,
    defaultArgs: Array.isArray(raw.defaultArgs) ? raw.defaultArgs.map(String) : [],
    argsTemplate: Array.isArray(raw.argsTemplate) ? raw.argsTemplate.map(String) : [],
    paramsSchema: raw.paramsSchema && typeof raw.paramsSchema === "object" ? raw.paramsSchema : undefined,
    timeoutMs:
      typeof raw.timeoutMs === "number" && raw.timeoutMs > 0
        ? Math.min(raw.timeoutMs, MAX_TIMEOUT_MS)
        : undefined,
  };
}

/** 用占位符渲染 argv 模板；未提供的变量当作空串，但保留占位符告警 */
export function renderArgsTemplate(
  template: string[],
  params: Record<string, unknown>,
): { argv: string[]; missing: string[] } {
  const missing: string[] = [];
  const argv: string[] = [];
  for (const part of template) {
    let rendered = part;
    const re = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;
    rendered = rendered.replace(re, (_m, key: string) => {
      if (params[key] === undefined || params[key] === null) {
        missing.push(key);
        return "";
      }
      return String(params[key]);
    });
    argv.push(rendered);
  }
  return { argv, missing };
}

function makeCliTool(def: CliToolDef, sandbox?: SandboxGate): Tool {
  const baseSchema =
    def.paramsSchema || ({ type: "object", properties: {}, required: [] } as Record<string, unknown>);
  return {
    definition: {
      name: def.name,
      description: def.description || `External CLI: ${def.command}`,
      input_schema: baseSchema as { type: "object"; properties: Record<string, unknown>; required: string[] },
    },
    execute: async (params): Promise<ToolResult> => {
      const argv: string[] = [...(def.defaultArgs || [])];
      if (def.argsTemplate && def.argsTemplate.length > 0) {
        const { argv: rendered, missing } = renderArgsTemplate(def.argsTemplate, params || {});
        if (missing.length > 0) {
          return {
            success: false,
            data: null,
            error: `missing required template variables: ${[...new Set(missing)].join(", ")}`,
          };
        }
        argv.push(...rendered);
      }
      const timeoutMs = def.timeoutMs || DEFAULT_TIMEOUT_MS;

      // ── 沙盒审批：以「command + argv」整体作为待审批命令 ──
      const fullCommand = [def.command, ...argv].join(" ");
      if (sandbox) {
        let decision;
        try {
          decision = await sandbox.check(fullCommand, { source: `cli:${def.name}` });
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
            error: `Command denied by user/sandbox${reason}: ${fullCommand.slice(0, 200)}`,
          };
        }
      }

      return await spawnAndCollect(def.command, argv, timeoutMs);
    },
  };
}

async function spawnAndCollect(command: string, argv: string[], timeoutMs: number): Promise<ToolResult> {
  // 用统一的 runManagedProcess：用户在 config/tools/*.yaml 里可能配任何命令
  // （gh / docker / vercel / npm 等），其中相当一部分会派生子进程；必须按进程
  // 组 kill，且超时要立即返回，不能等 child 'close' —— 不然孙子进程挂着就卡死。
  //
  // 同时启用 idle timeout：真活的命令会持续吐进度，60s 没输出就大概率挂了，
  // 不必等满总超时。
  const r = await runManagedProcess(command, argv, {
    timeoutMs,
    idleTimeoutMs: DEFAULT_IDLE_MS,
    shell: false,
    maxOutputBytes: MAX_OUTPUT_BYTES * 2,
  });

  let output = r.stdout;
  if (r.stderr) output += `\n[stderr]\n${r.stderr}`;
  if (Buffer.byteLength(output, "utf8") > MAX_OUTPUT_BYTES) {
    output = output.slice(0, MAX_OUTPUT_BYTES) + "\n... [truncated]";
  }
  const trimmed = output.trim();
  const progress = formatProgressFooter(r);

  if (r.spawnError) {
    return { success: false, data: { argv, progress }, error: r.spawnError };
  }
  if (r.idleTimedOut) {
    return {
      success: false,
      data: { output: trimmed, exitCode: r.exitCode, argv, progress, idleTimedOut: true },
      error: `command stalled (no output for ${(DEFAULT_IDLE_MS / 1000).toFixed(0)}s); ${progress}`,
    };
  }
  if (r.timedOut) {
    return {
      success: false,
      data: { output: trimmed, exitCode: r.exitCode, argv, progress, timedOut: true },
      error: `command timed out after ${timeoutMs}ms; ${progress}`,
    };
  }
  if (r.overflowed) {
    return {
      success: false,
      data: { output: trimmed, exitCode: r.exitCode, argv, progress },
      error: "command output exceeded soft limit, process killed",
    };
  }
  if (r.exitCode === 0) {
    return { success: true, data: { output: trimmed || "(no output)", argv, progress } };
  }
  return {
    success: false,
    data: { output: trimmed, exitCode: r.exitCode, argv, progress },
    error: `command '${command}' exited with code ${r.exitCode}`,
  };
}
