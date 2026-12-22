/**
 * GitHub 事件同步连接器 — PAT 认证 fetch-only 连接器（kind "code"）。
 *
 * 与 agent-tools 的 github_search 是两个物种：
 * - github_search：无状态单次查询（保留独立工具，token keyRef tool.github.token）
 * - 本连接器：有账户、有增量游标的事件同步（issues/PR since 增量）
 *
 * - capabilities: ["fetch"]；connectorId "github"
 * - fetch 经 REST API（内置 fetch，不引 Octokit）：/repos/{owner}/{repo}/issues
 *   （GitHub API 中 PR 即 issue，同一端点返回）
 * - PAT 由宿主从 keyRef `tool.github.token` 解析后注入（构造参数）
 * - 轮询间隔 clamp 下限 60s（API 速率防呆：匿名 60 req/h、PAT 5000 req/h）
 * - 游标：ISO 时间戳（issues 的 since 参数语义）
 */

import type {
  Connector,
  ConnectorAccount,
  ConnectorFetchInput,
  ConnectorFetchResult,
  ConnectorItem,
} from "../index.js";

export const GITHUB_POLL_MIN_MS = 60 * 1000;

export interface GitHubConnectorOptions {
  /** 仓库，如 "owner/repo" */
  repo: string;
  /** PAT（宿主从 keyRef tool.github.token 解析后注入；缺省匿名——速率受限） */
  token?: string;
  /** 注入 fetch（测试 mock；缺省全局 fetch） */
  fetchImpl?: typeof fetch;
  /** API base（测试可指向 mock server） */
  apiBase?: string;
}

interface GhIssue {
  id: number;
  number: number;
  title: string;
  html_url: string;
  state: string;
  created_at: string;
  updated_at: string;
  pull_request?: unknown;
  body?: string | null;
}

export class GitHubConnector implements Connector {
  readonly kind = "code" as const;
  readonly connectorId = "github";
  readonly capabilities = ["fetch"] as const;

  private readonly repo: string;
  private readonly token?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBase: string;

  constructor(options: GitHubConnectorOptions) {
    this.repo = options.repo;
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiBase = options.apiBase ?? "https://api.github.com";
  }

  /** 轮询间隔下限 clamp（registry connect 时由宿主调用；本连接器暴露常量） */
  static clampInterval(intervalMs: number): number {
    return Math.max(intervalMs, GITHUB_POLL_MIN_MS);
  }

  async listAccounts(): Promise<ConnectorAccount[]> {
    return [
      {
        accountId: this.repo,
        displayName: `github:${this.repo}`,
        scopes: this.token ? ["repo"] : [],
        connectedAt: new Date(0).toISOString(),
      },
    ];
  }

  // PAT 认证连接器：OAuth dance 不适用
  async beginAuth(): Promise<{ authUrl: string; state: string }> {
    throw new Error("github connector uses PAT (keyRef tool.github.token), not OAuth");
  }

  async completeAuth(): Promise<ConnectorAccount> {
    throw new Error("github connector uses PAT (keyRef tool.github.token), not OAuth");
  }

  async fetch(input: ConnectorFetchInput): Promise<ConnectorFetchResult> {
    const since = input.cursor?.cursor;
    const url = new URL(`${this.apiBase}/repos/${this.repo}/issues`);
    url.searchParams.set("state", "all");
    url.searchParams.set("sort", "updated");
    url.searchParams.set("direction", "desc");
    url.searchParams.set("per_page", String(input.limit ?? 50));
    if (since) url.searchParams.set("since", since);

    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "zero-agent-connector",
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;

    const res = await this.fetchImpl(url.toString(), { headers });
    if (!res.ok) {
      const err = new Error(`github fetch failed: HTTP ${res.status}`);
      (err as Error & { status?: number }).status = res.status;
      throw err;
    }
    const issues = (await res.json()) as GhIssue[];

    const items: ConnectorItem[] = issues.map((it) => ({
      itemId: String(it.id),
      kind: it.pull_request ? "pull-request" : "issue",
      title: it.title,
      payload: {
        number: it.number,
        state: it.state,
        url: it.html_url,
        body: it.body ?? undefined,
      },
      occurredAt: it.updated_at,
    }));

    // 游标：本批最新 updated_at（不依赖排序方向，取 max）
    const latest = issues.reduce<string | undefined>(
      (acc, it) => (!acc || it.updated_at > acc ? it.updated_at : acc),
      undefined,
    );
    const nextCursor = latest ?? since;

    return {
      items,
      nextCursor: nextCursor
        ? { cursor: nextCursor, updatedAt: new Date().toISOString() }
        : undefined,
      hasMore: issues.length >= (input.limit ?? 50),
    };
  }
}
