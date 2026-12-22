# @zero/agent-orchestrator — Multi-Agent Orchestration Kernel

## Responsibility

Provider-agnostic **multi-agent orchestration core** — synchronous delegation (delegate), session handoff (handoff), lightweight consultation (ask_agent), pipeline execution (pipeline), **concurrent multi-role dispatch (parallel)**, team log, system prompt injection, depth/cycle detection, progressive autonomy.

## Core Interfaces & Classes

### Orchestrator (orchestrator.ts)

Multi-agent scheduling kernel; unaware of SdkRunner / OpenAiRunner.

| Method | Description |
|--------|-------------|
| getRole(name) | Look up a registered role |
| runRole(params) | Execute a role — build runtime, inject orchestration tools, run runner |

**Construction Options (OrchestratorOpts)**

| Option | Description |
|--------|-------------|
| registry | AgentRegistry — role/skill/rule/command registration |
| teamLog | TeamLog — team operation log |
| maxDepth | Max scheduling depth (default 3) |
| defaultMaxRounds | Global fallback maxRounds |
| runnerFactory | Create runner instance based on role.provider |
| buildToolMap | Build business tool Map per role |
| onOrchestrationEvent | Orchestration event subscription |

### AgentRegistry (agent-registry.ts)

Read-only interface for role/skill/rule/command registration.

- getAgent(name) => AgentRole | undefined
- getAllAgents() => AgentRole[]
- getRule(name) => Rule | undefined
- getSkill(name) => Skill | undefined
- getCommand(name) => Command | undefined

### AgentRuntime (runtime.ts)

A role's runtime for a single request: tool instances + tool metadata.

- assembleRuntime(role, toolMap) — assemble runtime
- ORCHESTRATION_TOOL_NAMES — reserved orchestration tool names (delegate / handoff / ask_agent / inspect_agents / pipeline / parallel)

### Scheduling Guard (call-chain.ts)

- checkChain(chain, toRole, maxDepth) — cycle + depth check
- checkDelegate() / checkHandoff() — semantic wrappers

### Progressive Autonomy (progressive-autonomy.ts)

Dynamically adjust role autonomy based on historical success rate.

### Risk / Confidence / HITL (risk-classifier.ts / confidence-evaluator.ts / hitl-gate.ts) — **@deprecated**

- RiskClassifier — risk classification → **已收敛至 @zero/agent-security PolicyEngine（agent-security-impl）**
- ConfidenceEvaluator — confidence evaluation → **待 agent-memory（2.5）后另行立项**
- HitlGate — human-in-the-loop gate → **已收敛至 @zero/agent-security PolicyEngine**

以上四个文件（含 progressive-autonomy.ts）零消费者，下个清理窗口删除。

### Session Handoff — **已删除（agent-memory-impl）**

- SessionHandoffManager 已删除：跨会话交接语义由 @zero/agent-memory 写入/检索模式
  （scopeKey=project:*，tags 含 handoff）+ agent-runtime TaskCheckpoint 恢复机制承载。

### System Prompt (system-prompt.ts)

- buildSystemPrompt(role, toolDescriptions, registry, options) — role-specific system prompt

### Team Log (team-log.ts)

- TeamLog / TeamLogEntry / NoopTeamLog — team operation log

### Orchestration Tools (orchestration-tools.ts)

- buildOrchestrationTools(ctx, role, registry) — build orchestration tools: delegate / handoff / ask_agent / inspect_agents / pipeline / parallel

### Parallel (tools/parallel.ts)

- makeParallelTool(ctx, registry) — **concurrent multi-role dispatch tool**

  **How it works:**
  - Accepts a `tasks` array (each with `role`, `task`, optional `context`)
  - Front-loaded validation (all roles exist, canBeDelegated, no cycles) — fail-fast
  - All sub-agents launched concurrently via `Promise.all`
  - Partial failure model: one task failing does not affect others
  - LlmQuotaError is re-thrown after all tasks complete
  - Event hooks: `__parallelStart` → (per-task delegate_start/end) → `__parallelEnd`

  **Usage example (from LLM prompt):**
  ```
  Invoke parallel with:
  tasks:
    - role: market-researcher
      task: "Research AI trends in 2026"
    - role: gossip-writer
      task: "Write a draft based on these findings"
      context: "Company X just launched Y"
  ```

### Platform Tool Routing (platform-tool-routing.ts)

- platformToolRoutingHint() — platform tool routing hint

### Types (types.ts)

| Type | Description |
|------|-------------|
| OrchestrationCtx | Orchestration tool construction context |
| OrchestratorLike | Minimal Orchestrator interface for tool closure callbacks |
| RunRoleParams | runRole parameters |
| RunRoleResult | runRole result |
| OrchestrationEventNoDepth | Orchestration event without depth field |

## Dependencies

- @zero/agent-types — core types (RunnerCallbacks / OrchestrationEvent etc.)
- @zero/agent-config — AgentRole / Rule / Skill / Command definitions