# @zero/agent-runner — LLM 内核实现

## 职责

LLM 内核（AgentRunner 接口）的具体实现。当前启用 OpenAI 协议轨；Anthropic SDK 执行轨暂时关闭，相关实现和配置保留，直接调用会返回停用错误。包内还提供上下文压缩（Context Compactor）和 AskUser 交互管理能力。

接口（AgentRunner / RunOptions / RunnerResult）定义在 @zero/agent-types，本包只做实现。

## 工厂函数

### createRunner({ selection, credentials }) — 按选型结果构造 runner（agent-models-impl）

选型与构造分离：选型由 `@zero/agent-models` 的 `ModelRegistry.select()` 负责（返回 `{ active, candidates }` 配对），本工厂按 `selection.provider.kind` 构造：

| kind | 实现类 | 说明 |
|------|--------|------|
| "anthropic" | SdkRunner | env 经 buildSdkEnv 组装（baseUrl/authToken/modelAliases → ANTHROPIC_DEFAULT_*_MODEL） |
| "openai" | OpenAiRunner | 直连 OpenAI Chat Completions 兼容端点（含 ollama 等本地服务） |

宿主接线示例（凭据经 agent-secrets 解析）：

```ts
const { active } = await registry.select({ protocol: role.provider, required: ["tool-calling"] });
if (!active) throw new Error("no eligible model");
const keyRef = active.model.keyRef ?? active.provider.keyRef;
const record = keyRef ? await store.get({ key: keyRef, scope: "global" }) : null;
const runner = createRunner({ selection: active, credentials: { authToken: record?.value ?? "" } });
```

**收敛说明**：旧 `getRunner` / `RunnerProvider` / `GetRunnerOptions` 已删除（本仓库零消费者，无兼容期）。legacy apps/server 迁移：原 `getRunner(provider, opts)` 调用改为 `registry.select(...)` + `createRunner({ selection, credentials })`。

## 实现类

### SdkRunner（sdk-runner.ts）

Anthropic 协议轨（默认）。通过 @anthropic-ai/claude-agent-sdk 的 query() 与模型交互。

**构造参数（SdkRunnerOptions）：**
- model — Anthropic 模型名
- env — SDK 环境变量（baseUrl / authToken / 模型别名映射）

**核心能力：**
- 工具执行通过 MCP 适配层（zero-mcp.ts）注册为 mcp__zero__* 工具
- AskUserQuestion 通过 SDK 内置工具 + canUseTool 回调实现
- 配额耗尽（LlmQuotaError）从任意深度 sub-agent 冒泡到顶层 chat 路由
- 流式 token / tool_call / tool_result 回调

### OpenAiRunner（openai-runner.ts）

OpenAI 协议轨。直连任意 OpenAI Chat Completions 兼容 /v1 端点。

**核心能力：**
- Function calling 循环驱动工具
- 流式输出（含 reasoning_content 节流：每 N 字符或 T 毫秒 flush 一次）
- 推理过长被 inish_reason=length 截断时的修复提示
- 配额识别（429 / quota 关键字 → LlmQuotaError）

## 辅助模块

### MCP 适配层（zero-mcp.ts）

将 RunnerTool 转换为 Claude Agent SDK 的 MCP Server：

- createZeroMcpServerFromRunnerTools(tools, fatalSink) — 创建 MCP Server
- 	oAllowedToolNamesFromRunnerTools(tools) — 工具 MCP 全名列表
- 	oToolAliasesFromRunnerTools(tools) — 短名 → MCP 全名映射
- FatalErrorSink — 致命错误（LlmQuotaError）冒泡机制

### SDK 环境（env.ts）

- uildSdkEnv(opts) — 组装 SDK 环境变量（ANTHROPIC_BASE_URL / AUTH_TOKEN / 模型别名）

### 上下文压缩（compact/）

多策略上下文压缩，避免 token 超限：

| 策略 | 文件 | 说明 |
|------|------|------|
| DefaultCompactStrategy | default-strategy.ts | 默认压缩策略 |
| HybridStrategy | hybrid-strategy.ts | 混合策略 |
| RoleAwareStrategy | 
ole-aware-strategy.ts | 按角色感知压缩 |
| TaskAwareStrategy | 	ask-aware-strategy.ts | 按任务感知压缩 |
| SegmentCompactor | segment-compactor.ts | 分段压缩器 |
| SegmentPlanner | segment-planner.ts | 分段规划器 |
| Summarizer | summarizer.ts | 摘要生成器 |
| SummaryQualityChecker | summary-quality-checker.ts | 摘要质量检查 |

### AskUser 管理（sk-user/manager.ts）

skUserQuestionManager — 管理 AskUserQuestion 交互的生命周期（问题推送 → 用户回答 → 超时取消）。

## 导出

| 导出项 | 来源 |
|--------|------|
| createRunner, CreateRunnerOptions, RunnerCredentials | 选型→构造工厂（model-factory.ts） |
| SdkRunner, OpenAiRunner | 实现类 |
| SdkRunnerOptions | SDK Runner 配置 |
| buildSdkEnv, SdkEnvOptions | 环境变量组装 |
| ZERO_MCP_NAME, createZeroMcpServerFromRunnerTools, toAllowedToolNamesFromRunnerTools | MCP 适配 |
| skUserQuestionManager, ASK_USER_QUESTION_KIND 等 | AskUser 交互管理 |
| SegmentCompactor, ContextCompactor, createSegmentCompactor 等 | 上下文压缩 |
| DefaultCompactStrategy, estimateTokens, countMessageTokens 等 | 压缩策略与工具 |

## 依赖

- @anthropic-ai/claude-agent-sdk — Claude Agent SDK
- @zero/agent-types — 共享类型
- openai — OpenAI SDK
- zod — MCP 工具参数校验
