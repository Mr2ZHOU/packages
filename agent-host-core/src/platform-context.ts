/**
 * PlatformContext — 平台组合根（host-app-platform-impl design D1/D2）。
 *
 * buildPlatformContext(opts) 统一构建/持有平台实例，产品服务经 ctx 注入消费。
 * host-core 是平台包依赖图的汇点（依赖全部能力包，无任何包反向依赖本包）。
 *
 * dataRoot 数据隔离（用户裁决「两个产品壳 + 数据完全隔离」）：
 * - zero 壳   → dataRoot: ~/.zero
 * - studio 壳 → dataRoot: ~/.code-studio
 * - 各 store 路径从 dataRoot 推导；未传 dataRoot 时各 store 用自身缺省路径
 *   （独立使用/测试/CLI 场景不受影响）。
 * - 无跨进程共享文件 → secrets/memory 竞态等并发设计整体消解；
 *   唯一执行机制 = 单实例锁（见 multi-window.ts / 宿主装配契约）。
 *
 * 构建顺序（依赖约束）：secrets 先于 obs（redact 快照源）；
 * pty/processes 为能力实例（惰性加载 node-pty，诚实降级）。
 */

import { homedir } from "node:os";
import { join, resolve } from "node:path";
// 子路径导入（勿改包根）：包根 index 导出 import-cli（top-level await），
// esbuild CJS bundle（agent-entry 打包）会因 barrel tree-shaking 不彻底而崩
import { FileSecretStore } from "@zero/agent-secrets/file-store";
import { createRedactor, observeSecretStore, type SecretRedactor } from "@zero/agent-secrets/redactor";
import { DefaultModelRegistry } from "@zero/agent-models";
import {
  DEFAULT_OBSERVABILITY_RETENTION_DAYS,
  DefaultObservabilityStore,
} from "@zero/agent-observability/store";
import { SqliteKnowledgeBase } from "@zero/agent-knowledge";
import { FileMemoryEngine } from "@zero/agent-memory";
import { MediaServiceRegistry } from "@zero/agent-media/registry";
import { ConnectorRegistry } from "@zero/agent-connectors/main";
import { UnixProcessManager } from "@zero/agent-tools-unix";
import { NodePtyExecutor as UnixPtyExecutor } from "@zero/agent-tools-unix/pty";
import { WindowsProcessManager } from "@zero/agent-tools-windows";
import { NodePtyExecutor as WindowsPtyExecutor } from "@zero/agent-tools-windows/pty";
import { LocalPortForwardManager } from "./local-port-forward.js";
import type { SecretStore } from "@zero/agent-secrets";
import type { ModelRegistry } from "@zero/agent-models";
import type { ObservabilityStore } from "@zero/agent-observability";
import type { KnowledgeBase } from "@zero/agent-knowledge";
import type { MemoryEngine } from "@zero/agent-memory";
import type { MediaService } from "@zero/agent-media";
import type { ConnectorRegistry as ConnectorRegistryType } from "@zero/agent-connectors/main";
import type { ProcessManager, PtyExecutor } from "@zero/agent-tools-core";
import type { PortForwardManager } from "@zero/agent-transport";

/** dataRoot → 各 store 路径推导表（design D2） */
export interface DataRootPaths {
  secrets: string;
  knowledge: string;
  memory: string;
  connectors: string;
  models: string;
  observability: string;
  logs: string;
}

