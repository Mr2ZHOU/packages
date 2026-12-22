/**
 * PlatformContext smoke tests
 * Run: npx tsx packages/agent-tools/src/platform.smoke.ts
 */
import {
  getPlatform,
  resolveRuntime,
  invalidatePlatformCache,
  _setRuntimeOverrideForTest,
  getShellType,
  normalizePath,
  isBareUncServerRoot,
} from "./platform.js";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

function testResolveRuntime(): void {
  assert(resolveRuntime("windows") === "windows", "windows");
  assert(resolveRuntime("wsl") === "wsl", "wsl");
  assert(resolveRuntime("linux") === "linux", "linux");
  assert(resolveRuntime("auto") === resolveRuntime(undefined), "auto defaults");
}

function testWindowsShell(): void {
  const previousGitBash = process.env.GIT_BASH_PATH;
  process.env.GIT_BASH_PATH = process.execPath;
  _setRuntimeOverrideForTest("windows");
  invalidatePlatformCache();
  const p = getPlatform();
  assert(p.isWindows && !p.isWSL, "windows flags");
  assert(p.shellBin === "powershell.exe", "powershell bin");
  assert(p.shellArgs("echo hi")[0] === "-NoProfile", "ps args");
  assert(p.pathSep === ";", "path sep");
  assert(!p.shellArgs("echo hi").includes("bash"), "no bash on windows");
  assert(getShellType() === "powershell", "windows shell description matches executor");
  assert(normalizePath("\\wsl.localhost\\Ubuntu\\data") === "\\\\wsl.localhost\\Ubuntu\\data", "repairs single backslash wsl.localhost");
  assert(normalizePath("/wsl.localhost/Ubuntu/data") === "\\\\wsl.localhost\\Ubuntu\\data", "repairs leading slash wsl.localhost");
  assert(normalizePath("\\\\wsl.localhost\\Ubuntu\\data") === "\\\\wsl.localhost\\Ubuntu\\data", "preserves valid UNC path");
  assert(normalizePath("\\wsl$\\Ubuntu\\home") === "\\\\wsl$\\Ubuntu\\home", "repairs single backslash wsl$");
  assert(isBareUncServerRoot("\\\\wsl.localhost") === true, "detects bare UNC server root");
  assert(isBareUncServerRoot("\\\\wsl.localhost\\") === true, "detects bare UNC server root with trailing slash");
  assert(isBareUncServerRoot("\\\\wsl.localhost\\Ubuntu") === false, "UNC with distro share is not bare root");
  if (previousGitBash === undefined) delete process.env.GIT_BASH_PATH;
  else process.env.GIT_BASH_PATH = previousGitBash;
  _setRuntimeOverrideForTest(null);
  invalidatePlatformCache();
}

function testLinuxShell(): void {
  _setRuntimeOverrideForTest("linux");
  invalidatePlatformCache();
  const p = getPlatform();
  assert(p.isLinux && !p.isWindows, "linux flags");
  assert(p.shellBin === "/bin/bash", "bash bin");
  assert(p.shellArgs("echo hi").join(" ") === "-c echo hi", "bash args");
  _setRuntimeOverrideForTest(null);
  invalidatePlatformCache();
}

function testWslShell(): void {
  _setRuntimeOverrideForTest("wsl");
  invalidatePlatformCache();
  const p = getPlatform();
  assert(p.isWSL && p.isLinux && !p.isWindows, "wsl flags");
  assert(p.shellBin === "/bin/bash", "wsl uses bash");
  _setRuntimeOverrideForTest(null);
  invalidatePlatformCache();
}

try {
  testResolveRuntime();
  testWindowsShell();
  testLinuxShell();
  testWslShell();
  console.log("platform.smoke: all passed");
} catch (e) {
  console.error(e);
  process.exit(1);
}
