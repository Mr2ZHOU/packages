/**
 * ConnectorRegistry — 连接器注册、轮询、游标持久化与事件分发。
 *
 * 职责（连接器实现保持无状态，全部运行态在此）：
 * - register(connector)：注册连接器实现
 * - connect(connectorId, accountId, opts?)：开始轮询（per 账户 pollIntervalMs，缺省 5min）
 * - disconnect(connectorId, accountId)：停止轮询 + 清理游标/档案（调 connector.disconnect?）
 * - onEvent / onError：订阅（返回取消函数）
 *
 * 持久化：statePath 目录（默认 ~/.zero/connectors/）下每账户一个 JSON 文件
 * （游标 + 账户档案 + 去重键 LRU），tmp + rename 原子写；重启续传。
 *
 * 错误处理：fetch 失败 → 指数退避（30s ×2 封顶 30min，成功复位）；
 * auth 类错误（401/token 过期）→ 账户标记 needsReauth + 暂停轮询。
 * 事件去重：connectorId:accountId:itemId 幂等键，LRU 1000 随游标持久化。
 */

import type {
  Connector,
  ConnectorAccount,
  ConnectorAccountState,
  ConnectorError,
  ConnectorErrorKind,
  ConnectorEvent,
  PollScheduler,
  SyncCursor,
} from "./index.js";

const DEFAULT_POLL_INTERVAL_MS = 5 * 60 * 1000;
const BACKOFF_INITIAL_MS = 30 * 1000;
const BACKOFF_MAX_MS = 30 * 60 * 1000;
const DEDUPE_LRU_MAX = 1000;

interface AccountRecord {
  connectorId: string;
  accountId: string;
  /** 轮询间隔（ms） */
  pollIntervalMs: number;
  state: ConnectorAccountState;
  cursor?: SyncCursor;
  account?: ConnectorAccount;
  /** 去重键 LRU（最近在前） */
  seenKeys: string[];
  /** 当前退避间隔（ms）；null=非退避态 */
  backoffMs: number | null;
}

interface AccountFile {
  version: 1;
  cursor?: SyncCursor;
  account?: ConnectorAccount;
  seenKeys: string[];
}

export interface ConnectorRegistryOptions {
  /** 游标与账户档案持久化目录（默认 ~/.zero/connectors/） */
  statePath?: string;
  /** 调度注入位：缺省内置 setInterval 轮询 */
  scheduler?: PollScheduler;
}

export interface ConnectOptions {
  /** 轮询间隔（ms）；缺省 5min。GitHub 连接器自行 clamp 下限 */
  pollIntervalMs?: number;
}

export class ConnectorRegistry {
  private readonly connectors = new Map<string, Connector>();
  private readonly accounts = new Map<string, AccountRecord>(); // key: connectorId:accountId
  private readonly eventHandlers = new Set<(e: ConnectorEvent) => void>();
  private readonly errorHandlers = new Set<(e: ConnectorError) => void>();
  private readonly unregisterFns = new Map<string, () => void>(); // 轮询取消函数
  private readonly statePath: string;
  private readonly scheduler: PollScheduler;
  private readonly defaultScheduler: PollScheduler;

  constructor(options: ConnectorRegistryOptions = {}) {
    this.statePath = options.statePath ?? defaultStatePath();
    this.defaultScheduler = createIntervalScheduler();
    this.scheduler = options.scheduler ?? this.defaultScheduler;
  }

  // ── 注册 ──

  register(connector: Connector): void {
    this.connectors.set(connector.connectorId, connector);
  }

  getConnector(connectorId: string): Connector | undefined {
    return this.connectors.get(connectorId);
  }

  /** 账户运行态快照（宿主/UI 查询用） */
  accountState(connectorId: string, accountId: string): ConnectorAccountState | undefined {
    return this.accounts.get(key(connectorId, accountId))?.state;
  }

  // ── 事件订阅 ──

  onEvent(handler: (e: ConnectorEvent) => void): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  onError(handler: (e: ConnectorError) => void): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  // ── 连接（开始轮询） ──

