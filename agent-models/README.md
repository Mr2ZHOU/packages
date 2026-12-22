# @zero/agent-models

## 职责

模型/Provider 注册、能力选型、健康与配额冷却、降级候选排序。Runner（`agent-runner`）负责协议执行；本包回答「用哪个模型」。

## 状态

[implemented] —— DefaultModelRegistry（JSON 状态文件持久化 + 原子写），见 agent-models-impl 变更。

## 核心接口

| 导出 | 说明 |
|------|------|
| `ModelCapability` | 能力联合：text / vision / audio-input / audio-output / image-generation / video-generation / tool-calling / streaming / reasoning / embedding |
| `ModelDescriptor` | 模型描述（能力 / 上下文窗口 / 成本 / keyRef）。`costPerMillion` 缺省按 0 计（订阅语义）——按量 provider 必须标注 |
| `ProviderDescriptor` | Provider 描述。`kind` 为**协议轨**（anthropic \| openai；ollama 用 openai，双协议网关注册两个 provider）；`keyRef` 引用 agent-secrets；`modelAliases` 承接 SDK 别名映射 |
| `ModelSelectionRequest` | 选型请求：required / prefer / maxCostPerMillion / minContextTokens / protocol（协议钉）/ providerId / modelId（钉选） |
| `ModelSelectionResult` | `{ active, candidates }`：active 恒 === candidates[0] ?? null；candidates 为有序降级候选（可跨 provider） |
| `ModelRegistry` | 注册/CRUD/active/select/recordOutcome/health/probe |
| `DefaultModelRegistry` | 参考实现（`statePath` 可覆盖；不传路径则纯内存） |

## 排序规则（确定且可复现）

1. **过滤**：required 能力全满足 → minContextTokens → modelId/providerId/protocol 钉选 → maxCostPerMillion
2. **排序**（升序数组，越小越优）：用户默认 → 配额冷却沉底（**不剔除**）→ prefer 命中数降序 → 连续失败数 → 成本升序（缺省 0）
3. **稳定**：同分保持注册顺序

全冷却时仍返回候选（调用方决定硬失败或继续使用）。

## 健康与配额冷却（被动记录）

宿主从 runner 错误接线（零主动探测成本）：

```ts
try {
  await runner.run(opts);
  await registry.recordOutcome(providerId, { ok: true });
} catch (err) {
  if (err instanceof LlmQuotaError) {
    // resetAt 精确冷却（5h/7d 订阅窗口语义）
    await registry.recordOutcome(providerId, { ok: false, errorKind: "quota", resetAt: err.resetAt });
  } else if (err instanceof LlmProviderError && err.toJSON().kind === "auth") {
    await registry.recordOutcome(providerId, { ok: false, errorKind: "auth" }); // 无限期，ok 复位
  } else {
    await registry.recordOutcome(providerId, { ok: false, errorKind: "server" }); // 连续失败退避
  }
}
```

健康记录持久化（跨重启保留冷却状态）。`probe` 缺省 no-op。

## 降级不对称性（设计约束）

- **选型时降级**（两轨都行）：candidates 有序即降级序，下次启动自动选健康的
- **运行中故障切换**：仅 OpenAI 轨物理可行（working 数组与模型无关）；Anthropic 轨会话不可跨模型（transcript 绑定网关+模型）。运行中 failover 是 runtime 后续提案的 non-goal

## keyRef 引用（agent-secrets 三族规范）

- provider 级：`model.<provider>.key`（如 `model.glm-plan.key`）
- 模型级覆盖：`ModelDescriptor.keyRef`
- 明文解析是宿主的事：`store.get({ key: keyRef, scope: "global" })`；registry/状态文件不含明文凭据

## 宿主接线全链路示例（coding plan 双 provider）

```ts
import { DefaultModelRegistry } from "@zero/agent-models";
import { parseModelsConfig } from "@zero/agent-config";
import { createRunner } from "@zero/agent-runner";
import { readFile } from "node:fs/promises";

// 1. 加载配置并注册（models.yaml：glm-plan 订阅 + glm-payg 按量，同网关两 provider）
const yaml = await readFile("models.yaml", "utf8");
const parsed = parseModelsConfig(yaml);
const registry = new DefaultModelRegistry({ statePath: "~/.zero/models-registry.json" });
for (const p of parsed.providers) await registry.registerProvider(p);
for (const m of parsed.models) await registry.registerModel(m);
if (parsed.active) await registry.setActive(parsed.active);

// 2. 选型（角色协议钉 + 能力要求）
const { active } = await registry.select({ protocol: role.provider, required: ["tool-calling"] });
if (!active) throw new Error("no eligible model");

// 3. 凭据解析（agent-secrets）
const keyRef = active.model.keyRef ?? active.provider.keyRef;
const record = keyRef ? await store.get({ key: keyRef, scope: "global" }) : null;

// 4. 构造 runner（kind → SdkRunner/OpenAiRunner，modelAliases 自动进 SDK env）
const runner = createRunner({ selection: active, credentials: { authToken: record?.value ?? "" } });

// 5. orchestrator 工厂（支持异步）
const orchestrator = new Orchestrator({
  runnerFactory: async (role) => {
    const { active } = await registry.select({ protocol: role.provider, required: ["tool-calling"] });
    if (!active) throw new Error(`no eligible model for ${role.name}`);
    const keyRef = active.model.keyRef ?? active.provider.keyRef;
    const rec = keyRef ? await store.get({ key: keyRef, scope: "global" }) : null;
    return createRunner({ selection: active, credentials: { authToken: rec?.value ?? "" } });
  },
  // ...
});
```

## models.yaml 示例

```yaml
defaultModel: glm-plan/zhipu/glm-5.3

providers:
  - providerId: glm-plan          # 订阅计划（缺省成本 0，排序优先）
    kind: anthropic
    displayName: GLM Coding Plan
    baseUrl: https://ai-kas.example/codeplan/anthropic
    keyRef: model.glm-plan.key
    authKind: api-key
    modelAliases: { sonnet: zhipu/glm-5.3, haiku: zhipu/glm-4.7 }
    models:
      - modelId: zhipu/glm-5.3
        displayName: GLM-5.3
        capabilities: [text, tool-calling, streaming, reasoning]
        contextWindowTokens: 200000

  - providerId: glm-payg          # 同网关按量凭据（必须标注成本）
    kind: anthropic
    baseUrl: https://ai-kas.example/codeplan/anthropic
    keyRef: model.glm-payg.key
    models:
      - modelId: zhipu/glm-5.3
        capabilities: [text, tool-calling, streaming]
        contextWindowTokens: 200000
        costPerMillion: { input: 1, output: 2 }

  - providerId: local-ollama      # ollama 说 OpenAI 协议
    kind: openai
    baseUrl: http://127.0.0.1:11434/v1
    models:
      - modelId: qwen3:32b
        capabilities: [text, tool-calling]
        contextWindowTokens: 131072
```

## 依赖

- 零 runtime 依赖（Node 内置 fs 即可）；消费方依赖本包，反向不成立
- `agent-config`（models.yaml schema）→ 本包（类型）
- `agent-runner`（createRunner）→ 本包（类型）
- 宿主 → 本包 + agent-secrets + agent-runner
