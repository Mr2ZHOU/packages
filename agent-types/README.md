# @zero/agent-types — 共享类型定义

## 职责

被所有其他包依赖的**零依赖核心类型库**。包含 Agent 系统所需的所有基础接口、类型、错误类，不绑定任何 Anthropic / OpenAI 协议。

## 导出类型

### 工具相关（	ool.ts）

| 导出 | 说明 |
|------|------|
| ToolDefinition | 工具定义（name / description / input_schema） |
| Tool | 工具运行时（definition + execute） |
| ToolResult | 工具执行结果（success / data / error） |
| SandboxGate | 命令执行审批契约（check → allow/deny） |
| SandboxCheckOptions | 沙盒检查选项 |
| SandboxCheckResult | 沙盒检查结果 |
| BrowserPermissionGate | 浏览器操作审批契约 |
| BrowserBatchCheckInput | 浏览器批量操作审批输入 |
| BrowserPermissionCheckResult | 浏览器权限检查结果 |
| BrowserActionClass | 浏览器操作类型（navigate / act / eval） |
| BrowserHighlightTarget | 审批时页面高亮目标 |
| FileEditGate | 文件编辑路径审批（workspace / external） |
| FileReadGate | 文件读取路径审批（workspace / external） |
| getSandboxGate(ctx) | 从 ToolFactoryCtx 取沙盒审批器 |
| getBrowserPermissionGate(ctx) | 从 ToolFactoryCtx 取浏览器权限审批器 |

### 聊天消息（chat-message.ts）

| 导出 | 说明 |
|------|------|
| ChatMessage | 聊天消息（role / content / ...） |
| RunnerMessage | Runner 输入消息 |
| RunnerContentBlock | 消息内容块（text / image / tool_use / tool_result） |
| RecordedToolCall | 已记录的工具调用 |

### Runner 抽象（
unner.ts）

| 导出 | 说明 |
|------|------|
| AgentRunner | LLM 内核统一接口（run → RunnerResult） |
| RunOptions | 运行选项（system / messages / tools / callbacks / maxRounds） |
| RunnerResult | 运行结果（finalText / toolCalls） |
| RunnerTool | Runner 看到的工具形态（4 字段：name / description / inputSchema / execute） |
| RunnerCallbacks | 运行时回调（onToken / onToolCall / onToolResult / onThinking / onOrchestrationEvent / onCompact） |

### 编排事件（orchestration-event.ts）

| 导出 | 说明 |
|------|------|
| OrchestrationEvent | 编排事件（delegate / handoff / ask / pipeline / inspect） |

### 错误类（errors.ts）

| 导出 | 说明 |
|------|------|
| LlmQuotaError | LLM 配额耗尽（rate_limit / five_hour / seven_day / billing / overloaded） |
| LlmProviderError | Provider 侧失败（unsupported_media / auth / invalid_request / server / unknown） |
| LlmQuotaKind | 配额类型联合 |
| LlmQuotaErrorInit | 配额错误初始化参数 |
| LlmProviderErrorInit | Provider 错误初始化参数 |
| LlmProviderErrorKind | Provider 错误类型联合 |
| detectQuotaFromText(text) | 从文本启发式识别 quota 错误 |
| detectProviderErrorKind(message) | 检测 Provider 错误类型 |
| providerErrorUserMessage(kind, fallback) | 面向用户的错误提示 |
| extractRequestId(text) | 从错误文案提取 request id |

### 其他类型模块

| 模块 | 导出 |
|------|------|
| visual-context.ts | 视觉上下文类型（ImageUnderstanding）——**保留激活**（agent-media-impl 裁决）：不迁移 agent-media（依赖方向：media → types 既有方向，runner/compact 消费本类型）；产出方 = agent-media image-understand 任务或宿主组合管线（OcrResult.textLines → structured.ocrSegments + OCR 文本 → 文本 LLM，meta.model="composed"） |
| compact.ts | CompactStrategy / CompactEvent / CompactPayload |
| plugin.ts | 插件相关类型 |
| memory.ts | （已收敛）仅剩说明锚点——记忆能力由 @zero/agent-memory MemoryEngine 承载 |
| guardrail.ts | 护栏/安全类型（不导出，已由 agent-security 收敛） |
| hitl.ts | 人工介入类型（不导出，待 2.5 后另行立项） |

> 已删除（agent-memory-impl 变更）：session.ts（跨会话交接类型）、planning.ts、reflection.ts。
> 跨会话交接语义由 @zero/agent-memory 写入/检索模式 + agent-runtime TaskCheckpoint 承载；
> hitl 立项时基于新 MemoryEngine 重写 ConfidenceEvaluator。

## 设计原则

- **零依赖**：package.json 无任何 runtime dependencies
- **Provider-Agnostic**：不绑定 Anthropic / OpenAI 任何协议
- **单一真相源**：所有类型以本包为准，各包通过 @zero/agent-types 引用
- **结构化错误**：LlmQuotaError / LlmProviderError 提供可序列化的 	oJSON() 方法