  async connect(connectorId: string, accountId: string, opts: ConnectOptions = {}): Promise<void> {
    const connector = this.connectors.get(connectorId);
    if (!connector) throw new Error(`connector not registered: ${connectorId}`);
    if (!connector.capabilities.includes("fetch")) {
      throw new Error(`connector ${connectorId} has no "fetch" capability`);
    }

    const k = key(connectorId, accountId);
    let rec = this.accounts.get(k);
    if (!rec) {
      rec = {
        connectorId,
        accountId,
        pollIntervalMs: opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
        state: "idle",
        seenKeys: [],
        backoffMs: null,
        ...(await this.loadAccountFile(connectorId, accountId)),
      };
      this.accounts.set(k, rec);
    } else {
      if (opts.pollIntervalMs !== undefined) rec.pollIntervalMs = opts.pollIntervalMs;
    }

    // needsReauth 恢复：宿主重连后重新进入轮询
    if (rec.state === "needsReauth" || rec.state === "stopped") rec.state = "idle";

    this.startPolling(rec);
  }

  /** 停止轮询 + 清理持久化 + 调 connector.disconnect?（撤销凭据引用） */
  async disconnect(connectorId: string, accountId: string): Promise<void> {
    const k = key(connectorId, accountId);
    const rec = this.accounts.get(k);
    this.stopPolling(k);
    this.accounts.delete(k);
    if (rec) rec.state = "stopped";
    await rmSafe(this.accountFilePath(connectorId, accountId));
    const connector = this.connectors.get(connectorId);
    await connector?.disconnect?.(accountId);
  }

  /** 停止全部轮询（进程退出前调用；不清理持久化） */
  stopAll(): void {
    for (const k of [...this.unregisterFns.keys()]) this.stopPolling(k);
  }

  // ── 轮询内核 ──

  private startPolling(rec: AccountRecord): void {
    const k = key(rec.connectorId, rec.accountId);
    this.stopPolling(k); // 幂等：重复 connect 先停旧轮询

    const tick = async (): Promise<void> => {
      const current = this.accounts.get(k);
      if (!current || current.state === "needsReauth" || current.state === "stopped") return;
      await this.pollOnce(current);
    };

    const unregister = this.scheduler.register(
      rec.connectorId,
      rec.accountId,
      rec.pollIntervalMs,
      tick,
    );
    this.unregisterFns.set(k, unregister);
    if (rec.state === "idle") rec.state = "polling";
  }

  private stopPolling(k: string): void {
    const fn = this.unregisterFns.get(k);
    if (fn) {
      fn();
      this.unregisterFns.delete(k);
    }
  }

  /** 单次轮询：fetch → 去重 → 分发事件 → 推进游标；错误 → 退避/needsReauth */
  private async pollOnce(rec: AccountRecord): Promise<void> {
    const connector = this.connectors.get(rec.connectorId);
    if (!connector) return;
    try {
      const result = await connector.fetch({
        accountId: rec.accountId,
        cursor: rec.cursor,
      });

      // 成功：复位退避、恢复轮询间隔
      if (rec.state === "backoff") {
        rec.state = "polling";
        rec.backoffMs = null;
        this.startPolling(rec); // 以正常间隔重建调度
      }

      const fresh: typeof result.items = [];
      for (const item of result.items) {
        const dedupeKey = `${rec.connectorId}:${rec.accountId}:${item.itemId}`;
        if (this.isDuplicate(rec, dedupeKey)) continue;
        this.remember(rec, dedupeKey);
        fresh.push(item);
      }

      if (result.nextCursor) rec.cursor = result.nextCursor;

      const occurredAt = new Date().toISOString();
      for (const item of fresh) {
        const event: ConnectorEvent = {
          connectorId: rec.connectorId,
          accountId: rec.accountId,
          item,
          occurredAt,
        };
        this.emitEvent(event);
      }

      await this.persist(rec);
    } catch (err) {
      await this.handlePollError(rec, err);
    }
  }

  private async handlePollError(rec: AccountRecord, err: unknown): Promise<void> {
    const kind = classifyError(err);
    const message = err instanceof Error ? err.message : String(err);

    if (kind === "auth") {
      rec.state = "needsReauth";
      this.stopPolling(key(rec.connectorId, rec.accountId)); // 暂停轮询，等宿主重连
      this.emitError({ connectorId: rec.connectorId, accountId: rec.accountId, kind, message });
      await this.persist(rec);
      return;
    }

    // transient：指数退避（30s ×2 封顶 30min），不放弃
    rec.state = "backoff";
    rec.backoffMs = Math.min(
      (rec.backoffMs ?? BACKOFF_INITIAL_MS / 2) * 2,
      BACKOFF_MAX_MS,
    );
    this.emitError({ connectorId: rec.connectorId, accountId: rec.accountId, kind, message });
    const backoffMs = rec.backoffMs;
    this.stopPolling(key(rec.connectorId, rec.accountId));
    const k = key(rec.connectorId, rec.accountId);
    const unregister = this.scheduler.register(
      rec.connectorId,
      rec.accountId,
      backoffMs,
      async () => {
        const current = this.accounts.get(k);
        if (!current || current.state === "needsReauth" || current.state === "stopped") return;
        await this.pollOnce(current);
      },
    );
    this.unregisterFns.set(k, unregister);
  }

