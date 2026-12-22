# @zero/agent-transport-ipc

Electron IPC 介质上的 `transport-contract` 三原语（invoke / stream / subscribe）适配器。

## 用法

### Main 进程（server 侧）

```ts
import { IpcTransportServer } from "@zero/agent-transport-ipc";

const server = new IpcTransportServer({
  main: ipcMain,                       // Electron ipcMain（或测试桩）
  createPortPair: () => { /* MessageChannelMain pair */ },
  sendPortToRenderer: (channel, message, port) => {
    event.sender.postMessage(channel, message, [port]);
  },
});

server.registerInvokeHandler("ide:ai", "completion", async (params) => ({ text: "..." }));
server.registerStreamHandler("ide:composer", "execute", async function* (params, signal) {
  for await (const step of plan(params)) {
    if (signal.aborted) return;
    yield step;
  }
});
server.broadcast("ide", "lsp:diagnostics", { errors: [] });
```

### Renderer 进程（client 侧）

```ts
import { IpcTransportClient } from "@zero/agent-transport-ipc";

const client = new IpcTransportClient({
  renderer: ipcRenderer,
  onPortReceived: (handler) => {
    ipcRenderer.on("transport:port", (event) => handler(event.channel, event.ports[0]));
  },
});

const result = await client.invoke("ide:ai", "completion", { prefix });
const stream = await client.stream("ide:composer", "execute", {}, { signal });
for await (const event of stream) { /* start/data/end/error/abort */ }
const unsubscribe = client.subscribe("ide:lsp:diagnostics", (ev) => render(ev.payload));
```

## 流模型

每条 stream 使用独立 MessagePort（`MessageChannelMain` transfer），五态事件
（start / data / end / error / abort）映射为 port 消息序列。取消时客户端先发
`{type:"abort"}` 控制消息再 close port，服务端终止生成器并清理资源。

## 测试

包内含 Node 测试桩（`fake-ipc.ts`），无需 Electron 运行时即可验证全部语义：

```bash
npm --prefix packages/agent-transport-ipc test
```

## Electron 集成注意事项

- `createPortPair` 使用 `new MessageChannelMain()`；`sendPortToRenderer` 使用
  `event.sender.postMessage(channel, message, [port])` transfer 语义。
- Renderer 侧接收 port 需通过 `ipcRenderer.on` 监听专用 channel 并从
  `event.ports` 取出。
- 适配器面向 `fake-ipc.ts` 的最小接口编程；若 Electron API 形状有差异，
  只需调整构造参数的适配闭包。
