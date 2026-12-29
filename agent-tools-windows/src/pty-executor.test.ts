// NodePtyExecutor（Windows ConPTY）单元测试（pty-executor tasks 3.2）。
// 验证状态：本机为 WSL（无 ConPTY）——非 Windows 环境全部 skip；
// 验证路径：目标 Windows 机器或 CI 上运行 node --test dist/pty-executor.test.js。
import { test, describe } from "node:test";
import { strict as assert } from "node:assert";
import { NodePtyExecutor } from "./pty-executor.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const IS_WINDOWS = process.platform === "win32";

test("default arguments apply only to the default shell and remain overridable", async () => {
  const directory = mkdtempSync(join(tmpdir(), "studio-pty-test-"));
  const modulePath = join(directory, "pty.cjs");
  writeFileSync(modulePath, `exports.calls = []; exports.spawn = (shell, args) => { exports.calls.push({ shell, args }); return { write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }; };`);
  try {
    const executor = new NodePtyExecutor({ modulePath, defaultArgs: ["-NoProfile"] });
    await executor.create();
    await executor.create({ args: ["-NoLogo"] });
    await executor.create({ shell: "cmd.exe" });
    const fake = createRequire(typeof __filename === "string" ? __filename : import.meta.url)(modulePath) as { calls: Array<{ shell: string; args: string[] }> };
    assert.deepEqual(fake.calls, [
      { shell: "powershell.exe", args: ["-NoProfile"] },
      { shell: "powershell.exe", args: ["-NoLogo"] },
      { shell: "cmd.exe", args: [] },
    ]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("ConPtySession.kill is bounded and invokes killTree fallback when onExit never fires", async () => {
  const directory = mkdtempSync(join(tmpdir(), "studio-pty-kill-test-"));
  const modulePath = join(directory, "pty.cjs");
  writeFileSync(
    modulePath,
    `exports.killCalls = 0; exports.spawn = () => ({ pid: 43210, write() {}, resize() {}, kill() { exports.killCalls++; }, onData() {}, onExit() {} });`,
  );
  const treeKilled: number[] = [];
  try {
    const executor = new NodePtyExecutor({
      modulePath,
      killTree: async (pid) => { treeKilled.push(pid); },
    });
    const session = await executor.create({ killGraceMs: 40 });
    const started = Date.now();
    const info = await session.kill();
    const elapsed = Date.now() - started;
    assert.deepEqual(treeKilled, [43210]);
    assert.equal(info.exitCode, -1);
    assert.equal(info.signal, "SIGKILL");
    assert.ok(elapsed < 2_000, `kill should finish within bounded time, took ${elapsed}ms`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("NodePtyExecutor always enforces useConpty: true and useConptyDll: true (Electron Fuse runAsNode: false guard)", async () => {
  const directory = mkdtempSync(join(tmpdir(), "studio-pty-conpty-dll-guard-"));
  const modulePath = join(directory, "pty.cjs");
  writeFileSync(
    modulePath,
    `exports.calls = []; exports.spawn = (shell, args, opts) => { exports.calls.push({ shell, args, opts }); return { write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }; };`,
  );
  try {
    const executor = new NodePtyExecutor({ modulePath, defaultArgs: ["-NoProfile"] });
    await executor.create();
    await executor.create({ shell: "cmd.exe", cols: 120, rows: 40 });
    // Even if a caller attempts to smuggle `useConptyDll: false` or `useConpty: false` via cast options,
    // NodePtyExecutor MUST never allow regressing off ConPTY DLL (which would invoke child_process.fork).
    await executor.create({
      shell: "powershell.exe",
      useConptyDll: false,
      useConpty: false,
    } as unknown as Parameters<NodePtyExecutor["create"]>[0]);

    const fake = createRequire(typeof __filename === "string" ? __filename : import.meta.url)(modulePath) as {
      calls: Array<{ shell: string; args: string[]; opts: Record<string, unknown> }>;
    };
    assert.equal(fake.calls.length, 3);
    for (const call of fake.calls) {
      assert.equal(call.opts.useConpty, true, `spawn(${call.shell}) must set useConpty: true`);
      assert.equal(call.opts.useConptyDll, true, `spawn(${call.shell}) must set useConptyDll: true`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("static source guard: pty-executor.ts locks useConptyDll: true and forbids useConptyDll: false", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const sourcePath = join(here, "..", "src", "pty-executor.ts");
  const source = readFileSync(sourcePath, "utf8");
  assert.match(source, /\buseConpty\s*:\s*true\b/, "pty-executor.ts must keep useConpty: true");
  assert.match(source, /\buseConptyDll\s*:\s*true\b/, "pty-executor.ts must keep useConptyDll: true");
  assert.doesNotMatch(source, /\buseConptyDll\s*:\s*false\b/, "pty-executor.ts must never regress to useConptyDll: false");
});

test("default PowerShell session runs commands in workspace and reports exit", { skip: !IS_WINDOWS }, async () => {
    const directory = mkdtempSync(join(tmpdir(), "studio-powershell-"));
    const executor = new NodePtyExecutor({ defaultArgs: ["-NoProfile"] });
    let session: Awaited<ReturnType<NodePtyExecutor["create"]>> | undefined;
    try {
      session = await executor.create({ cwd: directory });
      let output = "";
      session.onData(chunk => { output += chunk; });
      session.write("Write-Output ('STUDIO_' + 'PS_COMMAND_OK')\r");
      session.write("Write-Output ('STUDIO_' + 'CWD=' + (Get-Location).Path)\r");
      const deadline = Date.now() + 15000;
      while ((!output.includes("STUDIO_PS_COMMAND_OK") || !output.toLowerCase().includes(`studio_cwd=${directory}`.toLowerCase())) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(output.includes("STUDIO_PS_COMMAND_OK"), "PowerShell command output was not received");
      assert.ok(output.toLowerCase().includes(`studio_cwd=${directory}`.toLowerCase()), "PowerShell did not start in the workspace");
      const exited = new Promise<{ exitCode: number }>(resolve => session!.onExit(resolve));
      session.write("exit 7\r");
      const info = await Promise.race([exited, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("PowerShell exit timeout")), 15000))]);
      assert.equal(info.exitCode, 7);
    } finally {
      if (session) await session.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
});

describe("NodePtyExecutor (Windows ConPTY)", { skip: !IS_WINDOWS || process.env.STUDIO_PTY_FOCUSED === "1" }, () => {
  test("create PowerShell + echo roundtrip + exit event", async () => {
    const executor = new NodePtyExecutor();
    const session = await executor.create();
    let out = "";
    session.onData((c) => (out += c));
    session.write("Write-Host PTY_WIN_OK\r\n");
    await new Promise<void>((resolve, reject) => {
      const start = Date.now();
      const check = () => {
        if (out.includes("PTY_WIN_OK")) resolve();
        else if (Date.now() > start + 5000) reject(new Error(`timeout: ${out.slice(-200)}`));
        else setTimeout(check, 20);
      };
      check();
    });
    const exitPromise = new Promise<void>((resolve) => session.onExit(() => resolve()));
    session.write("exit\r\n");
    await exitPromise;
    assert.ok(session.exitInfo !== undefined);
    session.dispose();
  });

  test("dispose/replay lifecycle on Windows", async () => {
    const executor = new NodePtyExecutor();
    const session = await executor.create();
    let out = "";
    session.onData((c) => (out += c));
    session.write("Write-Host WIN_REPLAY_MARKER\r\n");
    await new Promise<void>((resolve) => {
      const start = Date.now();
      const check = () => {
        if (out.includes("WIN_REPLAY_MARKER")) resolve();
        else if (Date.now() > start + 5000) resolve(); // 超时也继续断言
        else setTimeout(check, 20);
      };
      check();
    });
    const replay = await executor.replay(session.terminalId);
    assert.ok(replay && replay.data.includes("WIN_REPLAY_MARKER"));
    assert.equal(await session.dispose(), true);
    assert.equal(await executor.replay(session.terminalId), null);
  });

  test("ConPTY 不可用时 create 抛明确错误", async () => {
    // 模拟：直接构造并检查错误路径（真实探测在 create 内）
    const executor = new NodePtyExecutor({ modulePath: "/nonexistent/path" });
    await assert.rejects(() => executor.create(), /node-pty 未安装或加载失败/);
  });
});

// 非 Windows 环境：契约形状位（保证编译期接口一致）
if (!IS_WINDOWS) {
  test("skip: Windows ConPTY tests require a Windows host (WSL dev env)", () => {
    assert.equal(IS_WINDOWS, false, "documented skip on non-Windows");
  });
}
