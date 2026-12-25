/**
 * @zero/agent-tools —— 通用工具集合 + Provider 抽象层。
 *
 * 接口/工厂/实现分离（abstraction-and-modularity）：
 * - `ToolProvider` 接口在 `provider.ts`；
 * - 每个 provider 单独一个文件 `providers/{builtin,cli}.ts`；
 * - `ProviderRegistry`（`registry.ts`）按注册顺序选择 provider。
 *
 * 新增 provider = 写一个文件 + 在调用方 `registry.register(new XxProvider())` 一行。
 *
 * 包内**不**读项目 config / process.env：所有外部凭据（github token / searxng url
 * 等）通过工厂参数注入。Zero 业务专属（vault / comfyui 等）的 provider 留在
 * `src/` 端实现，由那里 register 进同一个 registry。
 */
export * from "./provider.js";
export { ProviderRegistry } from "./registry.js";
export { BuiltinProvider, type BuiltinProviderOptions } from "./providers/builtin.js";
export { CliProvider, renderArgsTemplate, type CliToolDef } from "./providers/cli.js";

export { createFileTools } from "./tools/file.js";
export {
  createArchiveTools,
  createArchiveListTool,
  createArchiveReadTool,
  createLogQueryTool,
  type CreateArchiveToolsOptions,
} from "./tools/archive.js";
export {
  listArchiveEntries,
  readArchiveEntry,
  visitZipEntries,
  streamByteStreamLines,
  isSafeArchiveEntryName,
  isZipPath,
  isGzipPath,
  detectTextEncoding,
  decodeTextBuffer,
  DEFAULT_ARCHIVE_MAX_ENTRIES,
  DEFAULT_ARCHIVE_PAGE_MAX_BYTES,
  DEFAULT_ARCHIVE_SCAN_MAX_BYTES,
  HARD_ARCHIVE_SCAN_MAX_BYTES,
  type ArchiveEncoding,
  type ArchiveEntryInfo,
  type ArchiveListOptions,
  type ArchiveListResult,
  type ArchiveReadOptions,
  type ArchiveReadResult,
} from "./archive-ops.js";
export {
  queryLogs,
  compileSafeRegex,
  compileSimpleGlob,
  extractLineTimestamp,
  type LogQueryTimeRange,
  type LogQueryOptions,
  type LogQueryMatch,
  type LogQueryGroupSummary,
  type LogQuerySourceSummary,
  type LogQueryResult,
} from "./log-query.js";
export { createShellTool, buildWindowsPythonFailureHint } from "./tools/shell.js";
export { createSearchTools } from "./tools/search.js";
export { TodoStore, createTodoTools, resetTodos, getTodos, setTodosChangeListener } from "./tools/todo.js";
export type { TodoItem, TodoStatus } from "./tools/todo.js";
export { createGitHubSearchTool, resetGitHubOctokit } from "./tools/github.js";
export {
  createWebSearchTool,
  executeWebSearch,
  type CreateWebSearchToolOptions,
  type WebSearchHit,
} from "./tools/web.js";
export { runWebSearch } from "./tools/web-search-engine.js";
export {
  createReadReferenceTool,
  type SkillReader,
} from "./tools/reference.js";
export {
  createBrowserReadTool,
  createBrowserReadToolFactory,
  type CreateBrowserReadToolOptions,
} from "./tools/browser-read.js";
export {
  createBrowserTabsTool,
  createBrowserNavigateTool,
  createBrowserEvalTool,
  createBrowserActTool,
  createBrowserScreenshotTool,
  createBrowserSnapshotTool,
  createBrowserDiagnosticsTool,
} from "./tools/browser-automation.js";
export {
  createBrowserRunBatchTool,
  createBrowserRunBatchToolFactory,
  type BrowserBatchStep,
} from "./tools/browser-batch.js";
export {
  FetchBrowserService,
  createFetchBrowserService,
  extractReadableFromHtml,
  type FetchBrowserServiceOptions,
} from "./browser/fetch-backend.js";
export {
  classifyLoginWall,
  extractDomain,
  isBrowserLoadErrorPage,
  isKnownLoginWallHost,
  resolveInteractiveLoginUrl,
  htmlHasTwitterTimeline,
  htmlHasTwitterLoginSurface,
  type LoginHeuristicInput,
  type LoginHeuristicResult,
} from "./browser/login-heuristic.js";
export {
  assertSafeUrl,
  assertNavigableUrl,
  parseNavigableFileUrl,
  parseAllowedUrl,
  fetchWithSafeUrl,
  UrlGuardError,
  DnsResolveError,
  type SafeFetchOptions,
  type ParseUrlOptions,
} from "./shared/url-guard.js";
export type {
  BrowserReadResult,
  BrowserReadContext,
  BrowserDomainEntry,
  BridgeReadResponse,
  BrowserService,
  BrowserTabInfo,
  BrowserTabKind,
  BrowserActAction,
  BrowserOpResult,
  BrowserSnapshotElement,
  BrowserSnapshotResult,
  BrowserConsoleEntry,
  BrowserNetworkErrorEntry,
  BrowserDiagnosticsOptions,
  BrowserDiagnosticsResult,
} from "./browser/types.js";
export {
  BROWSER_TEXT_MAX_BYTES,
  BROWSER_EVAL_MAX_BYTES,
  truncateBrowserText,
  truncateJsonValue,
} from "./browser/types.js";
export { FIXTURE_PUBLIC_ARTICLE, FIXTURE_LOGIN_WALL, FIXTURE_SHORT_LOGIN } from "./browser/fixtures.js";

