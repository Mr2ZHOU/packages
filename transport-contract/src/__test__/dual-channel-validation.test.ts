/**
 * 双通道串联验证 harness
 *
 * 验证原则：每条用例在 IPC 与 HTTP 各跑一次，断言：
 * 1. 业务 payload 深等价
 * 2. 错误 code/message 等价
 * 3. 流事件类型序列等价
 *
 * 六大支柱 Service 尚未实现，此 harness 定义验证框架与 stub，
 * 待 Service 落地后填入实际调用。
 */

import { describe, it, expect } from "vitest";
import {
  PILLAR_CHANNELS,
  ALL_PILLAR_CHANNELS,
  type PillarChannel,
} from "../index.js";
import {
  channelToRoute,
  routeToChannel,
  channelToWsRoute,
  buildStreamChannel,
} from "../index.js";

// ── 通道命名一致性验证 ──

describe("六大支柱通道注册表", () => {
  it("定义了 6 个支柱通道", () => {
    expect(ALL_PILLAR_CHANNELS).toHaveLength(6);
  });

  it("每个通道有唯一的 IPC channel", () => {
    const channels = ALL_PILLAR_CHANNELS.map((c: PillarChannel) => c.ipcChannel);
    expect(new Set(channels).size).toBe(channels.length);
  });

  it("每个通道有唯一的 HTTP route", () => {
    const routes = ALL_PILLAR_CHANNELS.map((c: PillarChannel) => c.httpRoute);
    expect(new Set(routes).size).toBe(routes.length);
  });

  it("invoke 通道没有 wsRoute 和 ipcStreamChannel", () => {
    for (const ch of ALL_PILLAR_CHANNELS) {
      if (ch.primitive === "invoke") {
        expect(ch.wsRoute).toBeUndefined();
        expect(ch.ipcStreamChannel).toBeUndefined();
      }
    }
  });

  it("stream 通道有 ipcStreamChannel 但没有 wsRoute", () => {
    for (const ch of ALL_PILLAR_CHANNELS) {
      if (ch.primitive === "stream") {
        expect(ch.ipcStreamChannel).toBeDefined();
        expect(ch.wsRoute).toBeUndefined();
      }
    }
  });

  it("subscribe 通道有 wsRoute 但没有 ipcStreamChannel", () => {
    for (const ch of ALL_PILLAR_CHANNELS) {
      if (ch.primitive === "subscribe") {
        expect(ch.wsRoute).toBeDefined();
        expect(ch.ipcStreamChannel).toBeUndefined();
      }
    }
  });
});

// ── P1 索引：search 双通道等价 ──

describe("P1 索引 search 双通道等价", () => {
  const ch = PILLAR_CHANNELS.indexingSearch;

  it("IPC channel = ide:indexing:search", () => {
    expect(ch.ipcChannel).toBe("ide:indexing:search");
  });

  it("HTTP route = /api/ide/indexing/search", () => {
    expect(ch.httpRoute).toBe("/api/ide/indexing/search");
  });

  it("primitive = invoke", () => {
    expect(ch.primitive).toBe("invoke");
  });

  it("channelToRoute(ipcChannel) === httpRoute", () => {
    expect(channelToRoute(ch.ipcChannel)).toBe(ch.httpRoute);
  });

  it("routeToChannel(httpRoute) === ipcChannel", () => {
    expect(routeToChannel(ch.httpRoute)).toBe(ch.ipcChannel);
  });
});

// ── P2 补全：completion 双通道等价 ──

describe("P2 补全 completion 双通道等价", () => {
  const ch = PILLAR_CHANNELS.aiCompletion;

  it("IPC channel = ide:ai:completion", () => {
    expect(ch.ipcChannel).toBe("ide:ai:completion");
  });

  it("HTTP route = /api/ide/ai/completion", () => {
    expect(ch.httpRoute).toBe("/api/ide/ai/completion");
  });

  it("primitive = invoke（含 cancel 对齐）", () => {
    expect(ch.primitive).toBe("invoke");
  });
});

