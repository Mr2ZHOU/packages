/**
 * url-guard smoke tests (no network for blocked cases)
 * Run: npx tsx packages/agent-tools/src/shared/url-guard.smoke.ts
 */
import {
  UrlGuardError,
  parseAllowedUrl,
  assertNavigableUrl,
  assertSafeUrl,
  fetchWithSafeUrl,
} from "./url-guard.js";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

async function expectBlocked(fn: () => unknown | Promise<unknown>, label: string): Promise<void> {
  try {
    await fn();
    throw new Error(`${label}: expected UrlGuardError`);
  } catch (e) {
    assert(e instanceof UrlGuardError, `${label}: wrong error type ${e}`);
  }
}

async function testParseBlocked(): Promise<void> {
  await expectBlocked(() => parseAllowedUrl("http://127.0.0.1/"), "127.0.0.1");
  await expectBlocked(() => parseAllowedUrl("http://169.254.169.254/latest/meta-data"), "metadata");
  await expectBlocked(() => parseAllowedUrl("file:///etc/passwd"), "file scheme");
  await expectBlocked(() => parseAllowedUrl("http://localhost/"), "localhost");
  await expectBlocked(() => parseAllowedUrl("http://192.168.1.1/"), "private");
  await expectBlocked(() => parseAllowedUrl("http://[::1]/"), "IPv6 loopback");
  await expectBlocked(() => parseAllowedUrl("http://[fd00::1]/"), "IPv6 private");
  await expectBlocked(() => parseAllowedUrl("http://[fe90::1]/"), "IPv6 link-local");
  await expectBlocked(() => parseAllowedUrl("http://[::ffff:127.0.0.1]/"), "IPv4 mapped loopback");
  await expectBlocked(() => parseAllowedUrl("http://[::ffff:169.254.169.254]/", { allowPrivate: true }), "IPv4 mapped metadata");
  assert(parseAllowedUrl("https://[2606:4700:4700::1111]/").protocol === "https:", "public IPv6 allowed");
}

async function testDnsFailure(): Promise<void> {
  await expectBlocked(() => assertSafeUrl("https://zero-dns-failure.invalid/"), "unresolvable hostname");
}

async function testNavigableAllowsPrivate(): Promise<void> {
  const lan = await assertNavigableUrl("http://192.168.10.1:8088/swo/");
  assert(lan.hostname === "192.168.10.1", "LAN hostname");
  const local = await assertNavigableUrl("http://127.0.0.1:3000/");
  assert(local.hostname === "127.0.0.1", "loopback hostname");
  const namedLocal = parseAllowedUrl("http://localhost/", { allowPrivate: true });
  assert(namedLocal.hostname === "localhost", "localhost allowed when private ok");
  await expectBlocked(
    () => assertNavigableUrl("http://169.254.169.254/latest/meta-data"),
    "navigable still blocks metadata",
  );
  const localFile = await assertNavigableUrl("file:///E:/core/zero/fixtures/browser-agent-quiz-form.html");
  assert(localFile.protocol === "file:", "navigable allows local file://");
  const unixFile = await assertNavigableUrl("file:///tmp/quiz.html");
  assert(unixFile.pathname.includes("quiz.html"), "navigable allows unix file path");
  await expectBlocked(
    () => assertNavigableUrl("file://fileserver/share/secret.txt"),
    "navigable blocks UNC file://",
  );
}

async function testRedirectToPrivate(): Promise<void> {
  let calls = 0;
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls++;
    if (calls === 1) {
      assert(url.includes("example.com"), "first hop public");
      return new Response("", {
        status: 302,
        headers: { location: "http://127.0.0.1/secret" },
      });
    }
    return new Response("ok", { status: 200 });
  };

  await expectBlocked(
    () => fetchWithSafeUrl("https://example.com/start", {}, { fetchImpl: fetchImpl as typeof fetch }),
    "redirect to 127.0.0.1",
  );
}

async function testPublicUrlParse(): Promise<void> {
  const u = parseAllowedUrl("https://www.zhihu.com/question/123");
  assert(u.hostname === "www.zhihu.com", "zhihu hostname");
}

async function main(): Promise<void> {
  await testParseBlocked();
  await testDnsFailure();
  await testNavigableAllowsPrivate();
  await testRedirectToPrivate();
  await testPublicUrlParse();
  console.log("url-guard smoke: all passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
