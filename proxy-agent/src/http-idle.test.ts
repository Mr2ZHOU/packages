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
