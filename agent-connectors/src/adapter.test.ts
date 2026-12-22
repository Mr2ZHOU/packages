/**
 * act→Tool adapter 测试 — 生成形状 / execute 映射 / 空数组路径。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { connectorActionsToTools } from "./tool-adapter.js";
import type { Connector, ConnectorActionResult } from "./index.js";

function makeActConnector(overrides?: Partial<Connector>): {
  connector: Connector;
  calls: Array<{ accountId: string; action: string; params: Record<string, unknown>; opts?: { idempotencyKey?: string } }>;
} {
  const calls: Array<{ accountId: string; action: string; params: Record<string, unknown>; opts?: { idempotencyKey?: string } }> = [];
  const connector: Connector = {
    kind: "email",
    connectorId: "gmail",
    capabilities: ["fetch", "act"],
    listAccounts: async () => [],
    beginAuth: async () => ({ authUrl: "x", state: "s" }),
    completeAuth: async () => ({ accountId: "a", displayName: "d", scopes: [], connectedAt: "0" }),
    fetch: async () => ({ items: [], hasMore: false }),
    act: async (accountId, action, params, opts): Promise<ConnectorActionResult> => {
      calls.push({ accountId, action, params, opts });
      return { ok: true, outputItemId: "msg-42" };
    },
    listActions: async () => [
      {
        action: "send",
        description: "Send an email",
        paramsSchema: {
          type: "object",
          properties: { to: { type: "string" }, subject: { type: "string" } },
          required: ["to"],
        },
      },
    ],
    ...overrides,
  };
  return { connector, calls };
}

test("adapter: generates tool with mapped definition", async () => {
  const { connector } = makeActConnector();
  const tools = await connectorActionsToTools(connector, "acc1");
  assert.equal(tools.length, 1);
  assert.equal(tools[0].definition.name, "connector_gmail_send");
  assert.equal(tools[0].definition.description, "Send an email");
  assert.deepEqual(tools[0].definition.input_schema.required, ["to"]);
});

test("adapter: execute maps to act with idempotencyKey passthrough", async () => {
  const { connector, calls } = makeActConnector();
  const tools = await connectorActionsToTools(connector, "acc1");
  const result = await tools[0].execute({
    to: "bob@example.com",
    subject: "Hi",
    __idempotencyKey: "wf-run-1-step-2",
  });

  assert.equal(result.success, true);
  assert.deepEqual(result.data, { outputItemId: "msg-42" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].accountId, "acc1");
  assert.equal(calls[0].action, "send");
  // __idempotencyKey 被剥离，不进入 action params
  assert.deepEqual(calls[0].params, { to: "bob@example.com", subject: "Hi" });
  assert.equal(calls[0].opts?.idempotencyKey, "wf-run-1-step-2");
});

test("adapter: act failure maps to failed ToolResult", async () => {
  const connector: Connector = {
    ...makeActConnector().connector,
    act: async () => ({ ok: false, error: "quota exceeded", retryable: true }),
  };
  const tools = await connectorActionsToTools(connector, "acc1");
  const result = await tools[0].execute({});
  assert.equal(result.success, false);
  assert.equal(result.error, "quota exceeded");
});

test("adapter: act throw maps to failed ToolResult", async () => {
  const connector: Connector = {
    ...makeActConnector().connector,
    act: async () => {
      throw new Error("network down");
    },
  };
  const tools = await connectorActionsToTools(connector, "acc1");
  const result = await tools[0].execute({});
  assert.equal(result.success, false);
  assert.match(result.error ?? "", /network down/);
});

test("adapter: fetch-only connector yields empty array", async () => {
  const { connector } = makeActConnector({
    capabilities: ["fetch"],
    act: undefined,
    listActions: undefined,
  });
  const tools = await connectorActionsToTools(connector, "acc1");
  assert.deepEqual(tools, []);
});

test("adapter: missing paramsSchema falls back to empty object schema", async () => {
  const connector: Connector = {
    ...makeActConnector().connector,
    listActions: async () => [{ action: "ping", description: "no schema" }],
  };
  const tools = await connectorActionsToTools(connector, "acc1");
  assert.equal(tools[0].definition.input_schema.type, "object");
  assert.deepEqual(tools[0].definition.input_schema.properties, {});
});
