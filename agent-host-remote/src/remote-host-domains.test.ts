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

test("remote host threads HTTP AbortSignal through hostInvoke to domain handlers", async () => {
  const processManager = { killAll: async () => {} } as never;
  let calls = 0;
  let observedAbort = false;
  let started!: () => void;
  const startedPromise = new Promise<void>(resolve => { started = resolve; });
  let done!: () => void;
  const donePromise = new Promise<void>(resolve => { done = resolve; });

  const host = await startRemoteHost({
    process: processManager,
    domains: [{
      domain: "studio-test",
      invokes: {
        slow: async (_params, context) => {
          calls++;
          assert.ok(context?.signal, "domain invoke handler must receive RequestContext.signal");
          if (calls === 1) {
            started();
            return await new Promise<string>((resolve, reject) => {
              const timer = setTimeout(() => { done(); resolve("late"); }, 5000);
              context.signal.addEventListener("abort", () => {
                clearTimeout(timer);
                observedAbort = true;
                done();
                reject(new Error("cancelled"));
              }, { once: true });
            });
          }
          return "recovered";
        },
      },
    }],
  }, { port: 0 });

  try {
    const controller = new AbortController();
    const first = fetch(`http://${host.address}/invoke`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${host.token}` },
      body: JSON.stringify({ requestId: "host-abort-1", params: { __route: { domain: "studio-test", action: "slow" }, args: {} } }),
      signal: controller.signal,
    }).catch(() => null);

    await startedPromise;
    controller.abort();
    await first;
    await donePromise;
    assert.equal(observedAbort, true);

    const retry = await fetch(`http://${host.address}/invoke`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${host.token}` },
      body: JSON.stringify({ requestId: "host-abort-1", params: { __route: { domain: "studio-test", action: "slow" }, args: {} } }),
    });
    assert.equal(retry.status, 200);
    const body = await retry.json() as { ok: boolean; data: unknown };
    assert.equal(body.ok, true);
    assert.equal(body.data, "recovered");
    assert.equal(calls, 2);
  } finally { await host.shutdown("test complete"); }
});
