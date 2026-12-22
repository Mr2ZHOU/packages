/**
 * DefaultModelRegistry — ModelRegistry 参考实现（agent-models-impl）。
 *
 * - 内存 + 单 JSON 状态文件（tmp+rename 原子写，对齐 FileTaskStore/FileSecretStore 先例）
 * - 全状态持久化：providers / models / active / 健康记录（跨重启保留配额冷却）
 * - 状态文件不含明文凭据（密钥只以 keyRef 引用存在）
 * - select 排序：过滤 → 用户默认 → 冷却降权（沉底不剔除）→ prefer 命中 → 健康 → 成本升序（缺省按 0 计）
 * - recordOutcome：quota 按 resetAt 精确冷却 / auth 无限期 / server+network 连续失败退避 / ok 清零复位
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  ActiveModelRef,
  ModelCapability,
  ModelDescriptor,
  ModelOutcome,
  ModelRegistry,
  ModelSelection,
  ModelSelectionRequest,
  ModelSelectionResult,
  ProviderDescriptor,
  ProviderHealth,
} from "./index.js";

// ─────────────────────────────────────────────────────────────
// 持久化状态形状
// ─────────────────────────────────────────────────────────────

interface PersistedHealth {
  unhealthyUntil?: string;
  lastError?: { kind: string; at: string };
  consecutiveFailures: number;
}

interface PersistedState {
  version: 1;
  providers: ProviderDescriptor[];
  models: ModelDescriptor[];
  active: ActiveModelRef | null;
  health: Record<string, PersistedHealth>;
}

const EMPTY_STATE: PersistedState = { version: 1, providers: [], models: [], active: null, health: {} };

// ─────────────────────────────────────────────────────────────
// server/network 连续失败退避曲线（design Open Question：实现时定，可复位）
// ─────────────────────────────────────────────────────────────

const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 600_000]; // 30s → 10min 封顶

export interface DefaultModelRegistryOptions {
  /** 状态文件路径；缺省 ~/.zero/models-registry.json */
  statePath?: string;
}

export class DefaultModelRegistry implements ModelRegistry {
  private state: PersistedState = structuredClone(EMPTY_STATE);
  private readonly statePath: string | null;
  private loaded = false;

  constructor(options: DefaultModelRegistryOptions = {}) {
    this.statePath = options.statePath ?? null;
  }

  // ── 持久化 ──

  private async ensureLoaded(): Promise<void> {
    if (this.loaded || !this.statePath) return;
    try {
      const raw = await readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedState;
      if (parsed && parsed.version === 1) this.state = parsed;
    } catch {
      // 文件不存在/损坏：从空状态开始（损坏不抛——registry 可用性优先，下次写回覆盖）
    }
    this.loaded = true;
  }

