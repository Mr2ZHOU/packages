/**
 * web-search-engine smoke tests (mock fetch, no network)
 * Run: npx tsx packages/agent-tools/src/tools/web-search-engine.smoke.ts
 */
import {
  runWebSearch,
  searchBing,
  searchDuckDuckGo,
  searchGoogleCse,
  searchGoogleHtml,
  searchSearxng,
} from "./web-search-engine.js";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

const DDG_HTML = `
<div class="result">
  <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage">Example Title</a>
  <td class="result-snippet">First snippet text</td>
</div>
<div class="result">
  <a class="result__a" href="https://direct.example.org/doc">Direct Link</a>
  <td class="result-snippet">Second snippet</td>
</div>
`;

const BING_HTML = `<ol><li class="b_algo"><h2><a href="https://www.zhihu.com/question/1">知乎 · 大模型</a></h2><div class="b_caption"><p>Bing 摘要</p></div></li></ol>`;

const GOOGLE_HTML = `
<div class="g">
  <a href="/url?q=https://example.com/page&amp;sa=U"><h3>Google Example</h3></a>
  <div class="VwiC3b">Google snippet text</div>
</div>
<div class="g">
  <a href="https://direct.example.org/doc"><h3>Direct Google Link</h3></a>
</div>
`;

const GOOGLE_BLOCKED_HTML = `<html><body>Our systems have detected unusual traffic from your computer network.</body></html>`;

function mockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init)) as typeof fetch;
}

async function testDuckDuckGoParse(): Promise<void> {
  const fetchImpl = mockFetch((url, init) => {
    assert(url.includes("html.duckduckgo.com/html"), "ddg url");
    assert(init?.method === "POST", "ddg post");
    return new Response(DDG_HTML, { status: 200 });
  });

  const results = await searchDuckDuckGo("typescript", 5, fetchImpl);
  assert(results.length === 2, "ddg result count");
  assert(results[0]!.title === "Example Title", "ddg title");
  assert(results[0]!.url === "https://example.com/page", "ddg redirect decode");
  assert(results[0]!.content.includes("First snippet"), "ddg snippet");
  assert(results[1]!.url === "https://direct.example.org/doc", "ddg direct url");
}

async function testSearxngJson(): Promise<void> {
  const fetchImpl = mockFetch((url) => {
    assert(url.includes("/search?"), "searxng search path");
    assert(url.includes("format=json"), "searxng json format");
    return Response.json({
      results: [
        { title: "SearX Hit", url: "https://searx.local/r/1", content: "meta" },
      ],
    });
  });

  const results = await searchSearxng("http://127.0.0.1:8080/", "query", 3, fetchImpl);
  assert(results.length === 1, "searxng count");
  assert(results[0]!.title === "SearX Hit", "searxng title");
  assert(results[0]!.url === "https://searx.local/r/1", "searxng url");
}

async function testRunWebSearchPrefersSearxng(): Promise<void> {
  let ddgCalled = false;
  const fetchImpl = mockFetch((url) => {
    if (url.includes("127.0.0.1:8080")) {
      return Response.json({
        results: [{ title: "From SearX", url: "https://x.test", content: "c" }],
      });
    }
    ddgCalled = true;
    return new Response(DDG_HTML, { status: 200 });
  });

  const { results, engine } = await runWebSearch("q", 3, {
    searxngUrl: "http://127.0.0.1:8080",
    fetchImpl,
  });
  assert(engine === "searxng", "engine searxng");
  assert(results[0]!.title === "From SearX", "searxng preferred");
  assert(!ddgCalled, "ddg not called when searxng ok");
}

async function testGoogleHtmlParse(): Promise<void> {
  const fetchImpl = mockFetch((url) => {
    assert(url.includes("google.com/search"), "google url");
    return new Response(GOOGLE_HTML, { status: 200 });
  });

  const results = await searchGoogleHtml("typescript", 5, fetchImpl);
  assert(results.length === 2, "google result count");
  assert(results[0]!.title === "Google Example", "google title");
  assert(results[0]!.url === "https://example.com/page", "google redirect decode");
  assert(results[0]!.content.includes("Google snippet"), "google snippet");
  assert(results[1]!.url === "https://direct.example.org/doc", "google direct url");
}

async function testGoogleHtmlBlocked(): Promise<void> {
  const fetchImpl = mockFetch(() => new Response(GOOGLE_BLOCKED_HTML, { status: 200 }));
  let threw = false;
  try {
    await searchGoogleHtml("q", 3, fetchImpl);
  } catch (e) {
    threw = true;
    assert(String(e).includes("blocked"), "google blocked error");
  }
  assert(threw, "google blocked throws");
}

async function testGoogleCseJson(): Promise<void> {
  const fetchImpl = mockFetch((url) => {
    assert(url.includes("googleapis.com/customsearch"), "google cse url");
    assert(url.includes("key=test-key"), "google cse key");
    assert(url.includes("cx=test-cx"), "google cse cx");
    return Response.json({
      items: [{ title: "CSE Hit", link: "https://cse.example/r/1", snippet: "from api" }],
    });
  });

  const results = await searchGoogleCse("test-key", "test-cx", "query", 3, fetchImpl);
  assert(results.length === 1, "google cse count");
  assert(results[0]!.title === "CSE Hit", "google cse title");
  assert(results[0]!.url === "https://cse.example/r/1", "google cse url");
}

