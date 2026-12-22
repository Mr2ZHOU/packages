/**
 * MCP stdio client — 消费外部 MCP server（JSON-RPC over newline-delimited stdio）。
 *
 * agent-media-impl 决策 2：security-impl D1 预留的「未来外部 MCP 工具」槽位落地。
 * externalMcpTool 产物是 RunnerTool → anthropic 轨 canUseTool / openai 轨 dispatch /
 * PolicyEngine 三卡点自动覆盖（零额外门控代码）。
 *
 * 协议（spike 2026-09-06 实证）：initialize → notifications/initialized →
 * tools/list → tools/call；每行一个 JSON-RPC 消息；请求带超时；进程退出 reject
 * 全部在途请求。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { createInterface, type Interface } from "node:readline";
import type { RunnerTool } from "@zero/agent-types";

/** 外部工具的 inputSchema 形状（tools/list 返回，与 RunnerTool.inputSchema 同构） */
export interface ExternalToolSchema {
  type: string;
  properties?: Record<string, unknown>;
  required?: string[];
  [k: string]: unknown;
}

export interface ExternalToolInfo {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: ExternalToolSchema;
}

export interface McpStdioClientOptions {
  /** 启动命令（如 "bash"） */
  command: string;
  /** 启动参数（如 ["/path/run-mcp.sh"]） */
  args?: string[];
  /** 工作目录 */
  cwd?: string;
  /** initialize 握手超时 ms（缺省 60000） */
  startupTimeoutMs?: number;
  /** 单请求超时 ms（缺省 60000） */
  requestTimeoutMs?: number;
  /** 额外环境变量（合并进 process.env；用于注入代理等，不影响调用方环境） */
  env?: Record<string, string>;
}

interface Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class McpStdioClient {
  private child: ChildProcess | null = null;
  private rl: Interface | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private exited = false;

  private readonly options: Required<Pick<McpStdioClientOptions, "startupTimeoutMs" | "requestTimeoutMs">> &
    McpStdioClientOptions;

  constructor(options: McpStdioClientOptions) {
    this.options = { startupTimeoutMs: 60_000, requestTimeoutMs: 60_000, ...options };
  }

  /** spawn 子进程并完成 initialize 握手（幂等：已启动则直接返回） */
  async start(): Promise<void> {
    if (this.child) return;
    const child = spawn(this.options.command, this.options.args ?? [], {
      cwd: this.options.cwd ?? tmpdir(),
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, ...this.options.env },
    });
    this.child = child;
    this.exited = false;

    this.rl = createInterface({ input: child.stdout });
    this.rl.on("line", (line) => this.onLine(line));

    child.on("exit", () => {
      this.exited = true;
      this.rejectAllPending(new Error("MCP server process exited"));
    });
    child.on("error", (err) => {
      this.exited = true;
      this.rejectAllPending(new Error(`MCP server spawn failed: ${err.message}`));
    });

    try {
      await this.request(
        "initialize",
        {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "zero-mcp-client", version: "0.0.0" },
        },
        this.options.startupTimeoutMs,
      );
      this.notify("notifications/initialized");
    } catch (err) {
      this.close();
      throw err;
    }
  }

  private onLine(line: string): void {
    const s = line.trim();
    if (!s.startsWith("{")) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(s) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = msg.id;
    if (id !== undefined && this.pending.has(id as number)) {
      const p = this.pending.get(id as number)!;
      clearTimeout(p.timer);
      this.pending.delete(id as number);
      if (msg.error) {
        p.reject(new Error(`MCP error: ${JSON.stringify(msg.error)}`));
      } else {
        p.resolve((msg.result ?? {}) as Record<string, unknown>);
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
    if (!this.child || this.exited) {
      return Promise.reject(new Error(`MCP client not running (method: ${method})`));
    }
    const child = this.child;
    const stdin = child?.stdin;
    if (!child || !stdin) {
      return Promise.reject(new Error(`MCP client not running (method: ${method})`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  private notify(method: string, params: unknown = {}): void {
    this.child?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  /** 枚举外部工具（tools/list） */
  async listTools(): Promise<ExternalToolInfo[]> {
    const result = await this.request("tools/list", {}, this.options.requestTimeoutMs);
    return (result.tools ?? []) as ExternalToolInfo[];
  }

  /** 调用外部工具（tools/call）；返回 MCP result（content / structuredContent / isError） */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    return this.request("tools/call", { name, arguments: args }, timeoutMs ?? this.options.requestTimeoutMs);
  }

  /** 进程是否存活 */
  get running(): boolean {
    return this.child != null && !this.exited;
  }

  /** 关闭子进程并清理在途请求 */
  close(): void {
    this.exited = true;
    this.rejectAllPending(new Error("MCP client closed"));
    this.rl?.close();
    this.rl = null;
    this.child?.kill("SIGTERM");
    this.child = null;
  }
}

/** 从 MCP tools/call result 提取工具负载：优先 structuredContent，其次首个 text content 的 JSON */
export function extractToolPayload(result: Record<string, unknown>): Record<string, unknown> {
  const sc = result.structuredContent;
  if (sc && typeof sc === "object") return sc as Record<string, unknown>;
  const content = result.content;
  if (Array.isArray(content)) {
    const text = (content as Array<{ type?: string; text?: string }>).find((c) => c.type === "text")?.text;
    if (text) {
      try {
        return JSON.parse(text) as Record<string, unknown>;
      } catch {
        return { text };
      }
    }
  }
  return result;
}

/**
 * 把外部 MCP 工具适配为 RunnerTool（inputSchema 来自 tools/list）。
 * 产物经调度层三卡点（canUseTool / dispatch / policy）自动门控。
 */
export function externalMcpTool(
  client: McpStdioClient,
  info: ExternalToolInfo,
  options?: { timeoutMs?: number },
): RunnerTool {
  return {
    name: info.name,
    description: info.description ?? `External MCP tool: ${info.name}`,
    inputSchema: info.inputSchema as RunnerTool["inputSchema"],
    execute: async (input: Record<string, unknown>) => {
      try {
        const result = await client.callTool(info.name, input, options?.timeoutMs);
        const isError = result.isError === true;
        const payload = extractToolPayload(result);
        return {
          success: !isError,
          data: isError ? null : payload,
          ...(isError ? { error: JSON.stringify(payload) } : {}),
        };
      } catch (err) {
        return {
          success: false,
          data: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  } as RunnerTool;
}
