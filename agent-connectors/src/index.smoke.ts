import type {
  Connector,
  ConnectorActOptions,
  ConnectorActionDescriptor,
  ConnectorCapability,
  ConnectorEvent,
  PollScheduler,
} from "./index.js";

// ── 契约形状验证 ──

const capabilities: readonly ConnectorCapability[] = ["fetch", "act"];
void capabilities;

const actOpts: ConnectorActOptions = { idempotencyKey: "k1" };
void actOpts;

const descriptor: ConnectorActionDescriptor = {
  action: "send",
  description: "send message",
  paramsSchema: { type: "object", properties: {}, required: [] },
};
void descriptor;

const event: ConnectorEvent = {
  connectorId: "rss",
  accountId: "a1",
  item: { itemId: "i1", kind: "post", payload: {} },
  occurredAt: new Date().toISOString(),
};
void event;

const scheduler: PollScheduler = {
  register: (_c, _a, _ms, _tick) => () => {},
};
void scheduler;

// ── Connector 形状（fetch-only + act 双性两例） ──

const fetchOnly: Connector = {
  kind: "email",
  connectorId: "gmail",
  capabilities: ["fetch"],
  listAccounts: async () => [],
  beginAuth: async () => ({ authUrl: "https://example.com/oauth", state: "s" }),
  completeAuth: async () => ({ accountId: "a1", displayName: "me", scopes: [], connectedAt: new Date().toISOString() }),
  fetch: async () => ({ items: [], hasMore: false }),
};
void fetchOnly;

const dual: Connector = {
  ...fetchOnly,
  connectorId: "gmail-dual",
  capabilities: ["fetch", "act"],
  act: async (_accountId, _action, _params, _opts?: ConnectorActOptions) => ({ ok: true }),
  listActions: async () => [descriptor],
};
void dual;

// ── act 幂等形状示例（契约注释约定：同 key 不产生第二次副作用） ──

const seen = new Set<string>();
async function idempotentAct(
  key: string | undefined,
  run: () => Promise<void>,
): Promise<{ ok: boolean; replayed: boolean }> {
  if (key && seen.has(key)) return { ok: true, replayed: true };
  if (key) seen.add(key);
  await run();
  return { ok: true, replayed: false };
}
void idempotentAct;

console.log("agent-connectors smoke OK");
