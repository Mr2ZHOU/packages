# @zero/agent-mcp

## 职责

业务无关的 **MCP（Model Context Protocol）适配层**，双向：

- **server 侧**：把通用 `Tool` / `RunnerTool` 适配为 MCP 工具形态，提供工具注册、生命周期与取消语义。从 `agent-runner/zero-mcp.ts` 提取（decouple-agent-core-packages tasks 3.1–3.3），去除 Zero 命名。
- **client 侧**（agent-media-impl）：消费外部 MCP server——`McpStdioClient`（spawn 注入命令 + newline-delimited JSON-RPC：initialize → notifications/initialized → tools/list → tools/call，请求超时可配，进程退出 reject 全部在途请求）+ `externalMcpTool()`（外部工具 → `RunnerTool` 适配，inputSchema 取自 tools/list）。

## 核心接口

### server 侧

| 导出 | 说明 |
|------|------|
| `McpTool` | MCP 工具形态（name / description / inputSchema / execute(input, signal?)） |
| `McpRunnerTool` | RunnerTool 形态的 MCP 工具 |
| `McpServerAdapter` | MCP Server 抽象：listTools / registerTool / close（close 时 abort 全部在途调用） |
| `McpServerOptions` | Server 构造参数（name / version / signal / policy / policyBridge） |
| `toMcpTool(tool, signal?, policy?, policyBridge?)` | Tool → McpTool；execute 带 AbortSignal 竞速取消，异常归一化为 `{ success: false, error }`；注入 policy 时在包装层判定 |
| `toMcpRunnerTool(tool, signal?)` | RunnerTool → McpRunnerTool（同上取消语义） |
| `createMcpServer(options)` | 进程内 MCP Server 工厂（Map 注册表 + AbortController 生命周期） |
| `createMcpToolRegistry(tools, signal?, policy?, policyBridge?)` | 批量适配 |
| `toAllowedToolNames(tools, name?)` | 工具名 → `mcp__<name>__<tool>` 全名列表（allowedTools 白名单用） |
| `toToolAliases(tools, name?)` | 短名 → MCP 全名映射（SDK toolAliases 用，避免模型按短名调用报 "No such tool"） |

### client 侧

| 导出 | 说明 |
|------|------|
| `McpStdioClient` | 外部 MCP server 的 stdio 客户端（start / listTools / callTool / running / close） |
| `McpStdioClientOptions` | command / args / cwd / startupTimeoutMs（缺省 60s）/ requestTimeoutMs（缺省 60s）/ env 注入 |
| `ExternalToolInfo` / `ExternalToolSchema` | tools/list 返回的工具描述（与 RunnerTool.inputSchema 同构） |
| `externalMcpTool(client, info, options?)` | 外部工具 → `RunnerTool`（isError → success:false；structuredContent / text content 解析） |
| `extractToolPayload(result)` | tools/call result 负载提取：structuredContent 优先，其次首个 text content 的 JSON |

## 设计要点

- **取消语义**：所有 execute 接受 AbortSignal；signal 已 abort 立即返回 cancelled，在途调用用 `Promise.race` 抢占。
- **命名工具**：`toAllowedToolNames` / `toToolAliases` 是 SDK 集成的纯函数，默认前缀 `zero`（可覆盖）。
- **policy 三卡点自动覆盖**（agent-security-impl + platform-integration-gaps）：`externalMcpTool` 产物是 `RunnerTool`，经调度层三卡点（anthropic canUseTool / openai dispatch / PolicyEngine）自动门控，零额外门控代码；`toMcpTool` 注入 policy 时在包装层判定——deny 拒绝、prompt 经 policyBridge 征询（无 Bridge fail-closed）、allow 执行。
- **SDK 强耦合部分不在此包**：JSON Schema→zod 转换、FatalErrorSink 冒泡等 Claude SDK 专属逻辑保留在 `agent-runner/zero-mcp.ts`，本包只做通用适配。

## 依赖

- `@zero/agent-types`（Tool / RunnerTool / ToolDefinition / ToolResult）
- `@zero/agent-security`（PolicyEngine / PolicyRequest，可选注入）
