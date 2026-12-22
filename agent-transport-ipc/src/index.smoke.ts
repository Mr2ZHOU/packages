import { createFakeIpcPair, type FakeMessagePortLike } from "./fake-ipc.js";
import { IpcTransportServer, IpcTransportClient } from "./index.js";

// ── invoke 往返 ──
{
  const pair = createFakeIpcPair();
  const server = new IpcTransportServer({
    main: pair.main,
    createPortPair: pair.createPortPair,
    sendPortToRenderer: () => {},
  });
  server.registerInvokeHandler("ide:ai", "completion", async (params) => ({ echoed: params }));
  const client = new IpcTransportClient({
    renderer: pair.renderer,
    onPortReceived: () => {},
  });
  const result = await client.invoke<{ echoed: { prefix: string } }>("ide:ai", "completion", { prefix: "foo" });
  if (!result.ok || result.data.echoed.prefix !== "foo") throw new Error("invoke round-trip failed");

  // 错误信封
  server.registerInvokeHandler("ide:boom", "fail", async () => { throw new Error("boom"); });
  const failed = await client.invoke("ide:boom", "fail", {});
  if (failed.ok || failed.error?.message !== "boom") throw new Error("invoke error envelope failed");
}

// ── subscribe 广播与退订 ──
{
  const pair = createFakeIpcPair();
  const server = new IpcTransportServer({ main: pair.main, createPortPair: pair.createPortPair, sendPortToRenderer: () => {} });
  const client = new IpcTransportClient({ renderer: pair.renderer, onPortReceived: () => {} });

  const received: unknown[] = [];
  const unsubscribe = client.subscribe("ide:lsp:diagnostics", (ev) => received.push(ev));
  server.broadcast("ide", "lsp:diagnostics", { errors: 1 });
  server.broadcast("ide", "lsp:diagnostics", { errors: 2 });
  if (received.length !== 2) throw new Error("subscribe broadcast failed");
  unsubscribe();
  server.broadcast("ide", "lsp:diagnostics", { errors: 3 });
  if (received.length !== 2) throw new Error("unsubscribe failed");
}

// ── stream 五态 + abort ──
{
  const pair = createFakeIpcPair();
  let aborted = false;
  // 桥接：server 的 sendPortToRenderer 直通到 client 的 port 接收
  const portBridge: Array<(channel: string, port: FakeMessagePortLike) => void> = [];
  const server = new IpcTransportServer({
    main: pair.main,
    createPortPair: pair.createPortPair,
    sendPortToRenderer: (channel, _message, port) => {
      portBridge.forEach((h) => h(channel, port));
    },
  });
  server.registerStreamHandler("ide:composer", "execute", async function* (params, signal) {
    for (let i = 0; i < 100; i++) {
      if (signal.aborted) { aborted = true; return; }
      yield { step: i };
      await new Promise((r) => setTimeout(r, 1));
    }
  });

  const client = new IpcTransportClient({
    renderer: pair.renderer,
    onPortReceived: (handler) => portBridge.push(handler),
  });

  const controller = new AbortController();
  const stream = await client.stream<{ step: number }>("ide:composer", "execute", {}, { signal: controller.signal });
  const iterator = stream[Symbol.asyncIterator]();
  const first = await iterator.next();
  if (first.value?.type !== "start") throw new Error("stream start missing");
  const second = await iterator.next();
  if (second.value?.type !== "data") throw new Error("stream data missing");

  // abort
  stream.cancel();
  await new Promise((r) => setTimeout(r, 20));
  if (!aborted) throw new Error("abort did not reach server generator");
}

console.log("ipc-transport smoke passed");

async function waitFor(condition: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}
