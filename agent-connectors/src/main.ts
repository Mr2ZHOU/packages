/**
 * 包入口 — 契约 + 实现（registry / connectors / adapter）。
 */

// ── 契约 ──
export type {
  ConnectorKind,
  ConnectorAccount,
  SyncCursor,
  ConnectorItem,
  ConnectorFetchInput,
  ConnectorFetchResult,
  ConnectorCapability,
  ConnectorActionResult,
  ConnectorActionDescriptor,
  ConnectorActOptions,
  Connector,
  ConnectorEvent,
  ConnectorErrorKind,
  ConnectorError,
  ConnectorAccountState,
  PollScheduler,
} from "./index.js";

// ── 实现 ──
export {
  ConnectorRegistry,
  classifyError,
  type ConnectorRegistryOptions,
  type ConnectOptions,
} from "./registry.js";
export { RssConnector, parseFeed, type RssConnectorOptions } from "./connectors/rss.js";
export {
  GitHubConnector,
  GITHUB_POLL_MIN_MS,
  type GitHubConnectorOptions,
} from "./connectors/github.js";
export { connectorActionsToTools } from "./tool-adapter.js";
