/**
 * browser_read + fetch backend smoke (mock fetch, no network)
 * Run: npx tsx packages/agent-tools/src/browser/browser-read.smoke.ts
 */
import { FIXTURE_LOGIN_WALL, FIXTURE_PUBLIC_ARTICLE, FIXTURE_X_EMPTY, FIXTURE_X_BOILERPLATE, FIXTURE_X_AUTH_SHELL } from "./fixtures.js";
import { FetchBrowserService } from "./fetch-backend.js";
import { classifyLoginWall, isBrowserLoadErrorPage } from "./login-heuristic.js";
import { parseAllowedUrl } from "../shared/url-guard.js";
import { DnsResolveError } from "../shared/url-guard.js";

const smokeValidate = async (u: string) => parseAllowedUrl(u);

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

async function testPublicPage(): Promise<void> {
  const svc = new FetchBrowserService({
    validateUrl: smokeValidate,
    fetchImpl: async () =>
      new Response(FIXTURE_PUBLIC_ARTICLE, {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
  });
  const r = await svc.read("https://example.com/article", { canBrowserLogin: true });
  assert(r.success === true, "public success");
  assert(r.engine === "fetch", "engine fetch");
  assert(Boolean(r.text && r.text.includes("大模型")), "text extracted");
}

async function testLoginWallWeb(): Promise<void> {
  const svc = new FetchBrowserService({
    validateUrl: smokeValidate,
    fetchImpl: async () =>
      new Response(FIXTURE_LOGIN_WALL, {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
  });
  const r = await svc.read("https://weibo.com/some", { canBrowserLogin: true });
  assert(r.success === false, "login fail");
  assert(r.code === "login_requires_desktop", "desktop code");
}

async function testAccessDenied(): Promise<void> {
  for (const status of [401, 403, 500]) {
    const svc = new FetchBrowserService({
      validateUrl: smokeValidate,
      fetchImpl: async () => new Response("", { status }),
    });
    const result = await svc.read("https://example.com/private", { canBrowserLogin: false });
    assert(result.success === false, `HTTP ${status} must fail`);
    assert(result.code === (status === 500 ? "load_failed" : "access_denied"), `HTTP ${status} classification`);
  }
}

async function testDnsFailure(): Promise<void> {
  const svc = new FetchBrowserService({ validateUrl: async () => { throw new DnsResolveError("example.invalid"); } });
  const result = await svc.read("https://example.invalid/", { canBrowserLogin: false });
  assert(result.success === false && result.code === "dns_failed", "DNS failure is not an access policy block");
}

async function testHeuristic(): Promise<void> {
  const h = classifyLoginWall({
    url: "https://x.com/login",
    finalUrl: "https://x.com/login",
    title: "Sign in",
    textLength: 10,
    html: FIXTURE_LOGIN_WALL,
  });
  assert(h.needLogin === true, "heuristic login");
}

async function testTwitterEmptyShell(): Promise<void> {
  const svc = new FetchBrowserService({
    validateUrl: smokeValidate,
    fetchImpl: async () =>
      new Response(FIXTURE_X_EMPTY, {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
  });
  const r = await svc.read("https://x.com/someuser/status/1", { canBrowserLogin: true });
  assert(r.success === false, "x.com empty shell should need login");
  assert(r.code === "login_requires_desktop", "x.com desktop code");
}

async function testTwitterBoilerplateShell(): Promise<void> {
  const h = classifyLoginWall({
    url: "https://x.com/home",
    finalUrl: "https://x.com/home",
    title: "X",
    textLength: 600,
    html: FIXTURE_X_BOILERPLATE,
  });
  assert(h.needLogin === true, "x.com boilerplate without timeline should need login");

  const hAuthed = classifyLoginWall({
    url: "https://x.com/home",
    finalUrl: "https://x.com/home",
    title: "X",
    textLength: 30,
    html: FIXTURE_X_AUTH_SHELL,
    sessionAuthenticated: true,
  });
  assert(hAuthed.needLogin === false, "x.com with session cookie should not need login");

  const svc = new FetchBrowserService({
    validateUrl: smokeValidate,
    fetchImpl: async () =>
      new Response(FIXTURE_X_BOILERPLATE, {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
  });
  const r = await svc.read("https://x.com/home", { canBrowserLogin: true });
  assert(r.success === false, "x.com boilerplate fetch should need login");
  assert(r.code === "login_requires_desktop", "x.com boilerplate desktop code");
}

async function testLoadErrorNotLogin(): Promise<void> {
  assert(
    isBrowserLoadErrorPage("chrome-error://chromewebdata/", "无法访问此网站", "") === true,
    "chrome-error is load error",
  );
  const h = classifyLoginWall({
    url: "https://docs.cocos.com/manual",
    finalUrl: "chrome-error://chromewebdata/",
    title: "无法访问此网站",
    textLength: 0,
    html: "<html>ERR_CONNECTION_TIMED_OUT</html>",
  });
  assert(h.needLogin === false, "network error page must not need login");

  const emptyPublic = classifyLoginWall({
    url: "https://docs.cocos.com/manual",
    finalUrl: "https://docs.cocos.com/manual",
    title: "Docs",
    textLength: 5,
    html: "<html><body>ok</body></html>",
  });
  assert(emptyPublic.needLogin === false, "short public page must not need login");
}

async function main(): Promise<void> {
  await testPublicPage();
  await testLoginWallWeb();
  await testAccessDenied();
  await testDnsFailure();
  await testHeuristic();
  await testTwitterEmptyShell();
  await testTwitterBoilerplateShell();
  await testLoadErrorNotLogin();
  console.log("browser-read smoke: all passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