  private async persist(): Promise<void> {
    if (!this.statePath) return;
    await this.ensureLoaded();
    await mkdir(dirname(this.statePath), { recursive: true });
    const tmp = `${this.statePath}.tmp`;
    await writeFile(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    await rename(tmp, this.statePath); // 同目录原子替换
  }

  // ── 注册与 CRUD ──

  async registerProvider(provider: ProviderDescriptor): Promise<void> {
    await this.ensureLoaded();
    const idx = this.state.providers.findIndex((p) => p.providerId === provider.providerId);
    if (idx >= 0) this.state.providers[idx] = provider; // 幂等覆盖
    else this.state.providers.push(provider);
    await this.persist();
  }

  async registerModel(model: ModelDescriptor): Promise<void> {
    await this.ensureLoaded();
    const idx = this.state.models.findIndex(
      (m) => m.providerId === model.providerId && m.modelId === model.modelId,
    );
    if (idx >= 0) this.state.models[idx] = model; // 幂等覆盖
    else this.state.models.push(model);
    await this.persist();
  }

  async listModels(filter?: { providerId?: string; capability?: ModelCapability }): Promise<ModelDescriptor[]> {
    await this.ensureLoaded();
    return this.state.models.filter(
      (m) =>
        (!filter?.providerId || m.providerId === filter.providerId) &&
        (!filter?.capability || m.capabilities.includes(filter.capability)),
    );
  }

  async listProviders(): Promise<ProviderDescriptor[]> {
    await this.ensureLoaded();
    return [...this.state.providers];
  }

  async removeProvider(providerId: string): Promise<boolean> {
    await this.ensureLoaded();
    const before = this.state.providers.length;
    this.state.providers = this.state.providers.filter((p) => p.providerId !== providerId);
    const removed = this.state.providers.length < before;
    if (removed) {
      // 级联删模型
      this.state.models = this.state.models.filter((m) => m.providerId !== providerId);
      // active 指向被删 provider 时清空
      if (this.state.active?.providerId === providerId) this.state.active = null;
      delete this.state.health[providerId];
      await this.persist();
    }
    return removed;
  }

  async removeModel(providerId: string, modelId: string): Promise<boolean> {
    await this.ensureLoaded();
    const before = this.state.models.length;
    this.state.models = this.state.models.filter(
      (m) => !(m.providerId === providerId && m.modelId === modelId),
    );
    const removed = this.state.models.length < before;
    if (removed) {
      if (this.state.active?.providerId === providerId && this.state.active?.modelId === modelId) {
        this.state.active = null;
      }
      await this.persist();
    }
    return removed;
  }

  // ── active 管理 ──

  async getActive(): Promise<ActiveModelRef | null> {
    await this.ensureLoaded();
    return this.state.active;
  }

  async setActive(active: ActiveModelRef): Promise<void> {
    await this.ensureLoaded();
    const provider = this.state.providers.find((p) => p.providerId === active.providerId);
    if (!provider) throw new Error(`setActive: provider '${active.providerId}' not registered`);
    const model = this.state.models.find(
      (m) => m.providerId === active.providerId && m.modelId === active.modelId,
    );
    if (!model) throw new Error(`setActive: model '${active.modelId}' not registered under '${active.providerId}'`);
    this.state.active = { providerId: active.providerId, modelId: active.modelId };
    await this.persist();
  }

  // ── 健康与冷却 ──

  private healthOf(providerId: string): PersistedHealth {
    return this.state.health[providerId] ?? { consecutiveFailures: 0 };
  }

  async recordOutcome(providerId: string, outcome: ModelOutcome, _modelId?: string): Promise<void> {
    await this.ensureLoaded();
    const h = this.healthOf(providerId);
    if (outcome.ok) {
      // ok 清零复位（含 auth 无限期不健康的恢复）
      this.state.health[providerId] = { consecutiveFailures: 0 };
    } else if (outcome.errorKind === "quota") {
      // 配额冷却：resetAt 精确恢复（5h/7d 窗口语义）
      this.state.health[providerId] = {
        consecutiveFailures: h.consecutiveFailures + 1,
        ...(outcome.resetAt ? { unhealthyUntil: outcome.resetAt } : {}),
        lastError: { kind: "quota", at: new Date().toISOString() },
      };
    } else if (outcome.errorKind === "auth") {
      // 无限期不健康（重试不自愈；一次 ok 复位）
      this.state.health[providerId] = {
        consecutiveFailures: h.consecutiveFailures + 1,
        unhealthyUntil: "9999-12-31T23:59:59.999Z",
        lastError: { kind: "auth", at: new Date().toISOString() },
      };
    } else {
      // server/network/unknown：连续失败退避冷却
      const failures = h.consecutiveFailures + 1;
      const backoff = BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)];
      this.state.health[providerId] = {
        consecutiveFailures: failures,
        unhealthyUntil: new Date(Date.now() + backoff).toISOString(),
        lastError: { kind: outcome.errorKind, at: new Date().toISOString() },
      };
    }
    await this.persist();
  }

  async health(providerId: string): Promise<ProviderHealth> {
    await this.ensureLoaded();
    const h = this.healthOf(providerId);
    const cooling = h.unhealthyUntil !== undefined && h.unhealthyUntil > new Date().toISOString();
    return {
      healthy: !cooling,
      ...(cooling && h.unhealthyUntil !== "9999-12-31T23:59:59.999Z" ? { unhealthyUntil: h.unhealthyUntil } : {}),
      ...(h.lastError ? { lastError: h.lastError } : {}),
      consecutiveFailures: h.consecutiveFailures,
    };
  }

  /** 主动探测（可选能力）：缺省 no-op——被动记录零成本且准确 */
  async probe(_providerId: string): Promise<boolean> {
    await this.ensureLoaded();
    return this.healthOf(_providerId).unhealthyUntil === undefined;
  }

  // ── select ──

  async select(request: ModelSelectionRequest = {}): Promise<ModelSelectionResult> {
    await this.ensureLoaded();
    const now = new Date().toISOString();

    // 1. 过滤：能力 / 协议 / provider / model / 上下文窗口 / 成本上限
    const eligible: Array<{ model: ModelDescriptor; provider: ProviderDescriptor }> = [];
    for (const model of this.state.models) {
      if (request.required?.some((c) => !model.capabilities.includes(c))) continue;
      if (request.minContextTokens !== undefined && model.contextWindowTokens < request.minContextTokens) continue;
      if (request.modelId !== undefined && model.modelId !== request.modelId) continue;
      if (request.providerId !== undefined && model.providerId !== request.providerId) continue;
      const provider = this.state.providers.find((p) => p.providerId === model.providerId);
      if (!provider) continue;
      if (request.protocol !== undefined && provider.kind !== request.protocol) continue;
      if (request.maxCostPerMillion !== undefined) {
        const cost = model.costPerMillion?.input ?? 0; // 缺省按 0 计（订阅语义）
        if (cost > request.maxCostPerMillion) continue;
      }
      eligible.push({ model, provider });
    }
    if (eligible.length === 0) return { active: null, candidates: [] };

    // 2. 排序：用户默认 → 冷却降权（沉底不剔除）→ prefer 命中数 → 健康 → 成本升序
    const active = this.state.active;
    const preferSet = new Set(request.prefer ?? []);
    const score = (e: { model: ModelDescriptor; provider: ProviderDescriptor }): number[] => {
      const h = this.healthOf(e.provider.providerId);
      const cooling = h.unhealthyUntil !== undefined && h.unhealthyUntil > now;
      const isDefault = active !== null && active.providerId === e.model.providerId && active.modelId === e.model.modelId;
      const preferHits = (request.prefer ?? []).filter((c) => e.model.capabilities.includes(c)).length;
      const cost = e.model.costPerMillion?.input ?? 0; // 缺省按 0 计
      // 升序数组：越小越优
      return [
        isDefault ? 0 : 1,          // 用户默认优先
        cooling ? 1 : 0,            // 冷却沉底（不剔除）
        -preferHits,                // prefer 命中数降序
        h.consecutiveFailures,      // 健康降序（失败少优先）
        cost,                       // 成本升序（缺省 0）
      ];
    };

    const sorted = [...eligible].sort((a, b) => {
      const sa = score(a);
      const sb = score(b);
      for (let i = 0; i < sa.length; i++) {
        if (sa[i] !== sb[i]) return sa[i] - sb[i];
      }
      return 0; // 稳定排序：同分保持注册顺序（Array.prototype.sort 稳定）
    });

    const candidates: ModelSelection[] = sorted.map(({ model, provider }) => ({ model, provider }));
    return { active: candidates[0] ?? null, candidates };
  }
}
