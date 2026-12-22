/**
 * RSS / GitHub 连接器测试 — 全离线（本地 fixture feed + mock fetch）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { RssConnector, parseFeed } from "./connectors/rss.js";
import { GitHubConnector, GITHUB_POLL_MIN_MS } from "./connectors/github.js";
import type { ConnectorFetchInput } from "./index.js";

// ── RSS fixture ──

const RSS_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>Test Feed</title>
<item>
  <title>First Post</title>
  <link>https://example.com/posts/1</link>
  <guid>post-1</guid>
  <pubDate>Mon, 02 Jan 2026 10:00:00 GMT</pubDate>
  <description><![CDATA[Hello <b>world</b> &amp; welcome]]></description>
</item>
<item>
  <title>Second Post</title>
  <link>https://example.com/posts/2</link>
  <pubDate>Tue, 03 Feb 2026 12:30:00 +0800</pubDate>
  <description>Plain summary</description>
</item>
<item>
  <description>Orphan entry without title and link</description>
</item>
</channel></rss>`;

const ATOM_FIXTURE = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<entry>
  <id>tag:example.com,2026:atom-1</id>
  <title>Atom Entry</title>
  <link href="https://example.com/atom/1" rel="alternate"/>
  <published>2026-03-01T08:00:00Z</published>
  <summary>Atom summary text</summary>
</entry>
</feed>`;

function fetchOf(body: string, status = 200): typeof fetch {
  return (async () => new Response(body, { status })) as typeof fetch;
}

const noCursor: ConnectorFetchInput = { accountId: "default" };

// ── RSS：本地 fixture 拉取 ──

test("rss: fixture fetch returns items with four fields", async () => {
  const conn = new RssConnector({ feedUrl: "http://localhost/feed.xml", fetchImpl: fetchOf(RSS_FIXTURE) });
  const result = await conn.fetch(noCursor);

  assert.equal(result.items.length, 2); // 畸形条目被跳过
  const first = result.items[0];
  assert.equal(first.itemId, "post-1"); // guid 优先
  assert.equal(first.kind, "post");
  assert.equal(first.title, "First Post");
  assert.equal(first.occurredAt, "2026-01-02T10:00:00.000Z"); // 归一化 ISO
  const payload = first.payload as { link: string; summary: string };
  assert.equal(payload.link, "https://example.com/posts/1");
  assert.equal(payload.summary, "Hello <b>world</b> & welcome"); // CDATA + 实体解码

  // 无 guid 条目 → 链接哈希 itemId（16 hex）
  const second = result.items[1];
  assert.match(second.itemId, /^[0-9a-f]{16}$/);
  assert.equal(second.occurredAt, "2026-02-03T04:30:00.000Z"); // +0800 归一化

  // 游标 = 最新条目时间
  assert.equal(result.nextCursor?.cursor, "2026-02-03T04:30:00.000Z");
});

test("rss: atom fixture parses entry with href link", async () => {
  const conn = new RssConnector({ feedUrl: "http://localhost/atom.xml", fetchImpl: fetchOf(ATOM_FIXTURE) });
  const result = await conn.fetch(noCursor);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].itemId, "tag:example.com,2026:atom-1");
  assert.equal(result.items[0].title, "Atom Entry");
  const payload = result.items[0].payload as { link: string };
  assert.equal(payload.link, "https://example.com/atom/1");
});

test("rss: cursor advances only forward", async () => {
  const conn = new RssConnector({ feedUrl: "http://localhost/feed.xml", fetchImpl: fetchOf(RSS_FIXTURE) });
  const r1 = await conn.fetch(noCursor);
  const cursor = r1.nextCursor!;
  // 带游标再拉（feed 未更新）→ 游标不回退
  const r2 = await conn.fetch({ accountId: "default", cursor });
  assert.equal(r2.nextCursor?.cursor, cursor.cursor);
});

test("rss: HTTP error propagates with status", async () => {
  const conn = new RssConnector({ feedUrl: "http://localhost/feed.xml", fetchImpl: fetchOf("oops", 500) });
  await assert.rejects(() => conn.fetch(noCursor), /HTTP 500/);
});

test("rss: malformed entries skipped by parseFeed", () => {
  const entries = parseFeed(RSS_FIXTURE);
  assert.equal(entries.length, 2); // orphan 被跳过
});

test("rss: zero-auth connector rejects OAuth methods", async () => {
  const conn = new RssConnector({ feedUrl: "x", fetchImpl: fetchOf("") });
  await assert.rejects(() => conn.beginAuth(), /no auth/);
  await assert.rejects(() => conn.completeAuth(), /no auth/);
  assert.deepEqual(conn.capabilities, ["fetch"]);
});

// ── GitHub：mock fetch ──

const GH_ISSUES = [
  {
    id: 1001,
    number: 2,
    title: "Bug: crash on start",
    html_url: "https://github.com/o/r/issues/2",
    state: "open",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-05T00:00:00Z",
    body: "stack trace here",
  },
  {
    id: 1002,
    number: 3,
    title: "Feature request",
    html_url: "https://github.com/o/r/pull/3",
    state: "closed",
    created_at: "2026-01-02T00:00:00Z",
    updated_at: "2026-01-06T00:00:00Z",
    pull_request: { html_url: "https://github.com/o/r/pull/3" },
  },
];

test("github: issues incremental sync with since cursor", async () => {
  let capturedUrl = "";
  const fetchImpl = (async (url: string | URL) => {
    capturedUrl = String(url);
    return new Response(JSON.stringify(GH_ISSUES), { status: 200 });
  }) as typeof fetch;

  const conn = new GitHubConnector({ repo: "o/r", token: "gh_pat", fetchImpl });
  const result = await conn.fetch({ accountId: "o/r", cursor: { cursor: "2026-01-01T00:00:00Z", updatedAt: "x" } });

  assert.match(capturedUrl, /repos\/o\/r\/issues/);
  assert.match(capturedUrl, /since=2026-01-01T00%3A00%3A00Z/);

  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].kind, "issue");
  assert.equal(result.items[1].kind, "pull-request"); // PR 即 issue 端点
  const payload = result.items[0].payload as { number: number; state: string; url: string };
  assert.equal(payload.number, 2);
  assert.equal(payload.state, "open");
  assert.equal(result.items[0].occurredAt, "2026-01-05T00:00:00Z");
  // 游标推进到本批最新 updated_at
  assert.equal(result.nextCursor?.cursor, "2026-01-06T00:00:00Z");
});

test("github: 401 surfaces as auth-classifiable error", async () => {
  const fetchImpl = (async () => new Response("Bad credentials", { status: 401 })) as typeof fetch;
  const conn = new GitHubConnector({ repo: "o/r", token: "bad", fetchImpl });
  await assert.rejects(() => conn.fetch({ accountId: "o/r" }), /HTTP 401/);
});

test("github: poll interval clamp floor 60s", () => {
  assert.equal(GitHubConnector.clampInterval(1000), GITHUB_POLL_MIN_MS);
  assert.equal(GitHubConnector.clampInterval(120_000), 120_000);
  assert.equal(GITHUB_POLL_MIN_MS, 60_000);
});

test("github: PAT auth header present when token injected", async () => {
  let capturedHeaders: Record<string, string> | undefined;
  const fetchImpl = (async (_url: string | URL, init?: { headers?: Record<string, string> }) => {
    capturedHeaders = init?.headers;
    return new Response(JSON.stringify([]), { status: 200 });
  }) as typeof fetch;
  const conn = new GitHubConnector({ repo: "o/r", token: "gh_pat", fetchImpl });
  await conn.fetch({ accountId: "o/r" });
  assert.equal(capturedHeaders?.Authorization, "Bearer gh_pat");
});
