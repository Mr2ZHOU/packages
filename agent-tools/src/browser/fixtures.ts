/** Mock HTML fixtures for browser_read / login heuristic smoke tests. */

export const FIXTURE_PUBLIC_ARTICLE = `<!DOCTYPE html><html><head><title>公开文章 - 示例</title></head>
<body><article><h1>大模型调研摘要</h1>
<p>${"这是一段足够长的公开正文内容。".repeat(20)}</p></article></body></html>`;

export const FIXTURE_LOGIN_WALL = `<!DOCTYPE html><html><head><title>登录 - 微博</title></head>
<body><form><input type="password" name="password"/><button>登录</button></form></body></html>`;

export const FIXTURE_SHORT_LOGIN = `<!DOCTYPE html><html><head><title>Sign in</title></head>
<body><p>Please log in</p></body></html>`;

/** X/Twitter 未登录：正文极少但 HTML 含登录特征 */
export const FIXTURE_X_EMPTY = `<!DOCTYPE html><html><head><title>X</title></head>
<body><div data-testid="login">Sign in to X</div><p>Join X today</p></body></html>`;

/** X 未登录：大量占位文案但无 timeline */
export const FIXTURE_X_BOILERPLATE = `<!DOCTYPE html><html><head><title>X</title></head>
<body><nav>${"Home Explore Notifications Messages Grok Bookmarks Communities Premium Profile More Post Sign up".repeat(8)}</nav>
<div data-testid="login">Sign in to X to see the latest</div></body></html>`;

/** X 已登录但 SPA 尚未渲染 timeline（仅空壳） */
export const FIXTURE_X_AUTH_SHELL = `<!DOCTYPE html><html><head><title>X</title></head>
<body><div id="react-root"><nav>Home</nav></div></body></html>`;
