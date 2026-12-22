import { query } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { assertSdkEnabled } from "./sdk-disabled.js";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  AgentRunner,
  RunOptions,
  RunnerResult,
  RunnerMessage,
  RunnerContentBlock,
  RunnerCallbacks,
  RecordedToolCall,
  ToolResult,
} from "@zero/agent-types";
import { LlmQuotaError, LlmProviderError, detectQuotaFromText, type LlmQuotaKind } from "@zero/agent-types";
import type { PolicyEngine, PolicyRequest } from "@zero/agent-security";
import { buildSdkEnv, type SdkEnvOptions } from "./env.js";
import {
  ZERO_MCP_NAME,
  createZeroMcpServerFromRunnerTools,
  toAllowedToolNamesFromRunnerTools,
  toToolAliasesFromRunnerTools,
  type FatalErrorSink,
} from "./zero-mcp.js";
import {
  askUserQuestionManager,
  ASK_USER_QUESTION_KIND,
  type AskQuestionItem,
} from "./ask-user/manager.js";
import {
  createSdkCallRecord,
  recordToolUse,
  recordToolResult,
  recordEvent,
  dumpSdkCallRecord,
} from "./sdk-call-record.js";

const MCP_PREFIX = `mcp__${ZERO_MCP_NAME}__`;

/**
 * 服务端「连续无消息」兜底超时默认值。
 *
 * 语义：这是 **idle 超时**，不是硬性总时长上限。每次收到 SDK 消息（token /
 * 思考 / 工具调用 / 工具结果等任意事件）都会重置计时；只有「连续
 * DEFAULT_OVERALL_TIMEOUT_MS 毫秒完全无任何消息」才判定为真正 hang 并 abort。
 *
 * 这样做的原因：复杂分析任务（长思考、多轮工具调用）在持续产出事件时，
 * 运行总时长可能远超 10 分钟，若用「一次性硬 deadline」会在模型仍在正常
 * 输出时误杀。idle 语义下：模型持续输出 → 永不误杀；模型真正 hang（零事件、
 * 零错误、query() 永不 resolve）→ 到点必 abort，兜住前端最终退出「思考中」。
 *
 * 注意：该值与前端 90s stall timer 相互独立——前端 stall 是「90 秒无 SSE
 * 事件主动 abort」，服务端这个 10min 是「连续 10 分钟无 SDK 消息」的最终兜底。
 */
const DEFAULT_OVERALL_TIMEOUT_MS = 10 * 60_000; // 10 分钟

/**
 * 「空/畸形响应」类瞬时错误的有限重试参数。
 *
 * 这类错误由 Anthropic SDK 原生 CLI 在收到网关/代理返回的 HTTP 200 但响应体
 * 为空或畸形时抛出（原文：`API returned an empty or malformed response (HTTP 200)`）。
 * 它属于可重试的瞬时故障（网关偶发截断），不是鉴权/参数错误，因此这里做有限次
 * 退避重试，避免直接抛给上游让整轮委派失败。
 *
 * 与 `apps/server/src/ide/indexing/embedding-client.ts` 的 DEFAULT_BACKOFF_MS 保持一致：
 * 最多重试 2 次，退避 2s / 4s。
 */
const EMPTY_MALFORMED_RETRY_BACKOFF_MS = [2_000, 4_000];

/**
 * 判断某次失败是否命中「空/畸形响应（HTTP 200）」瞬时错误。
 * 同时覆盖 SDK 把该错误归一化为 LlmProviderError 后的 message。
 */
function isEmptyMalformedResponseError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /empty or malformed response/i.test(message) || /malformed response\s*\(http 200\)/i.test(message);
}

/**
 * 判断是否属于「超时 / abort / 用户中断」类错误。
 * 这类错误必须直接透传，绝不进入「空/畸形响应」重试循环——否则重试会把
 * 已经 abort 的调用再拉起一次，前端仍会卡在「思考中」。
 */
function isTimeoutOrAbortError(error: unknown): boolean {
  if (error instanceof LlmProviderError || error instanceof LlmQuotaError) {
    return /模型请求超时|模型调用已被中断|aborted|timeout|中断/i.test(error.message);
  }
  const message = error instanceof Error ? error.message : String(error);
  return /aborted|timeout/i.test(message);
}

/** 去掉 MCP 工具名前缀用于前端展示 */
function stripPrefix(name: string): string {
  return name.startsWith(MCP_PREFIX) ? name.slice(MCP_PREFIX.length) : name;
}

/**
 * 为 policy 判定生成结构化 target 摘要（agent-security-impl）。
 * 不再拼接审批字符串：命令/路径/URL 等关键字段直接序列化，
 * 引擎按域规则解析。截断防止超长输入拖垮规则匹配。
 */
function summarizeToolTarget(toolName: string, input: Record<string, unknown>): string {
  const keys = ["command", "script", "path", "filePath", "url", "pattern", "query", "dirPath"];
  const parts: string[] = [];
  for (const k of keys) {
    const v = input[k];
    if (typeof v === "string" && v.trim()) {
      parts.push(`${k}: ${v.slice(0, 500)}`);
    }
  }
  if (parts.length === 0) {
    try {
      return `${toolName} ${JSON.stringify(input).slice(0, 500)}`;
    } catch {
      return toolName;
    }
  }
  return parts.join(" | ");
}

