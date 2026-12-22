/**
 * LongLivedSdkRunner — Anthropic 轨长驻会话 runner（agent-runtime-impl design 决策 7）。
 *
 * 与 SdkRunner（单轮：string prompt → result 后 CLI 退出）不同，本 runner 使用
 * AsyncIterable prompt 控制通道：CLI 进程在 result 后保持存活，可继续对话。
 *
 * 关键机制（SDK 0.3.185 实证，见 runtime-spike.mjs）：
 * - prompt: AsyncIterable → stdin 保持打开，result 消息不终止迭代器
 * - 每个 result = turn 边界 → onRoundEnd 挂起点
 * - interrupt() 可中断当前 turn，会话仍可用
 * - resume: sessionId 跨进程恢复上下文（transcript 由 SDK 持久化）
 *
 * 现有 SdkRunner 单轮路径保持不变（chat 路由零回归）；本类供
 * agent-runtime 的 TaskRunner 注入层使用。
 */

import { query } from "@anthropic-ai/claude-agent-sdk";
import { assertSdkEnabled } from "./sdk-disabled.js";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  AgentRunner,
  RunOptions,
  RunnerResult,
  RunnerMessage,
} from "@zero/agent-types";
import { buildSdkEnv, type SdkEnvOptions } from "./env.js";

/** 长驻会话的运行模式 */
export interface LongLivedRunOptions {
  /** 网关/端点配置（复用 SdkEnvOptions） */
  env: SdkEnvOptions;
  /** 网关模型名（如 zhipu/glm-5.3；CLI 默认模型名会被网关拒绝） */
  model: string;
  /** 每轮最大 turn 数 */
  maxTurnsPerRound?: number;
  /** transcript 落盘目录（CLAUDE_CONFIG_DIR 重定向；缺省 ~/.claude） */
  configDir?: string;
  /** 恢复：SDK session id（跨进程恢复上下文） */
  resumeSessionId?: string;
  /** 工作目录 */
  cwd?: string;
}

/**
 * 长驻会话 runner：实现 AgentRunner 接口，但 run() 语义为「执行一轮对话」。
 * 会话在多轮 run() 之间保持存活（同一 CLI 进程）。
 */
export class LongLivedSdkRunner implements AgentRunner {
  readonly name = "anthropic-longlived";
  private readonly opts: LongLivedRunOptions;
  /** 控制通道：永不耗尽的 AsyncIterable（保持 CLI 存活的核心） */
  private readonly queue: SDKUserMessage[] = [];
  private notifyResolve: (() => void) | null = null;
  private q: ReturnType<typeof query> | null = null;
  private sessionId: string | null = null;
  private consumerPromise: Promise<void> | null = null;
  private lastAssistantText = "";
  private toolCallCount = 0;
  private turnResults: Array<{ subtype: string; numTurns: number }> = [];

  constructor(opts: LongLivedRunOptions) {
    this.opts = opts;
  }

  /** 当前 SDK session id（首次 turn 后可用；持久化到 TaskSnapshot 用） */
  get currentSessionId(): string | null {
    return this.sessionId;
  }

  /** 启动长驻会话（幂等；首次 run 前自动调用） */
  private ensureSession(): void {
    if (this.q) return;
    const queue = this.queue;
    const waitNext = async (): Promise<SDKUserMessage> => {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => { this.notifyResolve = resolve; });
      }
      return queue.shift()!;
    };
    const controlChannel: AsyncIterable<SDKUserMessage> = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => ({ value: await waitNext(), done: false as const }),
        };
      },
    };

    const env: Record<string, string> = {
      ...buildSdkEnv(this.opts.env),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    if (this.opts.configDir) env.CLAUDE_CONFIG_DIR = this.opts.configDir;

    this.q = query({
      prompt: controlChannel,
      options: {
        maxTurns: this.opts.maxTurnsPerRound ?? 30,
        cwd: this.opts.cwd ?? "/tmp",
        model: this.opts.model,
        ...(this.opts.resumeSessionId ? { resume: this.opts.resumeSessionId } : {}),
        env,
      },
    });

    // 后台消费输出流：result 不终止迭代器（CLI 进程保持存活）
    this.consumerPromise = (async () => {
      try {
        for await (const msg of this.q!) {
          if (msg.type === "system" && msg.subtype === "init" && msg.session_id) {
            this.sessionId = msg.session_id;
          }
          if (msg.type === "assistant") {
            const content = (msg as { message?: { content?: Array<{ type: string; text?: string }> } }).message?.content ?? [];
            for (const block of content) {
              if (block.type === "text" && block.text) this.lastAssistantText = block.text;
              if (block.type === "tool_use") this.toolCallCount += 1;
            }
          }
          if (msg.type === "result") {
            this.turnResults.push({ subtype: msg.subtype, numTurns: msg.num_turns ?? 0 });
          }
        }
      } catch {
        // 流结束（CLI 退出 / close()）：会话终止
      }
    })();
  }

  /** 中断当前 turn（pause 语义）；会话仍可用 */
  async interrupt(): Promise<void> {
    if (this.q) await this.q.interrupt();
  }

  /** 关闭会话（CLI 进程退出） */
  async close(): Promise<void> {
    if (this.q) {
      try { this.q.close(); } catch { /* already closed */ }
      this.q = null;
    }
    if (this.consumerPromise) {
      await this.consumerPromise.catch(() => {});
      this.consumerPromise = null;
    }
  }

  /**
   * 执行一轮对话：发送 messages（拼接为一条用户消息），等待 result。
   * onRoundEnd 在 result 边界被调用（检查点挂起点）。
   */
  async run(opts: RunOptions): Promise<RunnerResult> {
    assertSdkEnabled();
    this.ensureSession();

    // 把 RunnerMessage 拼接为一条用户消息（长驻会话下历史在 SDK transcript 中，
    // 无需每次重放完整历史——与单轮模式的 buildPromptFromMessages 不同）
    const text = opts.messages
      .map((m) => (typeof m.content === "string" ? m.content : "[multi-part]"))
      .join("\n\n");

    const turnBefore = this.turnResults.length;
    this.queue.push({
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
    } as SDKUserMessage);
    if (this.notifyResolve) {
      const r = this.notifyResolve;
      this.notifyResolve = null;
      r();
    }

    // 等待本轮 result（turn 边界）
    const observed = this.turnResults.length;
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (this.turnResults.length > observed) { clearInterval(check); resolve(); }
      }, 100);
      // 兜底超时（10 分钟，与 SdkRunner idle 语义一致）
      setTimeout(() => { clearInterval(check); resolve(); }, 600_000);
    });
    void turnBefore;

    // round 边界：检查点挂起点
    if (opts.onRoundEnd) {
      await opts.onRoundEnd({
        round: this.turnResults.length,
        messages: [{ role: "user", content: text }, { role: "assistant", content: this.lastAssistantText }],
      });
    }

    return {
      finalText: this.lastAssistantText,
      toolCalls: [],
    };
  }
}