export {
  runManagedProcess,
  killAllManagedProcesses,
  combineOutput,
  formatProgressFooter,
  type RunManagedProcessOptions,
  type ManagedProcessResult,
} from "./shared/run-process.js";

export {
  getPlatform,
  resolveRuntime,
  invalidatePlatformCache,
  normalizePath,
  translatePath,
  type PlatformContext,
  type ZeroRuntime,
} from "./platform.js";

export {
  getShellExecutor,
  resolveShellKind,
  bashShellExecutor,
  powershellShellExecutor,
  killAllShellProcesses,
  type ShellExecutor,
  type ShellKind,
  type ExecResult,
} from "./shell/index.js";

export {
  RemoteShellExecutor,
  type RemoteShellExecutorOptions,
} from "./remote/remote-shell.js";
export {
  RemoteFileOpsImpl,
  createRemoteFileOps,
} from "./remote/remote-file-ops.js";
export {
  RemoteSearchOpsImpl,
  createRemoteSearchOps,
} from "./remote/remote-search.js";
export type {
  RemoteEnvironment,
  RemoteEnvironmentProvider,
  RemoteFileOps,
  RemoteSearchOps,
  RemoteSearchGrepResult,
  RemoteSearchGlobResult,
  RemoteShellResolver,
  RemoteProject,
  RemoteProjectRef,
} from "./remote/types.js";

export {
  shellDescription,
  shouldAttachExplorationHint,
  explorationFailureHint,
  isExplorationShapedCommand,
  setShellRoutingPrefixes,
  isReadCommand,
  READ_PREFIX,
} from "./tools/shell-routing.js";

export { resolveRipgrepBinary, getCachedRipgrepPath } from "./shared/ripgrep-resolve.js";

// --- Phase 2/3: configurable + observability ---

// 旧 logger/metrics 已收敛至 @zero/agent-observability（agent-observability-impl）。
// 事件注入点：setEventSink(store) 后内部 warn 改 emit log.entry；无 sink 回退 console.warn。
export { setEventSink, logEntry } from "./shared/event-sink.js";

export { cachedResolve, clearDnsCache } from "./shared/dns-cache.js";

export { withRetry, isTransientError, type RetryOptions } from "./shared/retry.js";

export { smartTruncate, type TruncationConfig } from "./shared/token-truncate.js";

export { setSkipDirs, DEFAULT_SKIP_DIRS } from "./shared/search-fallback.js";

export { buildAugmentedPath, type PathAugmentorOptions } from "./shell/path-augmentor.js";