  // ── 去重 LRU ──

  private isDuplicate(rec: AccountRecord, dedupeKey: string): boolean {
    return rec.seenKeys.includes(dedupeKey);
  }

  private remember(rec: AccountRecord, dedupeKey: string): void {
    const idx = rec.seenKeys.indexOf(dedupeKey);
    if (idx >= 0) rec.seenKeys.splice(idx, 1);
    rec.seenKeys.unshift(dedupeKey);
    if (rec.seenKeys.length > DEDUPE_LRU_MAX) rec.seenKeys.length = DEDUPE_LRU_MAX;
  }

  // ── 持久化（JSON 原子写：tmp + rename） ──

  private accountFilePath(connectorId: string, accountId: string): string {
    // 文件名安全化（accountId 可能含路径字符）
    const safe = (s: string) => s.replace(/[^a-zA-Z0-9._-]/g, "_");
    return joinPath(this.statePath, `${safe(connectorId)}__${safe(accountId)}.json`);
  }

  private async loadAccountFile(connectorId: string, accountId: string): Promise<Partial<AccountRecord>> {
    const text = await readTextOrNull(this.accountFilePath(connectorId, accountId));
    if (!text) return {};
    try {
      const parsed = JSON.parse(text) as AccountFile;
      return { cursor: parsed.cursor, account: parsed.account, seenKeys: parsed.seenKeys ?? [] };
    } catch {
      // 损坏文件视为无状态（fail-open：游标丢失只导致重复拉取，由去重兜底）
      return {};
    }
  }

  private async persist(rec: AccountRecord): Promise<void> {
    const file: AccountFile = {
      version: 1,
      cursor: rec.cursor,
      account: rec.account,
      seenKeys: rec.seenKeys,
    };
    await atomicWriteJson(this.accountFilePath(rec.connectorId, rec.accountId), file);
  }

  // ── 事件/错误分发 ──

  private emitEvent(e: ConnectorEvent): void {
    for (const h of this.eventHandlers) {
      try {
        h(e);
      } catch {
        // 订阅者异常不阻断分发
      }
    }
  }

  private emitError(e: ConnectorError): void {
    for (const h of this.errorHandlers) {
      try {
        h(e);
      } catch {
        // 订阅者异常不阻断分发
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 内部工具（node 内置，零依赖）
// ─────────────────────────────────────────────────────────────────────────────

function key(connectorId: string, accountId: string): string {
  return `${connectorId}:${accountId}`;
}

function joinPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

function defaultStatePath(): string {
  const home = process.env.HOME ?? process.env.USER_HOME ?? "";
  return home ? `${home}/.zero/connectors` : ".zero-connectors";
}

/** 缺省调度器：setInterval（退避时以新间隔重建，故统一用可取消的周期句柄） */
function createIntervalScheduler(): PollScheduler {
  return {
    register(_connectorId, _accountId, intervalMs, tick) {
      const h = setInterval(() => {
        void tick();
      }, intervalMs);
      if (typeof h === "object" && h !== null && "unref" in h) h.unref();
      return () => clearInterval(h);
    },
  };
}

/** 错误分类：401/403/token 过期 → auth；其余 → transient */
export function classifyError(err: unknown): ConnectorErrorKind {
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b401\b|\b403\b|unauthorized|forbidden|token.*(expire|invalid)|auth/i.test(msg)) return "auth";
  return "transient";
}

async function readTextOrNull(path: string): Promise<string | null> {
  try {
    const fs = await import("node:fs/promises");
    return await fs.readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function rmSafe(path: string): Promise<void> {
  try {
    const fs = await import("node:fs/promises");
    await fs.rm(path, { force: true });
  } catch {
    // ignore
  }
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  const fs = await import("node:fs/promises");
  const dir = path.slice(0, path.lastIndexOf("/"));
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
  await fs.rename(tmp, path);
}

export { BACKOFF_INITIAL_MS, BACKOFF_MAX_MS, DEFAULT_POLL_INTERVAL_MS, DEDUPE_LRU_MAX };
