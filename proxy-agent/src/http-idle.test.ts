import { test } from "node:test";
import { strict as assert } from "node:assert";
import { request as httpRequest } from "node:http";
import { ProxyAgentServer } from "./index.js";

test("authenticated HTTP workbench traffic refreshes the idle timeout", async () => {
  const server = new ProxyAgentServer({ idleTimeoutMs: 500 }, { onInvoke: async () => "ok" });
  const { address, token } = await server.listen();
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  try {
    for (let index = 0; index < 3; index++) {
      await pause(250);
      const response = await fetch(`http://${address}/invoke`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ requestId: `test-${index}`, params: {} }),
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json() as { ok: boolean }).ok, true);
    }
    assert.notEqual(server.sessionState, "exited");
    await pause(700);
    assert.equal(server.sessionState, "exited");
  } finally { if (server.sessionState !== "exited") await server.shutdown("test complete"); }
});

test("unauthenticated HTTP requests cannot keep the proxy alive", async () => {
  const server = new ProxyAgentServer({ idleTimeoutMs: 500 }, { onInvoke: async () => "ok" });
  const { address } = await server.listen();
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  try {
    await pause(300);
    const response = await fetch(`http://${address}/invoke`, { method: "POST", headers: { authorization: "Bearer invalid" } });
    assert.equal(response.status, 401);
    await pause(300);
    assert.equal(server.sessionState, "exited");
  } finally { if (server.sessionState !== "exited") await server.shutdown("test complete"); }
});

test("HTTP invoke preserves multi-byte UTF-8 text split across chunk boundaries", async () => {
  let received: unknown = null;
  const server = new ProxyAgentServer({ idleTimeoutMs: 5000 }, {
    onInvoke: async (params) => { received = params; return "ok"; },
  });
  const { address, token } = await server.listen();
  const [host, portText] = address.split(":");
  const port = Number(portText);
  const sampleText = "尾斜杠 trim（对齐 CodeKB 惯例），功能开关，非数据缺失；中文多字节边界测试。".repeat(400);
  const payload = Buffer.from(JSON.stringify({ requestId: "utf8-split", params: { text: sampleText } }), "utf8");
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({
        host,
        port,
        path: "/invoke",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(payload.length),
          authorization: `Bearer ${token}`,
        },
      }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      // Force splits inside 3-byte UTF-8 sequences (every 1001 bytes is not a multiple of 3).
      let offset = 0;
      const writeNext = () => {
        if (offset >= payload.length) { req.end(); return; }
        const end = Math.min(payload.length, offset + 1001);
        req.write(payload.subarray(offset, end));
        offset = end;
        setTimeout(writeNext, 1);
      };
      writeNext();
    });
    assert.equal(status, 200);
    assert.equal((received as { text?: string })?.text, sampleText);
    assert.equal((received as { text?: string })?.text?.includes("\uFFFD"), false);
  } finally { if (server.sessionState !== "exited") await server.shutdown("test complete"); }
});

test("aborted HTTP invoke propagates AbortSignal and does not poison dedup cache", async () => {
  let invocations = 0;
  let firstAborted = false;
  let firstStarted!: () => void;
  const startedPromise = new Promise<void>(resolve => { firstStarted = resolve; });
  let firstFinished!: () => void;
  const finishedPromise = new Promise<void>(resolve => { firstFinished = resolve; });

  const server = new ProxyAgentServer({ idleTimeoutMs: 5000 }, {
    onInvoke: async (_params, signal) => {
      invocations++;
      if (invocations === 1) {
        firstStarted();
        return await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => { firstFinished(); resolve("too-late"); }, 5000);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            firstAborted = true;
            firstFinished();
            reject(new Error("aborted"));
          }, { once: true });
        });
      }
      assert.equal(signal?.aborted, false);
      return "retry-ok";
    },
  });
  const { address, token } = await server.listen();
  try {
    const controller = new AbortController();
    const abortedFetch = fetch(`http://${address}/invoke`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ requestId: "abort-retry-id", params: { step: 1 } }),
      signal: controller.signal,
    }).catch(() => null);

    await startedPromise;
    controller.abort();
    await abortedFetch;
    await finishedPromise;
    assert.equal(firstAborted, true);

    // Retry with the exact same requestId MUST re-execute rather than replay an aborted error.
    const retry = await fetch(`http://${address}/invoke`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ requestId: "abort-retry-id", params: { step: 2 } }),
    });
    assert.equal(retry.status, 200);
    const body = await retry.json() as { ok: boolean; data: unknown };
    assert.equal(body.ok, true);
    assert.equal(body.data, "retry-ok");
    assert.equal(invocations, 2);

    // Normal completed request is cached in the 30s dedup window.
    const replay = await fetch(`http://${address}/invoke`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ requestId: "abort-retry-id", params: { step: 3 } }),
    });
    assert.equal(replay.status, 200);
    assert.equal((await replay.json() as { data: unknown }).data, "retry-ok");
    assert.equal(invocations, 2);
  } finally { if (server.sessionState !== "exited") await server.shutdown("test complete"); }
});
