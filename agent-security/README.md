# @zero/agent-security

## 职责

统一权限与安全执行：**PolicyEngine 是唯一安全判定入口**。原则：**交互审批可以关闭，硬性安全策略不能关闭（hardGate）**。

架构（agent-security-impl）：门控卡点从工具内部**上移到调度层**——anthropic 轨 canUseTool / openai 轨 dispatch / MCP toMcpTool 三卡点统一注入，工具不再自持门控（旧 SandboxGate 系列已 deprecated）。

## 核心接口

| 导出 | 说明 |
|------|------|
| `PolicyDomain` | 策略域：command / file / browser / network / remote / approval |
| `PolicyRequest` | 判定请求（domain / action / target / **risk 仅 hint** / role / context） |
| `PolicyResult` | 判定结果（decision / reason / **hardGate** / **assessedRisk** / policyVersion） |
| `WorkspaceScope` | 授权工作区根、明确拒绝路径（hardGate）、允许网络域名（deny-by-default） |
| `PolicyEngine` | 统一判定入口：evaluate / register / **recordResolution** / audit（决策链回放） |
| `PolicyAuditRecord` | 审计记录：request + result + resolution? + at（完整决策链） |
| `NetworkPolicyRule` | network 域规则接口（mode: agent-fetch / user-navigate） |
| `BrowserPolicyContext` | browser 域 context schema v1（origin / actionClass / stepsPreview / highlightTargets / tabId） |
| `ApprovalMemory` / `InMemoryApprovalMemory` | approval 域会话级放行记忆（可选注入） |
| `DefaultPolicyEngine` | 参考实现（engine.ts）：六域规则 + 环形审计流 + fail-closed |

## 设计要点

- **风险由引擎计算**：调用方自报 `risk` 仅为 hint，hardGate 判定只认引擎计算的 `assessedRisk`——自报输入可被污染，不作为 deny 依据。
- **hardGate 语义**：`hardGate=true` 的 deny 不受任何交互模式影响——关闭 UI 审批不能绕过危险命令、deniedPaths、云 metadata 拦截。
- **fail-closed**：evaluate() 异常 → hardGate deny；审计写入失败 → 降级日志不杀任务。
- **审计决策链**：每次 evaluate 产生记录；prompt 决策经 ApprovalBridge 落地后 `recordResolution(requestId, outcome)` 回填；`redact` 注入点在入审计前脱敏（宿主构造时注入 `createRedactor(store)`：`new DefaultPolicyEngine({ redact: createRedactor(secretStore).redact })`，见 agent-secrets-impl；未注入时为恒等函数）。
- **六域规则来源**：command 危险模式表（吸收 orchestrator RiskClassifier + 补齐 PowerShell 系）+ 只读前缀表（吸收 shell-routing READ_PREFIX）；file 按 WorkspaceScope 三态；browser 走 context schema v1；network deny-by-default + 全局硬黑名单（云 metadata 永久拦截，白名单不可放行）；remote 从严系数；approval 吸收 DefaultApprovalPolicy 决策表（critical 恒 deny）。

## 与 ApprovalBridge 的分工（agent-ask-user）

- **PolicyEngine 是判定者**：纸面上的「需要问人」（decision=prompt）。
- **ApprovalBridge 是执行通道**：prompt 决策经 Bridge 真正去问用户（依赖 UI 传输：SSE/IPC），结果回填 `recordResolution`。
- Bridge 留在 agent-ask-user 不迁移——塞进 security 会把纯策略包污染成传输包。runtime 的 `waiting-approval` 状态已按此分工实现。
- zero WorkflowEngine 的业务审批步骤**不进** PolicyEngine（业务流程审批 ≠ agent 操作审批），仅可共用 Bridge 通道。

## 迁移指南：宿主从 ctx.sandbox 切换到 RunOptions.policy

1. **旧方式（deprecated）**：宿主往 `ToolFactoryCtx` 塞 `ctx.sandbox` / `ctx.browserPermission`，工具内部取门自检。
2. **新方式**：宿主构造 `DefaultPolicyEngine`（配置 WorkspaceScope / redact / approvalMemory / networkRule），经 `RunOptions.policy` 注入；调度层三卡点自动生效。
3. **互斥语义**：`policy` 注入时工具内门控参数被忽略——两套同时注入会双重门控。
4. **过渡期**：旧 gate 类型已标记 @deprecated 但仍可用（仓库外宿主兼容）；宿主全部切换后在下个清理窗口删除。

## 状态

[defined] [implemented]（DefaultPolicyEngine + 六域规则 + 审计流）—— 变更：agent-security-impl。

## 依赖

- 无 runtime 依赖（纯契约 + 参考实现；network 域规则实现可引用 agent-tools url-guard，方向：实现 → agent-tools）
