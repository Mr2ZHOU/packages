import { test } from "node:test";
import { strict as assert } from "node:assert";
import { startRemoteHost } from "./remote-host.js";

test("remote host exposes explicitly registered domains without replacing builtins", async () => {
  const processManager = { killAll: async () => {} } as never;
  await assert.rejects(startRemoteHost({ process: processManager, domains: [{ domain: "process" }] }), /already registered/);
  const host = await startRemoteHost({ process: processManager, domains: [{ domain: "studio-test", invokes: { ping: async () => "pong" } }] }, { port: 0 });
  try {
    const response = await fetch(`http://${host.address}/invoke`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${host.token}` },
      body: JSON.stringify({ requestId: "test", params: { __route: { domain: "studio-test", action: "ping" }, args: {} } }),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { ok: boolean; data: unknown };
    assert.equal(body.ok, true);
    assert.equal(body.data, "pong");
  } finally { await host.shutdown("test complete"); }
});