async function testRunWebSearchPrefersGoogleCse(): Promise<void> {
  let googleHtmlCalled = false;
  const fetchImpl = mockFetch((url) => {
    if (url.includes("googleapis.com/customsearch")) {
      return Response.json({
        items: [{ title: "From CSE", link: "https://cse.test", snippet: "s" }],
      });
    }
    if (url.includes("google.com/search")) {
      googleHtmlCalled = true;
    }
    return new Response(DDG_HTML, { status: 200 });
  });

  const { results, engine } = await runWebSearch("q", 3, {
    googleCseApiKey: "key",
    googleCseCx: "cx",
    fetchImpl,
  });
  assert(engine === "google_cse", "engine google_cse");
  assert(results[0]!.title === "From CSE", "google cse preferred");
  assert(!googleHtmlCalled, "google html not called when cse ok");
}

async function testRunWebSearchPrefersGoogleHtml(): Promise<void> {
  let ddgCalled = false;
  const fetchImpl = mockFetch((url) => {
    if (url.includes("google.com/search")) {
      return new Response(GOOGLE_HTML, { status: 200 });
    }
    if (url.includes("duckduckgo.com")) {
      ddgCalled = true;
      return new Response(DDG_HTML, { status: 200 });
    }
    throw new Error(`unexpected ${url}`);
  });

  const { results, engine } = await runWebSearch("q", 2, { fetchImpl });
  assert(engine === "google", "engine google html");
  assert(results.length >= 1, "google html results");
  assert(!ddgCalled, "ddg not called when google ok");
}

async function testRunWebSearchFallbackToDdg(): Promise<void> {
  const fetchImpl = mockFetch((url) => {
    if (url.includes("127.0.0.1:8080")) {
      return new Response("error", { status: 503 });
    }
    if (url.includes("google.com/search")) {
      return new Response(GOOGLE_BLOCKED_HTML, { status: 200 });
    }
    return new Response(DDG_HTML, { status: 200 });
  });

  const { results, engine } = await runWebSearch("q", 2, {
    searxngUrl: "http://127.0.0.1:8080",
    fetchImpl,
  });
  assert(engine === "duckduckgo", "fallback engine");
  assert(results.length >= 1, "ddg fallback results");
}

async function testBingParse(): Promise<void> {
  const fetchImpl = mockFetch((url) => {
    assert(url.includes("cn.bing.com"), "bing url");
    return new Response(BING_HTML, { status: 200 });
  });
  const results = await searchBing("test", 3, fetchImpl);
  assert(results.length === 1, "bing count");
  assert(results[0]!.url.includes("zhihu.com"), "bing url");
}

async function testRunWebSearchFallbackToBing(): Promise<void> {
  const fetchImpl = mockFetch((url) => {
    if (url.includes("duckduckgo.com")) throw new Error("connect timeout");
    if (url.includes("google.com/search")) throw new Error("connect timeout");
    if (url.includes("bing.com")) return new Response(BING_HTML, { status: 200 });
    throw new Error(`unexpected ${url}`);
  });
  const { results, engine } = await runWebSearch("q", 2, { fetchImpl });
  assert(engine === "bing", "bing fallback engine");
  assert(results.length >= 1, "bing fallback results");
}

async function testRunWebSearchDefaultGoogle(): Promise<void> {
  const fetchImpl = mockFetch((url) => {
    assert(url.includes("google.com/search"), "default tries google first");
    return new Response(GOOGLE_HTML, { status: 200 });
  });

  const { engine } = await runWebSearch("hello", 1, { fetchImpl });
  assert(engine === "google", "default engine google");
}

const tests = [
  ["DuckDuckGo HTML parse", testDuckDuckGoParse],
  ["SearXNG JSON parse", testSearxngJson],
  ["Google HTML parse", testGoogleHtmlParse],
  ["Google HTML blocked", testGoogleHtmlBlocked],
  ["Google CSE JSON parse", testGoogleCseJson],
  ["Bing HTML parse", testBingParse],
  ["runWebSearch prefers SearXNG", testRunWebSearchPrefersSearxng],
  ["runWebSearch prefers Google CSE", testRunWebSearchPrefersGoogleCse],
  ["runWebSearch prefers Google HTML", testRunWebSearchPrefersGoogleHtml],
  ["runWebSearch falls back to DuckDuckGo", testRunWebSearchFallbackToDdg],
  ["runWebSearch falls back to Bing", testRunWebSearchFallbackToBing],
  ["runWebSearch default Google", testRunWebSearchDefaultGoogle],
] as const;

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log("  ✓", name);
  } catch (e) {
    failed++;
    console.error("  ✗", name, e);
  }
}

if (failed > 0) {
  console.error(`\nweb-search-engine.smoke: ${failed} failed`);
  process.exit(1);
}
console.log("\nweb-search-engine.smoke: all passed");