/** 从 dataRoot 推导各 store 路径（推导表是 spec 断言面） */
export function resolveDataRootPaths(dataRoot: string): DataRootPaths {
  const root = resolve(dataRoot.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
  return {
    secrets: join(root, "secrets.enc"),
    knowledge: join(root, "knowledge", "kb.sqlite"),
    memory: join(root, "memory", "memory.json"),
    connectors: join(root, "connectors"),
    models: join(root, "models", "health.json"),
    observability: join(root, "observability", "events.sqlite"),
    logs: join(root, "logs"),
  };
}

/** 平台实例集合（结构类型直排——design Open Question 裁决：字段过多再分组） */
export interface PlatformContext {
  /** 凭据权威（已绑定变更观察：set/delete 自动刷新共享 redactor 快照） */
  readonly secrets: SecretStore;
  /** 全仓唯一共享双层脱敏器（L1 SecretStore 实时快照 + L2 高置信凭证正则库） */
  readonly redactor: SecretRedactor;
  /** 平台异步初始化屏障（确保 redactor 初始密钥快照加载完成，不抛未捕获异常） */
  readonly ready: Promise<void>;
  /** 模型注册表（选型/健康；provider 注册由宿主/配置面注入） */
  readonly models: ModelRegistry;
  /** 审计事件存储（emit 时脱敏——redact 来自共享 redactor，默认 30 天保留） */
  readonly observability: ObservabilityStore;
  /** 知识库（摄取/混合检索/引用） */
  readonly knowledge: KnowledgeBase;
  /** 记忆引擎（写/检索/衰减） */
  readonly memory: MemoryEngine;
  /** 媒体任务门面（provider 注册后按 jobType 路由；缺省无 provider） */
  readonly media: MediaService;
  /** 连接器注册表（轮询/游标/事件；连接器注册由宿主注入） */
  readonly connectors: ConnectorRegistryType;
  /** 交互式终端（node-pty 惰性加载，缺失诚实降级） */
  readonly pty: PtyExecutor;
  /** 服务型子进程（killTree + killAll 兜底） */
  readonly processes: ProcessManager;
  /** 端口转发（本机 no-op 实现；远端 forwardOut 随部署形态替换） */
  readonly portForward: PortForwardManager;
  /** 数据根（已展开 ~；宿主/诊断用） */
  readonly dataRoot: string | null;
}

export interface BuildPlatformContextOptions {
  /**
   * 数据根目录（产品壳必传；zero → ~/.zero，studio → ~/.code-studio）。
   * 支持 ~ 前缀。缺省 null = 各 store 用自身缺省路径。
   */
  dataRoot?: string;
  /**
   * secrets 实例 override（zero-host-shell tasks 2.3）。
   * 产品壳自持适配器（如 Electron safeStorage 包装）注入位——提供时跳过
   * FileSecretStore 默认构建，redactor 快照源跟随 override。
   * 缺省 undefined = FileSecretStore（行为不变，非 BREAKING）。
   */
  secretStore?: SecretStore;
  /** node-pty 模块路径（打包形态注入；缺省 bare require 诚实降级） */
  ptyModulePath?: string;
  /** 可选自定义 ProcessManager 覆盖（缺省按平台选 WindowsProcessManager / UnixProcessManager） */
  processes?: ProcessManager;
  /** 可选自定义 PtyExecutor 覆盖（缺省按平台选 Windows / Unix NodePtyExecutor） */
  pty?: PtyExecutor;
  /** 显式机器标识（容器等派生源缺失场景透传 FileSecretStore） */
  machineId?: string;
  /** events.sqlite 保留天数（缺省 30 天；传 null 或 <= 0 禁用自动清理） */
  observabilityRetentionDays?: number | null;
}

/**
 * 平台组合根：按依赖顺序构建全部平台实例。
 * 惰性部分：node-pty 在 NodePtyExecutor 构造时动态加载（缺失不 throw）。
 */
export function buildPlatformContext(opts: BuildPlatformContextOptions = {}): PlatformContext {
  const paths = opts.dataRoot ? resolveDataRootPaths(opts.dataRoot) : null;

  // 1. secrets（凭据权威，先于消费其快照的 obs）。
  //    override 注入（壳内自持适配器，如 safeStorage 包装）优先；缺省 FileSecretStore。
  const rawSecrets: SecretStore = opts.secretStore ?? new FileSecretStore({
    ...(paths ? { filePath: paths.secrets } : {}),
    ...(opts.machineId !== undefined ? { machineId: opts.machineId } : {}),
  });

  // 2. 全仓共享双层 redactor：构造即异步 reload，并用 observeSecretStore 绑定 set/delete 自动刷新
  const redactor = createRedactor(rawSecrets);
  const ready = redactor.reload().catch(() => {
    // 首次加载尽力完成（如加密文件暂不可读或无派生源时不抛未捕获异常；L2 正则脱敏即时可用）
  });
  const secrets = observeSecretStore(rawSecrets, async () => {
    await redactor.reload();
  });

  // 3. observability（emit/export 自动等待初始快照屏障 + 实时双层 redactor + 默认 30 天保留）
  const observability = new DefaultObservabilityStore({
    ...(paths ? { dbPath: paths.observability } : {}),
    redact: (text) => redactor.redact(text),
    beforeRedact: () => ready,
    retentionDays: opts.observabilityRetentionDays === undefined
      ? DEFAULT_OBSERVABILITY_RETENTION_DAYS
      : opts.observabilityRetentionDays,
  });

  // 4. models（健康记录持久化到 dataRoot；缺省不持久化）
  const models = new DefaultModelRegistry({
    ...(paths ? { statePath: paths.models } : {}),
  });

  // 5. knowledge / memory / media / connectors
  const knowledge = new SqliteKnowledgeBase({
    ...(paths ? { dbPath: paths.knowledge } : {}),
  });
  const memory = new FileMemoryEngine({
    ...(paths ? { filePath: paths.memory } : {}),
  });
  const media = new MediaServiceRegistry();
  const connectors = new ConnectorRegistry({
    ...(paths ? { statePath: paths.connectors } : {}),
  });

  // 6. 能力实例（pty 惰性加载 node-pty；processes 按运行平台选择）
  const pty = opts.pty ?? (
    process.platform === "win32"
      ? new WindowsPtyExecutor(opts.ptyModulePath ? { modulePath: opts.ptyModulePath } : {})
      : new UnixPtyExecutor(opts.ptyModulePath ? { modulePath: opts.ptyModulePath } : {})
  );
  const processes = opts.processes ?? (
    process.platform === "win32"
      ? new WindowsProcessManager()
      : new UnixProcessManager()
  );
  const portForward = new LocalPortForwardManager();

  return {
    secrets,
    redactor,
    ready,
    models,
    observability,
    knowledge,
    memory,
    media,
    connectors,
    pty,
    processes,
    portForward,
    dataRoot: opts.dataRoot ? resolve(opts.dataRoot.replace(/^~(?=\/|$)/, process.env.HOME ?? "~")) : null,
  };
}

/** 缺省数据根（诊断/文档用；产品壳应显式传 dataRoot） */
export function defaultDataRoot(product: "zero" | "code-studio"): string {
  return join(homedir(), product === "zero" ? ".zero" : ".code-studio");
}