export interface SdkRunnerOptions {
  /** Anthropic 模型名（"claude-sonnet-4-20250514"*/
  model: string;
  /** SDK env 组装参数（base url / auth token / 模型别名映射*/
  env: SdkEnvOptions;
  /**
   * 连续无消息超时上限（毫秒）。这是 idle 语义：每次收到 SDK 消息都会重置
   * 计时，只有「连续 timeoutMs 毫秒完全无消息」才 abort，用于兜底「真正
   * hang、零事件」的场景。模型持续输出时不会被误杀。
   * 默认 {@link DEFAULT_OVERALL_TIMEOUT_MS}（10 分钟）；传 0 或负数则禁用。
   */
  timeoutMs?: number;
  /**
   * observability sink（agent-observability-impl）：注入后飞行记录异常出口
   * emit run.exit 事件；未注入时 console.log dump（零回归）。
   */
  observability?: import("@zero/agent-observability").ObservabilityStore;
}

/**
 * SdkRunner —Anthropic 协议轨（默认） *
 * 工具集合`RunOptions.tools` 注入（由调用方按角色白名单构建），不再持有全局工具 * env model 通过构造期参数注入（不import src/config.ts），SDK 消息流被
 * 映射成统一回调 */
export class SdkRunner implements AgentRunner {
  readonly name = "anthropic";
  private readonly model: string;
  private readonly envOpts: SdkEnvOptions;
  private readonly timeoutMs: number;
  private readonly observability?: import("@zero/agent-observability").ObservabilityStore;

  constructor(opts: SdkRunnerOptions) {
    this.model = opts.model;
    this.envOpts = opts.env;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_OVERALL_TIMEOUT_MS;
    this.observability = opts.observability;
  }

