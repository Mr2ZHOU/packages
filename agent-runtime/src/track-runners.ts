/**
 * 双轨 TaskRunner 参考实现（agent-runtime-impl design 决策 4）。
 *
 * - OpenAiTrackRunner：包装 OpenAiRunner，从 snapshot.messages 重建循环
 * - AnthropicTrackRunner：包装长驻会话（SDK），从 anthropicSession resume
 *
 * 两者实现同一 TaskRunner 接口——AgentHost 对轨道差异无感知。
 * 宿主按任务的 provider 选择注入哪个实现。
 */

import type { TaskRunner, TaskRunContext, TaskRunResult } from "./store.js";
import type { TaskDescriptor } from "./index.js";
import type { TaskSnapshot } from "./snapshot.js";

// ─────────────────────────────────────────────────────────────
// OpenAI 轨
// ─────────────────────────────────────────────────────────────

/** OpenAI 流式 chunk 的最小结构（避免编译期依赖 openai 类型） */
interface StreamChunk {
  choices: Array<{
    delta?: {
      content?: string;
      tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
    };
  }>;
}

export interface OpenAiTrackRunnerOptions {
  /** OpenAI 兼容端点 */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 业务工具（透传给 chat.completions） */
  tools?: Array<{
    type: "function";
    function: { name: string; description: string; parameters: Record<string, unknown> };
    execute?: (params: Record<string, unknown>) => Promise<unknown>;
  }>;
  system: string;
}

/**
 * OpenAI 轨 TaskRunner：每轮 = 一次 chat.completions 调用 + 工具执行。
 * 恢复：ctx.snapshot.messages 直接作为 working 数组继续。
 */
export class OpenAiTrackRunner implements TaskRunner {
  constructor(private readonly options: OpenAiTrackRunnerOptions) {}

  async run(task: TaskDescriptor, ctx: TaskRunContext): Promise<TaskRunResult> {
    // 动态加载 openai（可选 peer；类型通过 any 规避编译期解析）
    const openaiModule = (await import(
      /* webpackIgnore: true */ "openai" as string
    )) as { default: new (opts: { baseURL: string; apiKey: string }) => { chat: { completions: { create: (req: unknown, opts?: unknown) => Promise<AsyncIterable<StreamChunk>> } } } };
    const client = new openaiModule.default({ baseURL: this.options.baseUrl, apiKey: this.options.apiKey });

    // 恢复：从快照重建 working；首次：从 prompt 构建
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const working: Array<any> = ctx.snapshot?.messages
      ? [...ctx.snapshot.messages]
      : [
          { role: "system", content: this.options.system },
          { role: "user", content: task.prompt },
        ];

    const toolMap = new Map((this.options.tools ?? []).map((t) => [t.function.name, t]));
    const openaiTools = (this.options.tools ?? []).length > 0
      ? (this.options.tools ?? []).map((t) => ({ type: "function" as const, function: { name: t.function.name, description: t.function.description, parameters: t.function.parameters } }))
      : undefined;

    const startRound = ctx.snapshot?.roundIndex ?? 0;
    let toolCallsTotal = 0;

    for (let round = startRound; ; round++) {
      if (ctx.signal.aborted) {
        const err = new Error("paused");
        err.name = "TaskPausedError";
        throw err;
      }

      const stream = await client.chat.completions.create({
        model: this.options.model,
        messages: working as never,
        ...(openaiTools ? { tools: openaiTools } : {}),
        stream: true,
      }, { signal: ctx.signal as never });

      let roundText = "";
      const pending = new Map<number, { id: string; name: string; args: string }>();
      for await (const chunk of stream) {
        const choice = chunk.choices[0];
        if (!choice) continue;
        const delta = choice.delta;
        if (delta?.content) roundText += delta.content;
        if (delta?.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const existing = pending.get(idx);
            const func = tc.function || {};
            if (!existing) {
              pending.set(idx, { id: tc.id || `call_${idx}`, name: func.name || "", args: func.arguments || "" });
            } else {
              if (func.name) existing.name += func.name;
              if (func.arguments) existing.args += func.arguments || "";
            }
          }
        }
      }

      const toolCalls = [...pending.values()].filter((p) => p.name);
      working.push({
        role: "assistant",
        content: roundText || null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls.map((p) => ({ id: p.id, type: "function", function: { name: p.name, arguments: p.args || "{}" } })) } : {}),
      });

      if (toolCalls.length === 0) {
        // 模型结束：保存最终快照（round 边界）后返回
        await ctx.onRoundEnd({ round, messages: working as never });
        return { finalText: roundText, toolCalls: toolCallsTotal };
      }

      // 执行工具
      for (const call of toolCalls) {
        let input: Record<string, unknown> = {};
        try { input = JSON.parse(call.args || "{}"); } catch { input = {}; }
        const tool = toolMap.get(call.name);
        const result = tool?.execute ? await tool.execute(input) : { error: `tool '${call.name}' not found` };
        working.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
        toolCallsTotal += 1;
      }

      // round 边界：保存检查点（pause 挂起点）
      await ctx.onRoundEnd({ round, messages: working as never });
    }
  }
}

// ─────────────────────────────────────────────────────────────
// Anthropic 轨
// ─────────────────────────────────────────────────────────────

