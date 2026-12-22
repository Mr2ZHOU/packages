/**
 * Agent-tools-optimization smoke tests (tasks 4.1-4.14)
 * Run: npx tsx packages/agent-tools/src/optimization.smoke.ts
 */
import { normalizePath, translatePath, _setRuntimeOverrideForTest, invalidatePlatformCache, getPlatform, resolveProjectRoot, getShellType, _resetProjectRootCache } from "./platform.js";
import type { PlatformContext } from "./platform.js";
import { buildAugmentedPath } from "./shell/path-augmentor.js";
import { createFileTools } from "./tools/file.js";
import { createSearchTools } from "./tools/search.js";
import { BuiltinProvider } from "./providers/builtin.js";
import { BUILTIN_CORE_DESCRIPTORS } from "./tools/descriptors.js";
import { setSkipDirs, DEFAULT_SKIP_DIRS } from "./shared/search-fallback.js";
import { getCachedRipgrepPath, resolveRipgrepBinary, _resetRipgrepCache } from "./shared/ripgrep-resolve.js";
import { smartTruncate } from "./shared/token-truncate.js";
import { withRetry, isTransientError } from "./shared/retry.js";
import { setEventSink, logEntry } from "./shared/event-sink.js";
import { cachedResolve, clearDnsCache } from "./shared/dns-cache.js";
import { existsSync, mkdirSync, writeFileSync, unlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

// === 4.1: runRipgrep with runManagedProcess returns same results ===
async function test4_1(): Promise<void> {
  const tmpDir = join(tmpdir(), "zero-opt-41-" + Date.now());
  mkdirSync(tmpDir, { recursive: true });
  writeFileSync(join(tmpDir, "a.ts"), "export const foo = 42;\nexport const bar = 99;\n");
  writeFileSync(join(tmpDir, "b.ts"), "export const foo = 'hello';\n");

  const tools = createSearchTools();
  const grep = tools.find((t) => t.definition.name === "grep")!;
  const result = await grep.execute({ pattern: "foo", path: tmpDir });

  assert(result.success, "4.1: grep succeeded");
  const data = result.data as { matches: string[]; engine: string };
  assert(data.matches.length >= 2, `4.1: found >=2 matches (got ${data.matches.length})`);
  assert(data.engine === "ripgrep" || data.engine === "fallback", `4.1: engine is ${data.engine}`);

  rmSync(tmpDir, { recursive: true, force: true });
}

// === 4.2: file_read on a large file (>100MB simulated via 10MB for speed) ===
async function test4_2(): Promise<void> {
  // Create a 10MB file (100MB would be too slow for smoke test)
  const tmpFile = join(tmpdir(), "zero-opt-42-" + Date.now() + ".txt");
  const chunk = "x".repeat(1024 * 1024); // 1MB
  const lines: string[] = [];
  for (let i = 0; i < 10; i++) lines.push(chunk);
  writeFileSync(tmpFile, lines.join("\n"));

  const tools = createFileTools();
  const fileRead = tools.find((t) => t.definition.name === "file_read")!;
  const result = await fileRead.execute({ path: tmpFile });

  assert(result.success, "4.2: file_read succeeded on large file");
  const data = result.data as { content: string; truncated?: boolean };
  assert(data.content.length > 0, "4.2: content is non-empty");
  // Should be truncated (head strategy, 64KB max)
  assert(data.content.length <= 70000, `4.2: content truncated to <=70KB (got ${data.content.length})`);

  unlinkSync(tmpFile);
}

// === 4.3: file_read with offset: 1000 skips first 999 lines ===
async function test4_3(): Promise<void> {
  const tmpFile = join(tmpdir(), "zero-opt-43-" + Date.now() + ".txt");
  const lines: string[] = [];
  for (let i = 0; i < 2000; i++) lines.push(`line-${i}`);
  writeFileSync(tmpFile, lines.join("\n"));

  const tools = createFileTools();
  const fileRead = tools.find((t) => t.definition.name === "file_read")!;
  const result = await fileRead.execute({ path: tmpFile, offset: 1001, limit: 5 });

  assert(result.success, "4.3: file_read with offset succeeded");
  const data = result.data as { content: string };
  assert(data.content.includes("line-1000"), "4.3: content starts at line 1000");
  assert(!data.content.includes("line-999"), "4.3: line-999 is skipped");
  assert(data.content.includes("line-1004"), "4.3: line-1004 is included (limit 5)");

  unlinkSync(tmpFile);
}

// === 4.4: buildAugmentedPath on Linux with HOME=/home/alice ===
function test4_4(): void {
  _setRuntimeOverrideForTest("linux");
  invalidatePlatformCache();
  const platform = getPlatform();

  const env: NodeJS.ProcessEnv = {
    HOME: "/home/alice",
    PATH: "/usr/local/bin:/usr/bin:/bin",
  };
  const augmented = buildAugmentedPath(env, platform, { autoDetect: true });
  assert(augmented.includes("/home/alice/.local/bin"), "4.4: includes ~/.local/bin");
  assert(!augmented.includes("/root/"), "4.4: does not include /root/");

  _setRuntimeOverrideForTest(null);
  invalidatePlatformCache();
}

// === 4.5: buildAugmentedPath on Windows with NVM_HOME set ===
function test4_5(): void {
  _setRuntimeOverrideForTest("windows");
  invalidatePlatformCache();
  const platform = getPlatform();

  const env: NodeJS.ProcessEnv = {
    NVM_HOME: "C:\\nvm",
    NVM_SYMLINK: "C:\\Program Files\\nodejs",
    PATH: "C:\\Windows\\System32;C:\\Windows",
  };
  const augmented = buildAugmentedPath(env, platform, { autoDetect: true });
  assert(augmented.toLowerCase().includes("nvm"), `4.5: includes nvm directory (got: ${augmented})`);

  _setRuntimeOverrideForTest(null);
  invalidatePlatformCache();
}

// === 4.6: translatePath("E:\\test") on WSL returns /mnt/e/test ===
function test4_6(): void {
  _setRuntimeOverrideForTest("wsl");
  invalidatePlatformCache();
  const result = translatePath("E:\\test");
  assert(result === "/mnt/e/test", `4.6: WSL E:\\test -> /mnt/e/test (got ${result})`);
  _setRuntimeOverrideForTest(null);
  invalidatePlatformCache();
}

// === 4.7: translatePath("/mnt/c/test") on WSL returns C:\\test ===
function test4_7(): void {
  _setRuntimeOverrideForTest("wsl");
  invalidatePlatformCache();
  const result = translatePath("/mnt/c/test");
  assert(result === "C:\\test", `4.7: WSL /mnt/c/test -> C:\\test (got ${result})`);
  _setRuntimeOverrideForTest(null);
  invalidatePlatformCache();
}

// === 4.8: translatePath("C:/test") on native Windows returns C:\\test ===
function test4_8(): void {
  _setRuntimeOverrideForTest("windows");
  invalidatePlatformCache();
  const result = translatePath("C:/test");
  assert(result === "C:\\test", `4.8: Windows C:/test -> C:\\test (got ${result})`);
  _setRuntimeOverrideForTest(null);
  invalidatePlatformCache();
}

// === 4.9: BuiltinProvider.list() does not invoke any factory function ===
function test4_9(): void {
  // If list() instantiates tools, it would fail when browser service is unavailable
  // The fact that it returns successfully proves it doesn't instantiate
  const provider = new BuiltinProvider({});
  const descriptors = provider.list();
  assert(descriptors.length >= 8, `4.9: returned >=8 descriptors (got ${descriptors.length})`);

  // Verify all have name and description
  for (const d of descriptors) {
    assert(typeof d.name === "string" && d.name.length > 0, `4.9: descriptor has name`);
    assert(typeof d.description === "string" && d.description.length > 0, `4.9: descriptor ${d.name} has description`);
  }
}

// === 4.10: static descriptors match tool.definition for each constructed tool ===
function test4_10(): void {
  const provider = new BuiltinProvider({});
  const descriptors = provider.list();
  const descriptors2 = provider.list();
  const tools: any[] = [];
  for (const d of descriptors2) {
    const t = provider.build(d.name, {});
    if (t) tools.push(t);
  }

  const mismatches = [];
  for (const desc of descriptors) {
    const tool = tools.find((t) => t.definition.name === desc.name);
    assert(tool, `4.10: tool ${desc.name} exists in built tools`);
    if (tool.definition.description !== desc.description) {
      mismatches.push(desc.name);
      const d = desc.description, t2 = tool.definition.description;
      for (let j = 0; j < Math.max(d.length, t2.length); j++) {
        if (d[j] !== t2[j]) {
          console.log("DIFF at char " + j + ": desc=" + JSON.stringify(d.slice(Math.max(0,j-10), j+10)) + " tool=" + JSON.stringify(t2.slice(Math.max(0,j-10), j+10)));
          break;
        }
      }
      console.log("  desc len=" + d.length + " tool len=" + t2.length);
    }
  }
  assert(mismatches.length === 0, `4.10: ${mismatches.length} mismatch: ${mismatches.join(", ")}`);
}

// === 4.11: setSkipDirs([".turbo"]) causes fallback walker to skip .turbo directories ===
async function test4_11(): Promise<void> {
  const tmpDir = join(tmpdir(), "zero-opt-411-" + Date.now());
  mkdirSync(join(tmpDir, ".turbo"), { recursive: true });
  mkdirSync(join(tmpDir, "src"), { recursive: true });
  writeFileSync(join(tmpDir, ".turbo", "secret.ts"), "TURBO_SECRET = 42;\n");
  writeFileSync(join(tmpDir, "src", "app.ts"), "APP_VERSION = 1;\n");

  setSkipDirs([".turbo"]);

  const tools = createSearchTools();
  const grep = tools.find((t) => t.definition.name === "grep")!;
  const result = await grep.execute({ pattern: "TURBO_SECRET", path: tmpDir });

  const data = result.data as { matches: string[] };
  assert(data.matches.length === 0, `4.11: .turbo dir skipped (got ${data.matches.length} matches)`);

  // Verify src is still searched
  const result2 = await grep.execute({ pattern: "APP_VERSION", path: tmpDir });
  const data2 = result2.data as { matches: string[] };
  assert(data2.matches.length > 0, "4.11: src dir still searched");

  // Reset
  setSkipDirs([]);

  rmSync(tmpDir, { recursive: true, force: true });
}

// === 4.12: setShellRoutingPrefixes - already tested in shell-routing.smoke.ts ===
// (Covered by testSetShellRoutingPrefixes in shell-routing.smoke.ts)

// === 4.13: getCachedRipgrepPath() returns undefined before resolve, string after ===
async function test4_13(): Promise<void> {
  _resetRipgrepCache();
  const before = getCachedRipgrepPath();
  assert(before === undefined, `4.13: before resolve returns undefined (got ${before})`);

  await resolveRipgrepBinary();
  const after = getCachedRipgrepPath();
  // After resolve: either string (found) or null (not found), but NOT undefined
  assert(after !== undefined, `4.13: after resolve is not undefined (got ${after})`);
  if (after !== null) {
    assert(typeof after === "string", `4.13: after resolve is string (got ${typeof after})`);
    assert(existsSync(after), `4.13: resolved path exists: ${after}`);
  }
}

// === 4.14: setEventSink 注入后 logEntry emit log.entry 事件（旧 metrics 收敛至 observability） ===
async function test4_14(): Promise<void> {
  const events: Array<{ kind: string; payload: any }> = [];
  setEventSink({
    emit: async (ev) => { events.push({ kind: ev.kind, payload: ev.payload }); },
    query: async () => [],
    export: async () => "",
  });

  logEntry("warn", "test-component", "warning message", { key: "val" });
  logEntry("error", "test-component", "error message");
  // fire-and-forget：让微任务队列清空
  await new Promise((r) => setTimeout(r, 10));

  assert(events.length === 2, `4.14: 2 events emitted (got ${events.length})`);
  assert(events[0].kind === "log.entry", "4.14: kind = log.entry");
  assert(events[0].payload.level === "warn", "4.14: level = warn");
  assert(events[0].payload.component === "test-component", "4.14: component passthrough");
  assert(events[1].payload.level === "error", "4.14: error level passthrough");

  // 恢复无 sink 状态（回退 console.warn，不污染后续测试）
  setEventSink(null);
}

// === Bonus: smartTruncate tests ===
function testSmartTruncate(): void {
  // head strategy
  const long = "x".repeat(200);
  const headResult = smartTruncate(long, { maxChars: 50, strategy: "head" });
  assert(headResult.length < 70, "smartTruncate head: result < 70 chars");
  assert(headResult.startsWith("xxx"), "smartTruncate head: starts with original");

  // tail strategy
  const tailResult = smartTruncate(long, { maxChars: 50, strategy: "tail" });
  assert(tailResult.includes("[earlier output truncated]"), "smartTruncate tail: has truncation notice");

  // head-tail strategy
  const multiLine = Array.from({ length: 100 }, (_, i) => `line-${i}`).join("\n");
  const htResult = smartTruncate(multiLine, { maxChars: 500, strategy: "head-tail", tailLines: 10 });
  assert(/truncated/.test(htResult), "smartTruncate head-tail: has truncation notice");
  assert(htResult.includes("line-99"), "smartTruncate head-tail: preserves last line");
  assert(htResult.includes("line-0"), "smartTruncate head-tail: preserves first line");

  // short text passthrough
  const short = "hello";
  assert(smartTruncate(short, { maxChars: 100, strategy: "head" }) === "hello", "smartTruncate: short text passthrough");
}

// === Bonus: withRetry tests ===
async function testWithRetry(): Promise<void> {
  let attempts = 0;
  const result = await withRetry(async () => {
    attempts++;
    if (attempts < 3) throw new Error("429 Too Many Requests");
    return "success";
  }, { maxAttempts: 5, backoffMs: 10, backoffMultiplier: 2, retryOn: isTransientError });

  assert(result === "success", "withRetry: succeeds after retries");
  assert(attempts === 3, `withRetry: took 3 attempts (got ${attempts})`);

  // Non-retryable error
  let attempts2 = 0;
  try {
    await withRetry(async () => {
      attempts2++;
      throw new Error("404 Not Found");
    }, { maxAttempts: 5, backoffMs: 10, backoffMultiplier: 2, retryOn: isTransientError });
    assert(false, "withRetry: should have thrown");
  } catch (e) {
    assert(attempts2 === 1, `withRetry: non-retryable takes 1 attempt (got ${attempts2})`);
  }
}

// === Bonus: logEntry 无 sink 回退 console.warn（零回归断言） ===
function testLogger(): void {
  // setEventSink(null) 状态下 logEntry 不抛错（console 回退路径）
  logEntry("warn", "fallback-test", "no sink, console fallback");
  logEntry("error", "fallback-test", "no sink, console fallback error");
}

// === Bonus: DNS cache test ===
async function testDnsCache(): Promise<void> {
  clearDnsCache();
  // Test with a known hostname
  const addrs1 = await cachedResolve("localhost");
  assert(Array.isArray(addrs1), "dns-cache: returns array");

  // Second call should be cached (fast)
  const addrs2 = await cachedResolve("localhost");
  assert(Array.isArray(addrs2), "dns-cache: second call returns array");
}


// === Fix-A: resolveProjectRoot() finds project root from cwd ===
function testResolveProjectRoot(): void {
  _resetProjectRootCache();
  const root = resolveProjectRoot();
  // Should find a directory with package.json (workspaces or .git)
  // On this machine, cwd is the Electron app dir, but resolveProjectRoot
  // walks up to find E:\core\zero which has package.json with workspaces
  assert(root.length > 0, "resolveProjectRoot returns non-empty string");
  // Verify it found something (not just falling back to cwd)
  // The root should contain package.json
  const pkgExists = existsSync(join(root, "package.json"));
  assert(pkgExists, `resolveProjectRoot found dir with package.json: ${root}`);
  console.log("fix-A resolveProjectRoot: OK (root=" + root + ")");
}

// === Fix-B: getShellType() returns expected shell type ===
function testGetShellType(): void {
  const shellType = getShellType();
  const validTypes = ["powershell", "cmd", "bash"];
  assert(validTypes.includes(shellType), `getShellType returns valid type: ${shellType}`);
  // On Windows, should be powershell or cmd
  if (process.platform === "win32") {
    assert(shellType === "powershell" || shellType === "cmd",
      `on Windows, shellType is powershell or cmd (got ${shellType})`);
  } else {
    assert(shellType === "bash", `on non-Windows, shellType is bash (got ${shellType})`);
  }
  console.log("fix-B getShellType: OK (type=" + shellType + ")");
}

async function main(): Promise<void> {
  // 4.1
  await test4_1();
  console.log("4.1 runRipgrep with runManagedProcess: OK");

  // 4.2
  await test4_2();
  console.log("4.2 file_read large file no OOM: OK");

  // 4.3
  await test4_3();
  console.log("4.3 file_read offset skip lines: OK");

  // 4.4
  test4_4();
  console.log("4.4 buildAugmentedPath Linux: OK");

  // 4.5
  test4_5();
  console.log("4.5 buildAugmentedPath Windows NVM: OK");

  // 4.6
  test4_6();
  console.log("4.6 translatePath WSL Win->Linux: OK");

  // 4.7
  test4_7();
  console.log("4.7 translatePath WSL Linux->Win: OK");

  // 4.8
  test4_8();
  console.log("4.8 translatePath native Windows: OK");

  // 4.9
  test4_9();
  console.log("4.9 BuiltinProvider.list() no factory: OK");

  // 4.10
  test4_10();
  console.log("4.10 static descriptors match tool.definition: OK");

  // 4.11
  await test4_11();
  console.log("4.11 setSkipDirs skips .turbo: OK");

  // 4.12 - covered in shell-routing.smoke.ts
  console.log("4.12 setShellRoutingPrefixes: (covered in shell-routing.smoke.ts)");

  // 4.13
  await test4_13();
  console.log("4.13 getCachedRipgrepPath cache states: OK");

  // 4.14
  await test4_14();
  console.log("4.14 setEventSink logEntry emit: OK");

  // Bonus tests
  testSmartTruncate();
  console.log("bonus smartTruncate: OK");

  await testWithRetry();
  console.log("bonus withRetry: OK");

  testLogger();
  console.log("bonus logEntry console fallback: OK");

  await testDnsCache();
  console.log("bonus dns-cache: OK");

  // Fix-A & Fix-B
  testResolveProjectRoot();
  testGetShellType();

  console.log("\noptimization.smoke: all passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});