  async run(opts: RunOptions): Promise<RunnerResult> {
    assertSdkEnabled();
    // 「空/畸形响应（HTTP 200）」属于可重试的瞬时错误，这里做有限次退避重试。
    // 其余错误（quota / auth / 参数 / abort 等）一律直接透传，保持原有分类与上报不变。
    const maxAttempts = EMPTY_MALFORMED_RETRY_BACKOFF_MS.length + 1;
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await this.runOnce(opts);
      } catch (e) {
        lastError = e;
        if (
          attempt >= EMPTY_MALFORMED_RETRY_BACKOFF_MS.length ||
          !isEmptyMalformedResponseError(e) ||
          isTimeoutOrAbortError(e) ||
          opts.signal?.aborted === true
        ) {
          throw e;
        }
        await new Promise((r) => setTimeout(r, EMPTY_MALFORMED_RETRY_BACKOFF_MS[attempt]));
      }
    }
    throw lastError;
  }

  private async runOnce(opts: RunOptions): Promise<RunnerResult> {
    const { system, messages, tools, callbacks, maxRounds, signal, supportAskUser, compactor } = opts;
    const askUserEnabled = supportAskUser !== false;
    const askUser = opts.askUser ?? askUserQuestionManager;
    let compactedMessages = messages;
    if (compactor) {
      const compactResult = await compactor.compact(messages);
      if (compactResult) {
        compactedMessages = compactResult.messages;
        callbacks.onCompact?.({
          type: "done",
          beforeTokens: compactResult.beforeTokens,
          afterTokens: compactResult.afterTokens,
          segmentsCompacted: compactResult.segmentsCompacted,
        });
      }
    }

    // ── 配置预校验：baseUrl/apiKey 为空时立即抛错，避免 SDK 回退到官方 API
    // 后重试 2 次 × 10 分钟超时 = 30 分钟 hang（前端"一直思考中"） ──
    if (!this.envOpts.baseUrl || !this.envOpts.baseUrl.trim()) {
      throw new LlmProviderError(
        "Anthropic baseUrl 未配置，无法调用模型。请在设置中配置正确的 API 端点。",
        { provider: "anthropic", rawMessage: "ANTHROPIC_BASE_URL is empty" },
      );
    }
    if (!this.envOpts.authToken || !this.envOpts.authToken.trim()) {
      throw new LlmProviderError(
        "Anthropic authToken 未配置，无法调用模型。请在设置中配置正确的 API Key。",
        { provider: "anthropic", rawMessage: "ANTHROPIC_AUTH_TOKEN is empty" },
      );
    }

    const abortController = new AbortController();
    if (signal) {
      if (signal.aborted) {
        abortController.abort();
      }
      else signal.addEventListener("abort", () => {
        abortController.abort();
      }, { once: true });
    }

    // ── 连续无消息（idle）deadline：每次收到 SDK 消息即重置，连续
    // OVERALL_TIMEOUT_MS 毫秒完全无消息才 abort ──
    // 这是兜底「真正 hang、零事件、零错误、query() 永不 resolve」的场景。
    // 与前端 90s stall timer 独立：前端看「90 秒无 SSE 事件」，这里看
    // 「连续 10 分钟无 SDK 消息」。模型持续输出（token / thinking / 工具
    // 调用 / 工具结果）时会不断重置计时，因此长任务不会被误杀。
    const OVERALL_TIMEOUT_MS = this.timeoutMs;
    let timedOut = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    // 等待人机交互（AskUserQuestion）期间暂停计时；用户作答/取消后恢复。
    let deadlinePaused = false;

    const armDeadlineTimer = () => {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      deadlineTimer = setTimeout(() => {
        if (!abortController.signal.aborted) {
          timedOut = true;
          abortController.abort();
        }
      }, OVERALL_TIMEOUT_MS);
    };

    /** 收到任意 SDK 消息时重置 idle 计时（暂停期间跳过）。 */
    const resetIdleDeadline = () => {
      if (OVERALL_TIMEOUT_MS <= 0 || deadlinePaused) return;
      armDeadlineTimer();
    };

    /** 暂停 idle 计时（等待用户作答期间不计入「无消息」超时）。 */
    const pauseDeadlineTimer = () => {
      if (OVERALL_TIMEOUT_MS <= 0) return;
      deadlinePaused = true;
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
    };

    /** 恢复 idle 计时（重新开始一个完整周期）。 */
    const resumeDeadlineTimer = () => {
      if (OVERALL_TIMEOUT_MS <= 0) return;
      deadlinePaused = false;
      armDeadlineTimer();
    };

    // idle deadline：初始 arm 一个完整周期，之后随消息 reset。
    // timeoutMs <= 0 时禁用。
    if (OVERALL_TIMEOUT_MS > 0) {
      armDeadlineTimer();
    }

    // 致命错误盒：sub-agent LlmQuotaError 时通过 MCP 适配层写入，
    // 触发 abort SDK 提前结束，本 runner finally rethrow 该错误
    // 这样可以quota 事件从任意深度的 sub-agent 一路冒到顶chat 路由
    let fatalError: Error | null = null;
    const fatalSink: FatalErrorSink = {
      capture: (err) => {
        // 只记一次：避免链式调用反复覆盖
        if (!fatalError) fatalError = err;
      },
      onFatal: () => {
        if (!abortController.signal.aborted) abortController.abort();
      },
    };

    const mcpServer = createZeroMcpServerFromRunnerTools(tools, fatalSink);
    const allowedTools = toAllowedToolNamesFromRunnerTools(tools);
    // 模型偶尔会按 system prompt 里展示的短名（glob / grep / file_read …）发起
    // tool_use，SDK 默认按字面名解析就会 "No such tool available"。toolAliases 
    // 名字解析阶段把短名重定向mcp__zero__<name> 的真实工具，长名调用不受影响
    const toolAliases = toToolAliasesFromRunnerTools(tools);
    // AskUserQuestion 是 SDK 内置工具，不在 zero MCP server 里。模型偶尔会
    // 仿照其他 mcp__zero__* 工具、按全名 `mcp__zero__AskUserQuestion` 发起调用，
    // SDK 直接解析会在 zero MCP server 里找不到该工具，报 "No such tool available"。
    // 这里把全名重定向回内置工具名，命中 builtinTools 里的 AskUserQuestion，
    // 进而走 canUseTool 拦截弹窗（isAskUserToolName 的消息解析层早已兼容此全名，
    // 此处补齐工具执行层的名字解析）。
    if (askUserEnabled) {
      toolAliases[`mcp__${ZERO_MCP_NAME}__AskUserQuestion`] = "AskUserQuestion";
    }

    // AskUserQuestion SDK 的内置工具。它不走 request_user_dialog 通路
    // 我们把所有内置工具关掉（builtinTools:[]）后，模型若仍尝试调AskUserQuestion
    // SDK 会回 "AskUserQuestion exists but is not enabled in this context"
    // 所以当本次运行允许 AskUser 时，必须"AskUserQuestion" 加回内置工具集
    //
    // 关键：不要把 AskUserQuestion 加进 allowedTools
    // allowedTools 会让工具免审批直接执行，跳过 canUseTool 回调
    // AskUserQuestion checkPermissions 返回 {behavior:"ask"}，需要走
    // canUseTool 回调来拦截并通过 askUserQuestionManager 把问题推到前端
    // 如果allowedTools 自动放行，工具会以空 answers 执行
    // 返回 "The user did not answer the questions."
    const builtinTools: string[] = askUserEnabled ? ["AskUserQuestion"] : [];

    const recorded: RecordedToolCall[] = [];
    const toolUseNames = new Map<string, string>();
    const toolUseInputs = new Map<string, Record<string, unknown>>();
    const assistantTextParts: string[] = [];
    let finalText = "";

    callbacks.onThinking?.("...");

    // AskUserQuestion 的交互处理在 canUseTool 回调中（见下）
    // AskUserQuestion SDK builtin tool，其 checkPermissions 返回
    // { behavior: "ask" }，触canUseTool——它不走 request_user_dialog /
    // onUserDialog 通路。onUserDialog 仅用refusal_fallback_prompt 
    // 真正dialog kind，当前项目暂未启用

    const prompt = buildPromptFromMessages(compactedMessages);

    // ── 飞行记录器：累积 query 入参、工具调用链、事件流摘要 ──
    const sdkRecord = createSdkCallRecord({
      model: this.model,
      baseUrl: this.envOpts.baseUrl,
      maxTurns: maxRounds,
      askUserEnabled,
      builtinTools,
      allowedTools,
      toolAliasesCount: Object.keys(toolAliases).length,
      systemPrompt: system,
      messagesPreview: messages.map((m) => renderMessagePreview(m)),
      messagesCount: messages.length,
    });

    const q = query({
      prompt,
      options: {
        env: buildSdkEnv(this.envOpts),
        model: this.model,
        systemPrompt: system,
        mcpServers: { [ZERO_MCP_NAME]: mcpServer },
        // 关掉 SDK 内置工具集（Bash / Glob / Grep / Read / Write …）。我们只走自
        // 注册MCP 工具 `mcp__zero__*`，否则模型会选用内置 Bash，触SDK 自带
        // 的命令审批层（“multiple operations / requires approval”），与项目内置
        // sandboxManager 的审批通路冲突，且根本走不到我们的允许路径
        //
        // 唯一例外：AskUserQuestion SDK 的内置工具，角色允许 AskUser
        // 时按需放回（见 builtinTools 计算）
        tools: builtinTools,
        allowedTools,
        toolAliases,
        settingSources: [],
        maxTurns: maxRounds,
        includePartialMessages: true,
        abortController,
        // AskUserQuestion SDK builtin tool，其 checkPermissions 返回
        // { behavior: "ask", message: "Answer questions?" }，触发本回调
        // 它不request_user_dialog / onUserDialog 通路——那是给
        // refusal_fallback_prompt 等真正的 dialog kind 用的
        //
        // 正确做法：在 canUseTool 中拦AskUserQuestion，通过
        // askUserQuestionManager SSE 把问题推到前端，等用户回答后
        // answers 注入 updatedInput，让 CLI tool call() 方法使用
        canUseTool: async (
          toolName: string,
          input: Record<string, unknown>,
          options: { signal: AbortSignal; toolUseID?: string },
        ) => {
          // ── policy 卡点（agent-security-impl）：前置于 AskUserQuestion 拦截 ──
          // deny 直接拒绝；prompt 经 ApprovalBridge（若注入）；allow 落回原有逻辑。
          // 未注入 policy 时零行为变化。
          const policy = opts.policy;
          if (policy && toolName !== "AskUserQuestion" && toolName !== ASK_USER_QUESTION_KIND) {
            const policyRequest: PolicyRequest = {
              domain: "command",
              action: toolName,
              target: summarizeToolTarget(toolName, input),
              role: "agent",
              context: { toolName, input },
              correlation: { track: "tool", id: randomUUID() },
            };
            const decision = await policy.evaluate(policyRequest, {
              roots: [],
              deniedPaths: [],
              allowedHosts: [],
            });
            if (decision.decision === "deny") {
              return {
                behavior: "deny" as const,
                message: `denied by policy: ${decision.reason}`,
              };
            }
            if (decision.decision === "prompt") {
              // prompt 决策（platform-integration-gaps 决策 3）：有 policyBridge
              // → await 征询（allow 放行 / deny 拒绝）；无 → fail-closed 拒绝
              // （现行为不变）。Bridge 抛异常按 deny 处理（fail-closed 贯穿）。
              const bridge = opts.policyBridge;
              if (!bridge) {
                return {
                  behavior: "deny" as const,
                  message: `approval required by policy and no approval channel available: ${decision.reason}`,
                };
              }
              try {
                const verdict = await bridge({
                  operation: policyRequest.action,
                  risk: decision.assessedRisk,
                  reason: decision.reason,
                  toolName,
                  input,
                  correlation: policyRequest.correlation,
                });
                if (verdict === "deny") {
                  return {
                    behavior: "deny" as const,
                    message: `denied by approval bridge: ${decision.reason}`,
                  };
                }
              } catch (err) {
                return {
                  behavior: "deny" as const,
                  message: `approval bridge failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
                };
              }
            }
          }
          if (toolName === "AskUserQuestion" || toolName === ASK_USER_QUESTION_KIND) {
            const normalizedInput = normalizeAskUserToolInput(input);
            const questions = normalizeQuestions(normalizedInput.questions);

            if (questions.length === 0) {
              return {
                behavior: "deny" as const,
                message: "AskUserQuestion: no valid questions after normalization",
              };
            }

            let res;
            try {
              // 等待用户作答期间暂停整体 deadline 计时，与沙盒审批
              //「无超时、一直等待用户选择」的语义保持一致；作答/取消后
              // 从剩余时长继续，不额外占用整体 10 分钟兜底预算。
              pauseDeadlineTimer();
              try {
                res = await askUser.ask(questions, {
                  ...(options.toolUseID ? { toolUseId: options.toolUseID } : {}),
                  signal: options.signal,
                });
              } finally {
                resumeDeadlineTimer();
              }
            } catch (e) {
              return {
                behavior: "deny" as const,
                message: `AskUserQuestion: failed to ask user ${e instanceof Error ? e.message : String(e)}`,
              };
            }

            if (res.status === "cancelled") {
              return {
                behavior: "deny" as const,
                message: "User declined to answer questions",
              };
            }

            // 构建 answers: Record<string, string>，key 为问题文本，
            // value 为选中选项 label（多选时逗号分隔）
            // CLI tool call() 方法会读updatedInput.answers 并传
            // mapToolResultToToolResultBlockParam 生成最tool_result
            const answersObj: Record<string, string> = {};
            for (let i = 0; i < questions.length; i++) {
              const q = questions[i];
              const row = Array.isArray(res.answers[i]) ? res.answers[i] : [];
              answersObj[q.question] = row.join(", ");
            }

            return {
              behavior: "allow" as const,
              updatedInput: { ...normalizedInput, answers: answersObj },
            };
          }
          // MCP 工具allowedTools 免审批；其他内置工具不应该出现（tools:[]），
          // 但保险起见走 deny SDK 回退到默认行为
          return { behavior: "deny" as const, message: `tool ${toolName} not allowed` };
        },
        // onUserDialog / dialog-kinds 已移除
        // AskUserQuestion 不走 request_user_dialog 通路（它通过 canUseTool
        // 拦截处理）。onUserDialog 仅用refusal_fallback_prompt dialog
        // kind，当前项目暂未启用；如需启用，在此处重新添加
      },
    });

    try {
      let _lastEventTime = Date.now();
      for await (const msg of q) {
        // 收到任意 SDK 消息即重置「连续无消息」idle deadline，避免长任务
        // 在持续产出时被硬性超时误杀。
        resetIdleDeadline();

        // ── 飞行记录：事件统计（含消息类型，便于区分思考静默 vs 真正 hang）──
        const _now = Date.now();
        const _elapsed = _now - sdkRecord.startTime;
        const _gap = _now - _lastEventTime;
        _lastEventTime = _now;
        recordEvent(sdkRecord, _elapsed, _gap, msg.type);

        if (abortController.signal.aborted) {
          break;
        }

        if (msg.type === "stream_event") {
        const ev = (msg as { event?: { type?: string; delta?: { type?: string; text?: string; thinking?: string } } }).event;
        if (ev?.type === "content_block_delta" && ev.delta) {
          if (ev.delta.type === "text_delta" && ev.delta.text) {
            callbacks.onToken(ev.delta.text);
          } else if (ev.delta.type === "thinking_delta" && ev.delta.thinking) {
            // 转发 thinking_delta 作为 SSE 事件，确保 extended thinking 期间客户端 stall timer 被重置
            callbacks.onThinking?.(ev.delta.thinking);
          }
        }
        continue;
      }

      if (msg.type === "assistant") {
        // SDK 把上4xx/5xx SDKAssistantMessage.error 上回传（联合字面量：
        // 'rate_limit' | 'billing_error' | 'overloaded' | ...）。content 通常会附一
        // human-readable 文本，比如本proxy 透传过来
        //   "API Error: Request rejected (429) · You have exceeded the 5-hour usage quota..."
        // 这里在内容写finalText *之前* 先看 error 字段，命quota 类就直接抛出
        // 结构化错误，让上游路由能稳定下发"模型枯竭"提示，而不是吞成空 assistant
        const errorTag = (msg as { error?: string }).error;
        if (errorTag) {
          throwFromAssistantError(errorTag, msg as Record<string, unknown>);
        }

        const content = (msg as { message?: { content?: unknown[] } }).message?.content ?? [];
        const turnTexts: string[] = [];
        for (const block of content as Array<Record<string, unknown>>) {
          if (block.type === "text" && typeof block.text === "string") {
            if (block.text.trim()) turnTexts.push(block.text);
          } else if (block.type === "tool_use") {
            const id = String(block.id);
            const rawName = String(block.name);
            const name = stripPrefix(rawName);
            let input = (block.input as Record<string, unknown>) ?? {};
            if (isAskUserToolName(rawName, name)) {
              input = normalizeAskUserToolInput(input);
            }
            toolUseNames.set(id, name);
            toolUseInputs.set(id, input);
            recordToolUse(sdkRecord, id, name, input);
            callbacks.onToolCall(name, input);
          }
        }
        if (turnTexts.length > 0) {
          assistantTextParts.push(turnTexts.join("\n"));
          finalText = assistantTextParts.join("\n\n");
        }
        continue;
      }

      if (msg.type === "user") {
        const content = (msg as { message?: { content?: unknown } }).message?.content;
        if (Array.isArray(content)) {
          for (const block of content as Array<Record<string, unknown>>) {
            if (block.type === "tool_result") {
              const id = String(block.tool_use_id);
              const name = toolUseNames.get(id) ?? "tool";
              const isError = block.is_error === true;
              const data = extractToolResultData(block.content);
              const result: ToolResult = isError
                ? { success: false, data: null, error: typeof data === "string" ? data : JSON.stringify(data) }
                : { success: true, data };
              recorded.push({
                toolUseId: id,
                name,
                params: toolUseInputs.get(id) ?? {},
                result,
              });
              recordToolResult(sdkRecord, id, isError, result.error);
              callbacks.onToolResult(name, result);
            }
          }
        }
        continue;
      }

      if (msg.type === "result") {
        const r = msg as {
          subtype?: string;
          result?: string;
          errors?: unknown[];
          is_error?: boolean;
          request_id?: string;
          num_turns?: number;
        };

        // shouldQuery:false 的历史预加载会先 ack 一num_turns=0 的空 result
        // 不是本轮最终响应；若在break 会吞掉后续真正的 result / 错误
        if (
          r.subtype === "success" &&
          !r.is_error &&
          (r.num_turns ?? 0) === 0 &&
          !(typeof r.result === "string" && r.result)
        ) {
          continue;
        }

        if (r.is_error || (r.subtype && r.subtype.startsWith("error"))) {
          // SDKResultError：errors[] result 字段里带 human-readable 文本
          const errs = Array.isArray(r.errors) ? r.errors : [];
          const text =
            (typeof r.result === "string" && r.result) ||
            errs.map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join("\n");
          throwFromResultError(r.subtype ?? "error_during_execution", text, r.request_id);
        }

        if (r.subtype === "success" && typeof r.result === "string" && r.result) {
          if (assistantTextParts.length > 1) {
            const lastPart = assistantTextParts[assistantTextParts.length - 1];
            finalText = lastPart === r.result
              ? assistantTextParts.join("\n\n")
              : `${assistantTextParts.slice(0, -1).join("\n\n")}\n\n${r.result}`;
          } else {
            finalText = r.result;
          }
        }

        // 飞行记录：exit 判定 —— "正常完成" vs "模型自主放弃" vs "max_turns 截断"
        const pendingTodosAtExit = opts.getPendingTodos?.() ?? [];
        const pendingCount = pendingTodosAtExit.filter(
          (t) => t.status === "pending" || t.status === "in_progress",
        ).length;
        const completedCount = pendingTodosAtExit.filter((t) => t.status === "completed").length;
        const hadToolCallsThisRun = recorded.length > 0;
        const looksLikeGiveUp =
          pendingCount > 0 && (hadToolCallsThisRun || finalText.length > 0);

        // 防放弃兜底：模型若在仍有 pending todo 时输出文本结束（典型放弃
        // 模式：工具失败几次后输出"我失败了/建议..."），dump 飞行记录后
        // 把未完成清单追加到 finalText，让上层能识别任务未真正完成。
        if (looksLikeGiveUp) {
          const pendingItems = pendingTodosAtExit
            .filter((t) => t.status === "pending" || t.status === "in_progress")
            .map((t) => ({ id: t.id, content: t.content.slice(0, 80), status: t.status }));
          dumpSdkCallRecord(sdkRecord, {
            phase: "give_up",
            numTurns: r.num_turns,
            finalTextLen: finalText.length,
            aborted: abortController.signal.aborted,
            pendingTodos: pendingItems,
            observability: this.observability,
          });

          const pendingList = pendingTodosAtExit
            .filter((t) => t.status === "pending" || t.status === "in_progress")
            .map((t) => `  - [${t.status}] ${t.content}`)
            .join("\n");
          const giveUpNotice =
            `\n\n⚠️ [todo-guard] 任务提前结束但仍有 ${pendingCount} 项未完成（共 ${pendingTodosAtExit.length} 项，已完成 ${completedCount} 项）：\n${pendingList}\n` +
            `如已无法继续，请在回复中明确说明阻塞原因；不要静默放弃。`;
          finalText = finalText + giveUpNotice;
          callbacks.onToken?.(giveUpNotice);
        }
        break;
      }
      }
    } catch (e) {
      // ── 飞行记录：catch 块入口 dump ──
      const pendingTodosAtExit = opts.getPendingTodos?.() ?? [];
      dumpSdkCallRecord(sdkRecord, {
        phase: "catch_error",
        finalTextLen: finalText.length,
        aborted: abortController.signal.aborted,
        pendingTodos: pendingTodosAtExit
          .filter((t) => t.status === "pending" || t.status === "in_progress")
          .map((t) => ({ id: t.id, content: t.content.slice(0, 80), status: t.status })),
        error: e,
        observability: this.observability,
      });

      // sub-agent 写进 fatalSink 的结构化错误（quota / provider）优rethrow
      // 覆盖 abort 引发AbortError。这样顶chat 路由能稳定收typed error
      if (fatalError) throw fatalError;
      // 已经typed error 就透传；否则按文本启发式判 quota
      if (e instanceof LlmQuotaError || e instanceof LlmProviderError) throw e;
      if (abortController.signal.aborted) {
        // 硬性 deadline 超时或外部信号触发 abort：抛出明确的 provider 错误
        if (timedOut) {
          throw new LlmProviderError(
            `模型请求超时（连续 ${OVERALL_TIMEOUT_MS / 60_000} 分钟无输出），已中断调用。`,
            { provider: "anthropic", rawMessage: e instanceof Error ? e.message : String(e) },
          );
        }
        throw new LlmProviderError(
          "模型调用已被中断",
          { provider: "anthropic", rawMessage: e instanceof Error ? e.message : String(e) },
        );
      }
      const message = e instanceof Error ? e.message : String(e);
      const detect = detectQuotaFromText(message);
      if (detect) {
        throw new LlmQuotaError(message, {
          kind: detect.kind,
          provider: "anthropic",
          ...(detect.resetAt ? { resetAt: detect.resetAt } : {}),
          rawMessage: message,
        });
      }
      throw new LlmProviderError(message, { provider: "anthropic", rawMessage: message });
    } finally {
      if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
    }

    // ── 飞行记录：query_no_events - SDK 返回 0 事件 ──
    if (sdkRecord.eventCount === 0) {
      dumpSdkCallRecord(sdkRecord, {
        phase: "no_events",
        finalTextLen: 0,
        aborted: abortController.signal.aborted,
        pendingTodos: [],
        observability: this.observability,
      });

    throw new LlmProviderError(
      "SDK 返回 0 个事件，模型调用无响应。请检查 API 端点是否可达，或切换其他模型。",
      { provider: "anthropic", rawMessage: "zero events from SDK query" }
    );
    }

    // ── 飞行记录：empty_output - 正常退出但无输出 ──
    if (finalText.trim().length === 0 && recorded.length === 0) {
      const pendingTodosAtExit2 = opts.getPendingTodos?.() ?? [];
      dumpSdkCallRecord(sdkRecord, {
        phase: "empty_output",
        finalTextLen: 0,
        aborted: abortController.signal.aborted,
        pendingTodos: pendingTodosAtExit2
          .filter((t) => t.status === "pending" || t.status === "in_progress")
          .map((t) => ({ id: t.id, content: t.content.slice(0, 80), status: t.status })),
        observability: this.observability,
      });
      throw new LlmProviderError(
        "模型返回为空，未产生任何输出。可能是 API 端点异常或模型配置错误。",
        { provider: "anthropic", rawMessage: "empty finalText with no tool calls" }
      );
    }

    // SDK 正常退出（abort 但无异常）也需要检fatalSink
    if (fatalError) {
      const pendingTodosAtExit3 = opts.getPendingTodos?.() ?? [];
      dumpSdkCallRecord(sdkRecord, {
        phase: "fatal_timeout",
        finalTextLen: finalText.length,
        aborted: abortController.signal.aborted,
        pendingTodos: pendingTodosAtExit3
          .filter((t) => t.status === "pending" || t.status === "in_progress")
          .map((t) => ({ id: t.id, content: t.content.slice(0, 80), status: t.status })),
        error: fatalError,
        observability: this.observability,
      });
      throw fatalError;
    }

    // 超时 abort 后循环正常 break 但无 fatalError：仅在超时标志置位时抛超时错误
    if (abortController.signal.aborted && timedOut) {
      const pendingTodosAtExit4 = opts.getPendingTodos?.() ?? [];
      dumpSdkCallRecord(sdkRecord, {
        phase: "fatal_timeout",
        finalTextLen: finalText.length,
        aborted: true,
        pendingTodos: pendingTodosAtExit4
          .filter((t) => t.status === "pending" || t.status === "in_progress")
          .map((t) => ({ id: t.id, content: t.content.slice(0, 80), status: t.status })),
        observability: this.observability,
      });
      throw new LlmProviderError(
        `模型请求超时（连续 ${OVERALL_TIMEOUT_MS / 60_000} 分钟无输出），已中断调用。`,
        { provider: "anthropic", rawMessage: "runner overall idle deadline abort" },
      );
    }

    return { finalText, toolCalls: recorded };
  }
}

/** 消息截断预览（150 字符），供飞行记录器使用 */
function renderMessagePreview(m: RunnerMessage): string {
  if (typeof m.content === "string") return m.content.slice(0, 150);
  return m.content
    .map((b) => {
      switch (b.type) {
        case "text": return b.text;
        case "image": return "[image]";
        case "tool_use": return `[tool:${b.name}]`;
        case "tool_result": return "[tool_result]";
      }
    })
    .filter(Boolean)
    .join(" ")
    .slice(0, 150);
}

/**
 * `SDKAssistantMessage.error`（字面量标签，如 "rate_limit" / "billing_error" * 转成具体Error。命quota LlmQuotaError，其他抛 LlmProviderError *
 * msg.message.content 通常human-readable 文本Request rejected (429) ..."），
 * 一并塞rawMessage 便于排查 */
function throwFromAssistantError(tag: string, msg: Record<string, unknown>): never {
  const message = (msg as { message?: { content?: unknown } }).message;
  const blocks = Array.isArray(message?.content) ? (message?.content as unknown[]) : [];
  const raw = blocks
    .map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text: unknown }).text) : ""))
    .filter(Boolean)
    .join("\n");
  const requestId = (msg as { request_id?: string }).request_id;

  // 提一5h / 7d 窗口 reset 时间（如果原始文本里带了）
  const resetMatch = raw.match(/(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\s*[+\-]\d{2}:?\d{2})?)/);
  const resetAt = resetMatch ? resetMatch[1] : undefined;

  const quotaTags = new Set<string>(["rate_limit", "billing_error", "overloaded"]);
  if (quotaTags.has(tag)) {
    let kind: LlmQuotaKind = "rate_limit";
    if (tag === "billing_error") kind = "billing";
    else if (tag === "overloaded") kind = "overloaded";
    else if (raw.includes("5-hour") || raw.includes("five_hour")) kind = "five_hour";
    else if (raw.includes("7-day") || raw.includes("seven_day")) kind = "seven_day";

    throw new LlmQuotaError(
      raw || `Anthropic provider returned ${tag}`,
      {
        kind,
        provider: "anthropic",
        ...(resetAt ? { resetAt } : {}),
        ...(requestId ? { requestId } : {}),
        rawMessage: raw,
      },
    );
  }

  // quota 类（authentication_failed / invalid_request / server_error / ...）→ provider error
  throw new LlmProviderError(raw || `Anthropic provider returned ${tag}`, {
    provider: "anthropic",
    ...(requestId ? { requestId } : {}),
    rawMessage: raw,
  });
}

/**
 * 处理 SDKResultError —多数情况 errors[] 里也是英文文案，借助 detectQuotaFromText
 * 统一识别 quota / 普通失败。
 */
function throwFromResultError(subtype: string, text: string, requestId?: string): never {
  const detect = detectQuotaFromText(text);
  if (detect) {
    throw new LlmQuotaError(text || `Anthropic ${subtype}`, {
      kind: detect.kind,
      provider: "anthropic",
      ...(detect.resetAt ? { resetAt: detect.resetAt } : {}),
      ...(requestId ? { requestId } : {}),
      rawMessage: text,
    });
  }

  throw new LlmProviderError(text || `Anthropic ${subtype}`, {
    provider: "anthropic",
    ...(requestId ? { requestId } : {}),
    rawMessage: text,
  });
}


function messageHasImage(m: RunnerMessage): boolean {
  return typeof m.content !== "string" && m.content.some((b) => b.type === "image");
}

/** 把单条消息拍平为可读文本，供历史上下文拼接使用（不含二进image 数据）*/
function renderMessageText(m: RunnerMessage): string {
  if (typeof m.content === "string") return m.content;
  return m.content
    .map((b) => {
      switch (b.type) {
        case "text":
          return b.text;
        case "image":
          return "[image]";
        case "tool_use":
          return `[tool:${b.name}]`;
        case "tool_result":
          return "[tool_result]";
      }
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * 把多RunnerMessage 转为 SDK AsyncIterable<SDKUserMessage> *
 * SDK CLI prompt *不能**携带 `message.role === "assistant"`——会直接 exit 1 * 因此 * - 纯文本多轮：拍平为单user 文本（与旧版 string prompt 行为一致） * - 含图片：历史上下文拍平为 `shouldQuery: false` 的前user 消息，最后一user
 *   消息保留 image / text content block */
async function* buildPromptFromMessages(
  messages: RunnerMessage[],
): AsyncIterable<SDKUserMessage> {
  if (messages.length === 0) {
  throw new LlmProviderError(
    "消息列表为空，无法调用模型。请检查会话历史。",
    { provider: "anthropic", rawMessage: "messages array is empty" }
  );
}

  const needsStructuredPrompt = messages.some(messageHasImage);

  if (!needsStructuredPrompt) {
    const parts: string[] = [];
    for (const m of messages) {
      const text = renderMessageText(m);
      if (text) parts.push((m.role === "user" ? "User: " : "Assistant: ") + text);
    }
    yield {
      type: "user" as const,
      message: { role: "user", content: parts.join("\n\n") },
      parent_tool_use_id: null,
    };
    return;
  }

  const last = messages[messages.length - 1]!;
  const history = messages.slice(0, -1);

  if (history.length > 0) {
    const parts: string[] = [];
    for (const m of history) {
      const text = renderMessageText(m);
      if (text) parts.push((m.role === "user" ? "User: " : "Assistant: ") + text);
    }
    if (parts.length > 0) {
      yield {
        type: "user" as const,
        message: { role: "user", content: parts.join("\n\n") },
        parent_tool_use_id: null,
        shouldQuery: false,
      };
    }
  }

  yield {
    type: "user" as const,
    message: { role: "user", content: toMessageContent(last) },
    parent_tool_use_id: null,
  };
}

/** SDK ContentBlockParam —SDKUserMessage 中提取，避免直接依赖 @anthropic-ai/sdk */
type SdkContentBlock = Exclude<SDKUserMessage["message"]["content"], string>[number];

/** RunnerMessage.content 转为 SDK MessageParam.content */
function toMessageContent(
  m: RunnerMessage,
): string | SdkContentBlock[] {
  if (typeof m.content === "string") return m.content;
  const blocks = m.content.map(toContentBlockParam);
  return blocks.length > 0 ? blocks : "";
}

/** RunnerContentBlock 转为 SDK ContentBlockParam，保image / tool_use / tool_result */
function toContentBlockParam(b: RunnerContentBlock): SdkContentBlock {
  switch (b.type) {
    case "text":
      return { type: "text", text: b.text } as SdkContentBlock;
    case "image":
      return {
        type: "image",
        source: {
          type: "base64",
          media_type: b.source.media_type as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
          data: b.source.data,
        },
      } as SdkContentBlock;
    case "tool_use":
      return {
        type: "tool_use",
        id: b.id,
        name: b.name,
        input: b.input,
      } as SdkContentBlock;
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: b.tool_use_id,
        content: b.content,
        ...(b.is_error !== undefined ? { is_error: b.is_error } : {}),
      } as SdkContentBlock;
  }
}

function isAskUserToolName(rawName: string, stripped: string): boolean {
  return (
    rawName === "AskUserQuestion" ||
    stripped === "AskUserQuestion" ||
    rawName === ASK_USER_QUESTION_KIND
  );
}

/** Ark 网关可能tool input 包在 __unparsedToolInput.raw */
function normalizeAskUserToolInput(input: Record<string, unknown>): Record<string, unknown> {
  const unparsed = input.__unparsedToolInput;
  if (!unparsed || typeof unparsed !== "object") return input;
  const raw = (unparsed as { raw?: unknown }).raw;
  if (typeof raw !== "string" || !raw.trim()) return input;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return { ...input, ...parsed };
  } catch {
    return input;
  }
}

function normalizeQuestions(input: unknown): AskQuestionItem[] {
  const raw = Array.isArray(input) ? input : [];
  const items: AskQuestionItem[] = [];
  for (const q of raw as Array<Record<string, unknown>>) {
    if (!q || typeof q !== "object") continue;
    const question = typeof q.question === "string" ? q.question : "";
    if (!question) continue;
    const headerRaw = typeof q.header === "string" ? q.header : "";
    const header = headerRaw.length > 12 ? headerRaw.slice(0, 12) : headerRaw;
    const multiSelect = q.multiSelect === true;

    const optsIn = Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : [];
    const opts: AskQuestionItem["options"] = [];
    for (const o of optsIn) {
      if (!o || typeof o !== "object") continue;
      const label = typeof o.label === "string" ? o.label : "";
      if (!label) continue;
      if (label.trim().toLowerCase() === "other") continue;
      const description = typeof o.description === "string" ? o.description : "";
      const preview = typeof o.preview === "string" ? o.preview : undefined;
      opts.push(preview !== undefined ? { label, description, preview } : { label, description });
    }
    const optsTrimmed = opts.slice(0, 4);
    if (optsTrimmed.length < 2) continue;

    items.push({ question, header, options: optsTrimmed, multiSelect });
  }
  return items.slice(0, 4);
}

function extractToolResultData(content: unknown): unknown {
  if (typeof content === "string") {
    try {
      return JSON.parse(content);
    } catch {
      return content;
    }
  }
  if (Array.isArray(content)) {
    const texts = content
      .map((c) => (c && typeof c === "object" && "text" in c ? (c as { text: unknown }).text : ""))
      .filter(Boolean)
      .join("\n");
    try {
      return JSON.parse(texts);
    } catch {
      return texts;
    }
  }
  return content;
}
