/**
 * ConnectorRegistry 单测 — 轮询/调度注入/重启续传/原子写/退避/needsReauth/去重。
 * 全离线：mock connector + 手动驱动 tick 的 PollScheduler。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectorRegistry, classifyError } from "./registry.js";
import type {
  Connector,
  ConnectorEvent,
  ConnectorError,
  ConnectorFetchResult,
  PollScheduler,
} from "./index.js";

// ── 测试用调度器：注册后手动驱动 tick（确定性，无真实定时） ──

interface ScheduledPoll {
  connectorId: string;
  accountId: string;
  intervalMs: number;
  tick: () => Promise<void>;
  cancel: () => void;
}

function manualScheduler() {
  const polls: ScheduledPoll[] = [];
  const scheduler: PollScheduler = {
    register(connectorId, accountId, intervalMs, tick) {
      const p: ScheduledPoll = { connectorId, accountId, intervalMs, tick, cancel: () => {} };
      polls.push(p);
      return () => {
        const i = polls.indexOf(p);
        if (i >= 0) polls.splice(i, 1);
      };
    },
  };
  return { scheduler, polls };
}

// ── 测试用连接器 ──

function makeFetchConnector(
  connectorId: string,
  fetchImpl: (input: { cursor?: { cursor: string } }) => Promise<ConnectorFetchResult>,
  capabilities: Connector["capabilities"] = ["fetch"],
): Connector {
  return {
    kind: "email",
    connectorId,
    capabilities,
    listAccounts: async () => [],
    beginAuth: async () => ({ authUrl: "x", state: "s" }),
    completeAuth: async () => ({ accountId: "a", displayName: "d", scopes: [], connectedAt: "0" }),
    fetch: fetchImpl as Connector["fetch"],
  };
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "zero-connectors-test-"));
}

// ── 1. 缺省轮询触发 fetch + 事件分发 ──

test("registry: manual tick triggers fetch and dispatches events", async () => {
  const dir = tempDir();
  try {
    const { scheduler, polls } = manualScheduler();
    const registry = new ConnectorRegistry({ statePath: dir, scheduler });
    const events: ConnectorEvent[] = [];
    registry.onEvent((e) => events.push(e));

    registry.register(
      makeFetchConnector("c1", async () => ({
        items: [
          { itemId: "i1", kind: "post", payload: { n: 1 } },
          { itemId: "i2", kind: "post", payload: { n: 2 } },
        ],
        hasMore: false,
      })),
    );
    await registry.connect("c1", "acc1", { pollIntervalMs: 1000 });

    assert.equal(polls.length, 1);
    assert.equal(polls[0].intervalMs, 1000);
    await polls[0].tick();

    assert.equal(events.length, 2);
    assert.equal(events[0].connectorId, "c1");
    assert.equal(events[0].accountId, "acc1");
    assert.equal(events[0].item.itemId, "i1");
    assert.match(events[0].occurredAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(registry.accountState("c1", "acc1"), "polling");
    registry.stopAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 2. 注入调度器接管（内置 setInterval 不启动） ──

test("registry: injected scheduler takes over", async () => {
  const dir = tempDir();
  try {
    const { scheduler, polls } = manualScheduler();
    const registry = new ConnectorRegistry({ statePath: dir, scheduler });
    registry.register(
      makeFetchConnector("c1", async () => ({ items: [], hasMore: false })),
    );
    await registry.connect("c1", "acc1");
    assert.equal(polls.length, 1); // 经注入调度器注册
    registry.stopAll();
    assert.equal(polls.length, 0); // stopAll 取消注册
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 3. 重启续传：游标从持久化恢复 ──

test("registry: cursor persists and resumes after restart", async () => {
  const dir = tempDir();
  try {
    const seenCursors: Array<string | undefined> = [];

    // 第一段：拉取并推进游标
    {
      const { scheduler, polls } = manualScheduler();
      const r1 = new ConnectorRegistry({ statePath: dir, scheduler });
      r1.register(
        makeFetchConnector("c1", async (input) => {
          seenCursors.push(input.cursor?.cursor);
          return {
            items: [{ itemId: "i1", kind: "post", payload: {} }],
            nextCursor: { cursor: "2026-01-02T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z" },
            hasMore: false,
          };
        }),
      );
      await r1.connect("c1", "acc1");
      await polls[0].tick();
      r1.stopAll();
    }

    // 持久化文件存在
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    assert.match(files[0], /\.json$/);

    // 第二段：新 registry（同 statePath）connect → 首次 fetch 携带游标 C
    {
      const { scheduler, polls } = manualScheduler();
      const r2 = new ConnectorRegistry({ statePath: dir, scheduler });
      r2.register(
        makeFetchConnector("c1", async (input) => {
          seenCursors.push(input.cursor?.cursor);
          return { items: [], hasMore: false };
        }),
      );
      await r2.connect("c1", "acc1");
      await polls[0].tick();
      r2.stopAll();
    }

    assert.equal(seenCursors[0], undefined); // 首次无游标
    assert.equal(seenCursors[1], "2026-01-02T00:00:00Z"); // 重启后续传
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 4. 原子写：持久化文件为完整 JSON（无半写状态） ──

test("registry: persisted file is complete JSON (atomic write)", async () => {
  const dir = tempDir();
  try {
    const { scheduler, polls } = manualScheduler();
    const registry = new ConnectorRegistry({ statePath: dir, scheduler });
    registry.register(
      makeFetchConnector("c1", async () => ({
        items: [{ itemId: "i1", kind: "post", payload: {} }],
        nextCursor: { cursor: "C1", updatedAt: "now" },
        hasMore: false,
      })),
    );
    await registry.connect("c1", "acc1");
    await polls[0].tick();
    registry.stopAll();

    const file = join(dir, "c1__acc1.json");
    assert.ok(existsSync(file));
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(parsed.version, 1);
    assert.equal(parsed.cursor.cursor, "C1");
    assert.ok(Array.isArray(parsed.seenKeys));
    // 无 tmp 残留
    const leftovers = readdirSync(dir).filter((f) => f.includes(".tmp"));
    assert.equal(leftovers.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 5. 瞬时错误退避：30s → 60s → 120s ──

test("registry: transient errors back off exponentially", async () => {
  const dir = tempDir();
  try {
    const { scheduler, polls } = manualScheduler();
    const registry = new ConnectorRegistry({ statePath: dir, scheduler });
    const errors: ConnectorError[] = [];
    registry.onError((e) => errors.push(e));

    registry.register(
      makeFetchConnector("c1", async () => {
        throw new Error("network unreachable");
      }),
    );
    await registry.connect("c1", "acc1", { pollIntervalMs: 1000 });

    // 失败 1：退避 30s
    await polls[0].tick();
    assert.equal(registry.accountState("c1", "acc1"), "backoff");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].kind, "transient");
    // 退避后以新间隔重新注册
    assert.equal(polls.length, 1);
    assert.equal(polls[0].intervalMs, 30_000);

    // 失败 2：退避 60s
    await polls[0].tick();
    assert.equal(polls[0].intervalMs, 60_000);

    // 失败 3：退避 120s
    await polls[0].tick();
    assert.equal(polls[0].intervalMs, 120_000);
    registry.stopAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 6. 退避后成功复位 ──

test("registry: success after backoff restores normal interval", async () => {
  const dir = tempDir();
  try {
    const { scheduler, polls } = manualScheduler();
    const registry = new ConnectorRegistry({ statePath: dir, scheduler });
    let shouldFail = true;
    registry.register(
      makeFetchConnector("c1", async () => {
        if (shouldFail) throw new Error("boom");
        return { items: [], hasMore: false };
      }),
    );
    await registry.connect("c1", "acc1", { pollIntervalMs: 1000 });

    await polls[0].tick(); // 失败 → 30s 退避
    assert.equal(polls[0].intervalMs, 30_000);

    shouldFail = false;
    await polls[0].tick(); // 成功 → 复位
    assert.equal(registry.accountState("c1", "acc1"), "polling");
    assert.equal(polls[0].intervalMs, 1000);
    registry.stopAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 7. auth 错误 → needsReauth + 轮询暂停 ──

test("registry: auth error marks needsReauth and pauses polling", async () => {
  const dir = tempDir();
  try {
    const { scheduler, polls } = manualScheduler();
    const registry = new ConnectorRegistry({ statePath: dir, scheduler });
    const errors: ConnectorError[] = [];
    registry.onError((e) => errors.push(e));

    registry.register(
      makeFetchConnector("c1", async () => {
        throw new Error("HTTP 401 Unauthorized");
      }),
    );
    await registry.connect("c1", "acc1");

    await polls[0].tick();
    assert.equal(registry.accountState("c1", "acc1"), "needsReauth");
    assert.equal(errors[0].kind, "auth");
    assert.equal(polls.length, 0); // 轮询已暂停

    // 宿主重连 → 恢复轮询
    await registry.connect("c1", "acc1");
    assert.equal(registry.accountState("c1", "acc1"), "polling");
    assert.equal(polls.length, 1);
    registry.stopAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 8. 游标回退不重复分发（去重） ──

test("registry: cursor rollback does not re-dispatch events", async () => {
  const dir = tempDir();
  try {
    const { scheduler, polls } = manualScheduler();
    const registry = new ConnectorRegistry({ statePath: dir, scheduler });
    const events: ConnectorEvent[] = [];
    registry.onEvent((e) => events.push(e));

    const items = [
      { itemId: "i1", kind: "post", payload: {} },
      { itemId: "i2", kind: "post", payload: {} },
    ];
    registry.register(
      makeFetchConnector("c1", async () => ({
        items, // 每次返回同样的 items（模拟游标回退）
        nextCursor: { cursor: "C", updatedAt: "now" },
        hasMore: false,
      })),
    );
    await registry.connect("c1", "acc1");

    await polls[0].tick();
    assert.equal(events.length, 2);
    await polls[0].tick();
    await polls[0].tick();
    assert.equal(events.length, 2); // 去重生效，无重复分发
    registry.stopAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 9. disconnect 清理持久化并调 connector.disconnect ──

test("registry: disconnect cleans up state and calls connector.disconnect", async () => {
  const dir = tempDir();
  try {
    const { scheduler, polls } = manualScheduler();
    const registry = new ConnectorRegistry({ statePath: dir, scheduler });
    let disconnectCalled: string | undefined;
    const connector = makeFetchConnector("c1", async () => ({ items: [], hasMore: false }));
    connector.disconnect = async (accountId) => {
      disconnectCalled = accountId;
    };
    registry.register(connector);
    await registry.connect("c1", "acc1");
    await polls[0].tick();
    await registry.disconnect("c1", "acc1");

    assert.equal(disconnectCalled, "acc1");
    assert.equal(existsSync(join(dir, "c1__acc1.json")), false);
    assert.equal(polls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 10. fetch 能力校验 ──

test("registry: connect rejects connector without fetch capability", async () => {
  const dir = tempDir();
  try {
    const registry = new ConnectorRegistry({ statePath: dir });
    registry.register(
      makeFetchConnector("act-only", async () => ({ items: [], hasMore: false }), ["act"]),
    );
    await assert.rejects(() => registry.connect("act-only", "acc1"), /no "fetch" capability/);
    await assert.rejects(() => registry.connect("missing", "acc1"), /not registered/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 11. 错误分类 ──

test("classifyError: auth vs transient", () => {
  assert.equal(classifyError(new Error("HTTP 401 Unauthorized")), "auth");
  assert.equal(classifyError(new Error("HTTP 403 Forbidden")), "auth");
  assert.equal(classifyError(new Error("token expired")), "auth");
  assert.equal(classifyError(new Error("network unreachable")), "transient");
  assert.equal(classifyError(new Error("HTTP 500")), "transient");
});
