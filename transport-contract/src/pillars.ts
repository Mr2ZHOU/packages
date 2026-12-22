/**
 * @deprecated IDE channel registry 已迁移到 `products/ide-contract`。
 * 六大支柱接口通道注册表
 * 定义每个支柱接口的 domain / action / 原语类型，
 * 以及对应的 IPC channel 和 HTTP route。
 *
 * 当支柱 Service 实现时，直接引用此注册表注册路由，
 * 确保 IPC 与 HTTP 双通道命名一致。
 */

import { buildChannel, channelToRoute, channelToWsRoute } from "./mapping.js";

export type Primitive = "invoke" | "stream" | "subscribe";

export interface PillarChannel {
  pillar: string;
  domain: string;
  action: string;
  primitive: Primitive;
  /** IPC channel: {domain}:{action} */
  ipcChannel: string;
  /** HTTP route: /api/{domain}/{action} */
  httpRoute: string;
  /** WS route (subscribe only): /ws/{domain}/{action} */
  wsRoute?: string;
  /** IPC stream channel (stream only): {channel}:__stream__ */
  ipcStreamChannel?: string;
}

function defineChannel(
  pillar: string,
  domain: string,
  action: string,
  primitive: Primitive,
): PillarChannel {
  const channel = buildChannel(domain, action);
  const result: PillarChannel = {
    pillar,
    domain,
    action,
    primitive,
    ipcChannel: channel,
    httpRoute: channelToRoute(channel),
  };
  if (primitive === "subscribe") {
    result.wsRoute = channelToWsRoute(channel);
  }
  if (primitive === "stream") {
    result.ipcStreamChannel = `${channel}:__stream__`;
  }
  return result;
}

// ── 六大支柱通道定义 ──

export const PILLAR_CHANNELS = {
  // P1 索引：搜索
  indexingSearch: defineChannel("P1-索引", "ide:indexing", "search", "invoke"),

  // P2 补全：行内补全
  aiCompletion: defineChannel("P2-补全", "ide:ai", "completion", "invoke"),

  // P3 Cmd+K：内联编辑请求
  inlineEditRequest: defineChannel("P3-Cmd+K", "ide:inline-edit", "request", "stream"),

  // P4 LSP：诊断推送
  lspDiagnostics: defineChannel("P4-LSP", "ide:lsp", "diagnostics", "subscribe"),

  // P5 Composer：多文件代理执行
  composerExecute: defineChannel("P5-Composer", "ide:composer", "execute", "stream"),

  // P6 上下文：@-mention 解析
  contextResolve: defineChannel("P6-上下文", "ide:context", "resolve", "invoke"),
} as const;

// ── 便捷访问 ──

export const ALL_PILLAR_CHANNELS: PillarChannel[] = Object.values(PILLAR_CHANNELS);

/**
 * 按支柱名称获取通道定义
 */
export function getPillarChannel(name: keyof typeof PILLAR_CHANNELS): PillarChannel {
  return PILLAR_CHANNELS[name];
}
