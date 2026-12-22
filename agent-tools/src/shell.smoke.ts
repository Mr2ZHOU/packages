/**
 * Shell executor abstraction smoke tests
 * Run: npx tsx packages/agent-tools/src/shell.smoke.ts
 */
import {
  getShellExecutor,
  resolveShellKind,
  bashShellExecutor,
  powershellShellExecutor,
} from "./shell/index.js";
import {
  invalidatePlatformCache,
  _setRuntimeOverrideForTest,
} from "./platform.js";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

function testLinuxUsesBash(): void {
  _setRuntimeOverrideForTest("linux");
  invalidatePlatformCache();
  assert(resolveShellKind() === "bash", "linux → bash");
  assert(getShellExecutor().kind === "bash", "linux executor");
  assert(getShellExecutor() === bashShellExecutor, "linux uses bashShellExecutor");
  _setRuntimeOverrideForTest(null);
  invalidatePlatformCache();
}

function testWslUsesBash(): void {
  _setRuntimeOverrideForTest("wsl");
  invalidatePlatformCache();
  assert(resolveShellKind() === "bash", "wsl → bash");
  assert(getShellExecutor().kind === "bash", "wsl executor");
  assert(getShellExecutor() === bashShellExecutor, "wsl uses bashShellExecutor");
  _setRuntimeOverrideForTest(null);
  invalidatePlatformCache();
}

function testWindowsUsesPowerShell(): void {
  _setRuntimeOverrideForTest("windows");
  invalidatePlatformCache();
  assert(resolveShellKind() === "powershell", "windows → powershell");
  assert(getShellExecutor().kind === "powershell", "windows executor");
  assert(getShellExecutor() === powershellShellExecutor, "windows uses powershellShellExecutor");
  _setRuntimeOverrideForTest(null);
  invalidatePlatformCache();
}

try {
  testLinuxUsesBash();
  testWslUsesBash();
  testWindowsUsesPowerShell();
  console.log("shell.smoke: all passed");
} catch (e) {
  console.error(e);
  process.exit(1);
}