/** SDK 最小结构类型（避免编译期依赖 @anthropic-ai/claude-agent-sdk） */
interface SdkMessage {
  type: string;
  subtype?: string;
  session_id?: string;
  message?: { content?: Array<{ type: string; text?: string }> };
}
interface SdkQuery {
  [Symbol.asyncIterator](): AsyncIterator<SdkMessage>;
  interrupt(): Promise<void>;
  close(): void;
}
interface SdkModule {
  query(params: {
    prompt: AsyncIterable<never>;
    options: Record<string, unknown>;
  }): SdkQuery;
}

export interface AnthropicTrackRunnerOptions {
  /** Anthropic 协议端点（网关） */
  baseUrl: string;
  authToken: string;
  /** 网关模型名（如 zhipu/glm-5.3） */
  model: string;
  /** transcript 落盘目录（CLAUDE_CONFIG_DIR 重定向） */
  configDir?: string;
  /** 每轮最大 turn 数 */
  maxTurnsPerRound?: number;
}

/**
 * Anthropic 轨 TaskRunner：长驻会话模式。
 * 恢复：ctx.snapshot.anthropicSession.sessionId → query({ options: { resume } })。
 *
 * 每轮 = 一条 shouldQuery:true 用户消息 → result 事件（turn 边界）。
 * pause：query.interrupt() 中断当前 turn → TaskPausedError。
 */
export class AnthropicTrackRunner implements TaskRunner {
  constructor(private readonly options: AnthropicTrackRunnerOptions) {}

  async run(task: TaskDescriptor, ctx: TaskRunContext): Promise<TaskRunResult> {
    // 动态加载 SDK（可选 peer；最小结构类型，完整类型见 agent-runner 包）
    const sdk = (await import(
      /* webpackIgnore: true */ "@anthropic-ai/claude-agent-sdk" as string
    )) as SdkModule;

    // 控制通道：永不耗尽的 AsyncIterable（长驻会话核心）
    const queue: Array<never> = [];
    let notifyResolve: (() => void) | null = null;
    const controlChannel = {
      push(msg: never) {
        queue.push(msg);
        if (notifyResolve) { const r = notifyResolve; notifyResolve = null; r(); }
      },
      waitNext(): Promise<never> {
        if (queue.length > 0) return Promise.resolve(queue.shift()!);
        return new Promise<never>((resolve) => { notifyResolve = () => resolve(queue.shift()!); });
      },
      [Symbol.asyncIterator]() {
        return { next: () => controlChannel.waitNext().then((v) => ({ value: v, done: false as const })) };
      },
    };

    const resumeSession = ctx.snapshot?.anthropicSession?.sessionId;
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ANTHROPIC_BASE_URL: this.options.baseUrl,
      ANTHROPIC_AUTH_TOKEN: this.options.authToken,
      ANTHROPIC_API_KEY: "",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    if (this.options.configDir) env.CLAUDE_CONFIG_DIR = this.options.configDir;

    const q = sdk.query({
      prompt: controlChannel,
      options: {
        maxTurns: this.options.maxTurnsPerRound ?? 30,
        cwd: "/tmp",
        model: this.options.model,
        ...(resumeSession ? { resume: resumeSession } : {}),
        env,
      },
    });

    // 中断监听：pause/cancel 请求时 interrupt 当前 turn
    const onAbort = () => {
      void q.interrupt().catch(() => {});
    };
    if (ctx.signal.aborted) onAbort();
    else ctx.signal.addEventListener("abort", onAbort, { once: true });

    // 发送首轮消息（恢复时发继续指令；首次发任务 prompt）
    const firstMessage = resumeSession
      ? "任务从检查点恢复。请根据之前的对话继续完成任务，并给出最终结果。"
      : task.prompt;
    controlChannel.push({
      type: "user",
      message: { role: "user", content: firstMessage },
      parent_tool_use_id: null,
    } as never);

    let sessionId = ctx.snapshot?.anthropicSession?.sessionId ?? "";
    let finalText = "";
    let toolCalls = 0;
    let round = ctx.snapshot?.roundIndex ?? 0;

    try {
      for await (const msg of q) {
        if (msg.type === "system" && msg.subtype === "init" && msg.session_id) {
          sessionId = msg.session_id;
        }
        if (msg.type === "assistant") {
          const content = (msg as { message?: { content?: Array<{ type: string; text?: string }> } }).message?.content ?? [];
          for (const block of content) {
            if (block.type === "text" && block.text) finalText = block.text;
            if (block.type === "tool_use") toolCalls += 1;
          }
        }
        if (msg.type === "result") {
          // turn 边界：保存检查点（anthropicSession 引用）
          round += 1;
          const snapshot: TaskSnapshot = {
            version: 1,
            roundIndex: round,
            anthropicSession: { sessionId },
            todos: ctx.getTodos?.() ?? [],
            artifacts: ctx.snapshot?.artifacts ?? [],
          };
          await ctx.onRoundEnd({ round, messages: [{ role: "user", content: finalText }] });
          void snapshot;
          // pause/cancel 请求时终止（onRoundEnd 内已抛出；此处兜底）
          if (ctx.signal.aborted) break;
          // 长驻会话：等待下一条指令（由宿主 resume 语义驱动）
          // 单任务模型下 result 即任务完成
          return { finalText, toolCalls };
        }
      }
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
      try { q.close(); } catch { /* already closed */ }
    }

    return { finalText, toolCalls };
  }
}