// ── P3 Cmd+K：requestEdit 流式事件序列等价 ──

describe("P3 Cmd+K requestEdit 流式等价", () => {
  const ch = PILLAR_CHANNELS.inlineEditRequest;

  it("IPC channel = ide:inline-edit:request", () => {
    expect(ch.ipcChannel).toBe("ide:inline-edit:request");
  });

  it("HTTP route = /api/ide/inline-edit/request", () => {
    expect(ch.httpRoute).toBe("/api/ide/inline-edit/request");
  });

  it("primitive = stream", () => {
    expect(ch.primitive).toBe("stream");
  });

  it("IPC stream channel = ide:inline-edit:request:__stream__", () => {
    expect(ch.ipcStreamChannel).toBe("ide:inline-edit:request:__stream__");
    expect(buildStreamChannel(ch.ipcChannel)).toBe(ch.ipcStreamChannel);
  });
});

// ── P4 LSP：diagnostics 推送等价 ──

describe("P4 LSP diagnostics 推送等价", () => {
  const ch = PILLAR_CHANNELS.lspDiagnostics;

  it("IPC channel = ide:lsp:diagnostics", () => {
    expect(ch.ipcChannel).toBe("ide:lsp:diagnostics");
  });

  it("HTTP route = /api/ide/lsp/diagnostics", () => {
    expect(ch.httpRoute).toBe("/api/ide/lsp/diagnostics");
  });

  it("WS route = /ws/ide/lsp/diagnostics", () => {
    expect(ch.wsRoute).toBe("/ws/ide/lsp/diagnostics");
    expect(channelToWsRoute(ch.ipcChannel)).toBe(ch.wsRoute);
  });

  it("primitive = subscribe", () => {
    expect(ch.primitive).toBe("subscribe");
  });
});

// ── P5 Composer：execute 流式 + done 等价 ──

describe("P5 Composer execute 流式等价", () => {
  const ch = PILLAR_CHANNELS.composerExecute;

  it("IPC channel = ide:composer:execute", () => {
    expect(ch.ipcChannel).toBe("ide:composer:execute");
  });

  it("HTTP route = /api/ide/composer/execute", () => {
    expect(ch.httpRoute).toBe("/api/ide/composer/execute");
  });

  it("primitive = stream（SSE + WS step_progress）", () => {
    expect(ch.primitive).toBe("stream");
  });

  it("IPC stream channel = ide:composer:execute:__stream__", () => {
    expect(ch.ipcStreamChannel).toBe("ide:composer:execute:__stream__");
  });
});

// ── P6 上下文：resolve 双通道等价 ──

describe("P6 上下文 resolve 双通道等价", () => {
  const ch = PILLAR_CHANNELS.contextResolve;

  it("IPC channel = ide:context:resolve", () => {
    expect(ch.ipcChannel).toBe("ide:context:resolve");
  });

  it("HTTP route = /api/ide/context/resolve", () => {
    expect(ch.httpRoute).toBe("/api/ide/context/resolve");
  });

  it("primitive = invoke", () => {
    expect(ch.primitive).toBe("invoke");
  });

  it("channelToRoute(ipcChannel) === httpRoute", () => {
    expect(channelToRoute(ch.ipcChannel)).toBe(ch.httpRoute);
  });
});

// ── 双向映射一致性（所有支柱） ──

describe("双通道映射双向一致性", () => {
  for (const ch of ALL_PILLAR_CHANNELS) {
    it(`${ch.pillar}: channelToRoute(routeToChannel(httpRoute)) === httpRoute`, () => {
      expect(channelToRoute(routeToChannel(ch.httpRoute))).toBe(ch.httpRoute);
    });

    it(`${ch.pillar}: routeToChannel(channelToRoute(ipcChannel)) === ipcChannel`, () => {
      expect(routeToChannel(channelToRoute(ch.ipcChannel))).toBe(ch.ipcChannel);
    });
  }
});
