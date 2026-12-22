/**
 * channel ↔ route 映射工具
 *
 * 规则（确定性、双向可逆）：
 * - IPC channel:  {domain}:{action}            e.g. ide:ai:completion
 * - HTTP route:   /api/{domain}/{action}       e.g. POST /api/ide/ai/completion
 * - WS topic:     /ws/{domain}/{action}        e.g. /ws/ide/lsp/diagnostics
 *
 * channel 中的 `:` 依次替换为 `/`；
 * action（最后一个 segment）MUST 只允许 [a-z0-9-]，不得再包含 `:`。
 */

const ACTION_RE = /^[a-z0-9-]+$/;

/**
 * 构建 IPC channel: `${domain}:${action}`
 * domain 可含多级（如 "ide:ai"），action 是最后一段。
 */
export function buildChannel(domain: string, action: string): string {
  if (!ACTION_RE.test(action)) {
    throw new Error(
      `Invalid action "${action}": must match [a-z0-9-]+`,
    );
  }
  return `${domain}:${action}`;
}

/**
 * channel -> HTTP route: 将 `:` 替换为 `/`，前缀 `/api/`
 * e.g. "ide:ai:completion" -> "/api/ide/ai/completion"
 */
export function channelToRoute(channel: string): string {
  const segments = channel.split(":");
  const action = segments[segments.length - 1];
  if (!ACTION_RE.test(action)) {
    throw new Error(
      `Invalid action "${action}" in channel "${channel}": must match [a-z0-9-]+`,
    );
  }
  return `/api/${segments.join("/")}`;
}

/**
 * HTTP route -> channel: 将 `/` 替换为 `:`
 * e.g. "/api/ide/ai/completion" -> "ide:ai:completion"
 */
export function routeToChannel(route: string): string {
  const match = route.match(/^\/api\/(.+)$/);
  if (!match) {
    throw new Error(
      `Invalid route "${route}": expected /api/{domain}/{action}`,
    );
  }
  const path = match[1];
  const segments = path.split("/");
  const action = segments[segments.length - 1];
  if (!ACTION_RE.test(action)) {
    throw new Error(
      `Invalid action "${action}" in route "${route}": must match [a-z0-9-]+`,
    );
  }
  return segments.join(":");
}

/**
 * channel -> WS route: 将 `:` 替换为 `/`，前缀 `/ws/`
 * e.g. "ide:lsp:diagnostics" -> "/ws/ide/lsp/diagnostics"
 */
export function channelToWsRoute(channel: string): string {
  const segments = channel.split(":");
  const action = segments[segments.length - 1];
  if (!ACTION_RE.test(action)) {
    throw new Error(
      `Invalid action "${action}" in channel "${channel}": must match [a-z0-9-]+`,
    );
  }
  return `/ws/${segments.join("/")}`;
}

/**
 * stream channel: 在普通 channel 后追加 `:__stream__`
 * e.g. "chat:send" -> "chat:send:__stream__"
 */
export function buildStreamChannel(channel: string): string {
  return `${channel}:__stream__`;
}
