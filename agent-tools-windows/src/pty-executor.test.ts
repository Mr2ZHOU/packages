// NodePtyExecutor（Windows ConPTY）单元测试（pty-executor tasks 3.2）。
// 验证状态：本机为 WSL（无 ConPTY）——非 Windows 环境全部 skip；
// 验证路径：目标 Windows 机器或 CI 上运行 node --test dist/pty-executor.test.js。
import { test, describe } from "node:test";
import { strict as assert } from "node:assert";
import { NodePtyExecutor } from "./pty-executor.js";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const IS_WINDOWS = process.platform === "win32";

/** Strip ANSI CSI/OSC/2-byte escape sequences and CR/LF line wraps from ConPTY output. */
function stripTerminalNoise(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/[\r\n]+/g, "");
}

/** Race a promise against a bounded timeout and always clear the timer on settle. */
async function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Collect both original and OS-canonical (long) paths to handle Windows 8.3 short paths (e.g. RUNNER~1). */
function expectedWorkspacePaths(directory: string): string[] {
  const candidates = new Set<string>();
  const add = (p: string) => {
    const trimmed = p.replace(/[\\/]+$/, "");
    if (trimmed) candidates.add(trimmed.toLowerCase());
  };
  add(directory);
  try {
    add(realpathSync.native(directory));
  } catch {
    /* ignore */
  }
  return [...candidates];
}

test("stripTerminalNoise removes ConPTY ANSI escapes and line wraps for workspace matching", () => {
  const noisy =
    "\x1b]0;C:\\Windows\\System32\\powershell.exe\x07\x1b[?25l" +
    "STUDIO_PS_COMMAND_OK\r\n" +
    "\x1b[0mSTUDIO_CWD=C:\\Users\\runneradmin\\AppData\\Local\\Temp\\\r\n" +
    "studio-powershell-abc123\x1b[K\r\n";
  const cleaned = stripTerminalNoise(noisy).toLowerCase();
  assert.ok(cleaned.includes("studio_ps_command_ok"));
  assert.ok(
    cleaned.includes("studio_cwd=c:\\users\\runneradmin\\appdata\\local\\temp\\studio-powershell-abc123"),
    `unexpected cleaned output: ${cleaned}`,
  );
});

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

test("ConPtySession releases node-pty conout worker and inSocket on natural exit and forced kill (idempotent)", async () => {
  const directory = mkdtempSync(join(tmpdir(), "studio-pty-cleanup-test-"));
  const modulePath = join(directory, "pty.cjs");
  writeFileSync(
    modulePath,
    `
      exports.instances = [];
      exports.spawn = () => {
        let exitCb = null;
        const state = {
          inDestroyCalls: 0,
          outDestroyCalls: 0,
          workerDisposeCalls: 0,
          triggerExit(exitCode) { if (exitCb) exitCb({ exitCode }); },
        };
        const inSocket = { destroyed: false, destroy() { this.destroyed = true; state.inDestroyCalls++; } };
        const outSocket = { destroyed: false, destroy() { this.destroyed = true; state.outDestroyCalls++; } };
        const inst = {
          pid: 43211,
          _agent: {
            _inSocket: inSocket,
            _outSocket: outSocket,
            _conoutSocketWorker: { dispose() { state.workerDisposeCalls++; } },
          },
          write() {},
          resize() {},
          kill() {},
          onData() {},
          onExit(cb) { exitCb = cb; },
        };
        exports.instances.push(state);
        return inst;
      };
    `,
  );
  try {
    const executor = new NodePtyExecutor({ modulePath, killTree: async () => {} });
    const fake = createRequire(typeof __filename === "string" ? __filename : import.meta.url)(modulePath) as {
      instances: Array<{
        inDestroyCalls: number;
        outDestroyCalls: number;
        workerDisposeCalls: number;
        triggerExit: (code: number) => void;
      }>;
    };

    // Case 1: natural exit via shell `exit` without calling kill()
    const naturalSession = await executor.create();
    const naturalState = fake.instances[0]!;
    naturalState.triggerExit(0);
    assert.equal(naturalState.inDestroyCalls, 1, "inSocket should be destroyed on natural exit");
    assert.equal(naturalState.outDestroyCalls, 0, "outSocket is already closed by node-pty on normal exit");
    assert.equal(naturalState.workerDisposeCalls, 1, "conoutSocketWorker.dispose() should run on natural exit");
    assert.equal(await naturalSession.dispose(), true);
    assert.equal(naturalState.inDestroyCalls, 1, "inSocket destroy should remain idempotent across dispose()");
    assert.equal(naturalState.workerDisposeCalls, 1, "conoutSocketWorker.dispose() should only be called once");

    // Case 2: forced kill timeout fallback when onExit never fires
    const hungSession = await executor.create({ killGraceMs: 30 });
    const hungState = fake.instances[1]!;
    const info = await hungSession.kill();
    assert.equal(info.exitCode, -1);
    assert.equal(info.signal, "SIGKILL");
    assert.equal(hungState.inDestroyCalls, 1, "inSocket should be destroyed on forced kill");
    assert.equal(hungState.outDestroyCalls, 1, "outSocket should be force-destroyed when onExit never fired");
    assert.equal(hungState.workerDisposeCalls, 1, "conoutSocketWorker.dispose() should run on forced kill");
    hungState.triggerExit(1);
    assert.equal(await hungSession.dispose(), true);
    assert.equal(hungState.workerDisposeCalls, 1, "late onExit + dispose must not re-arm worker drain timer");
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
    const expectedCwdMarkers = expectedWorkspacePaths(directory).map((p) => `studio_cwd=${p}`);
    const executor = new NodePtyExecutor({ defaultArgs: ["-NoProfile"] });
    let session: Awaited<ReturnType<NodePtyExecutor["create"]>> | undefined;
    try {
      session = await executor.create({ cwd: directory, cols: 240 });
      let output = "";
      session.onData(chunk => { output += chunk; });
      session.write("Write-Output ('STUDIO_' + 'PS_COMMAND_OK')\r");
      session.write("Write-Output ('STUDIO_' + 'CWD=' + (Get-Location).Path)\r");
      const deadline = Date.now() + 15000;
      let cleanedLower = "";
      const hasExpectedCwd = () => expectedCwdMarkers.some((marker) => cleanedLower.includes(marker));
      while (Date.now() < deadline) {
        cleanedLower = stripTerminalNoise(output).toLowerCase();
        if (cleanedLower.includes("studio_ps_command_ok") && hasExpectedCwd()) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      cleanedLower = stripTerminalNoise(output).toLowerCase();
      assert.ok(
        cleanedLower.includes("studio_ps_command_ok"),
        `PowerShell command output was not received; output=${cleanedLower.slice(-500)}`,
      );
      assert.ok(
        hasExpectedCwd(),
        `PowerShell did not start in the workspace (expected one of [${expectedCwdMarkers.join(", ")}]); output=${cleanedLower.slice(-500)}`,
      );
      const exited = new Promise<{ exitCode: number }>(resolve => session!.onExit(resolve));
      session.write("exit 7\r");
      const info = await raceWithTimeout(exited, 15000, "PowerShell exit timeout");
      assert.equal(info.exitCode, 7);
    } finally {
      if (session) await session.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
});

describe("NodePtyExecutor (Windows ConPTY)", { skip: !IS_WINDOWS || process.env.STUDIO_PTY_FOCUSED === "1" }, () => {
  test("create PowerShell + echo roundtrip + exit event", async () => {
    const executor = new NodePtyExecutor({ defaultArgs: ["-NoProfile"] });
    const session = await executor.create({ cols: 240 });
    try {
      let out = "";
      session.onData((c) => (out += c));
      session.write("Write-Host ('PTY_' + 'WIN_OK')\r\n");
      await new Promise<void>((resolve, reject) => {
        const start = Date.now();
        const check = () => {
          if (stripTerminalNoise(out).includes("PTY_WIN_OK")) resolve();
          else if (Date.now() > start + 15000) reject(new Error(`timeout: ${stripTerminalNoise(out).slice(-300)}`));
          else setTimeout(check, 25);
        };
        check();
      });
      const exitPromise = new Promise<void>((resolve) => session.onExit(() => resolve()));
      session.write("exit\r\n");
      await raceWithTimeout(exitPromise, 15000, "PowerShell exit event timeout");
      assert.ok(session.exitInfo !== undefined);
    } finally {
      await session.dispose();
    }
  });

  test("dispose/replay lifecycle on Windows", async () => {
    const executor = new NodePtyExecutor({ defaultArgs: ["-NoProfile"] });
    const session = await executor.create({ cols: 240 });
    try {
      let out = "";
      session.onData((c) => (out += c));
      session.write("Write-Host ('WIN_' + 'REPLAY_MARKER')\r\n");
      await new Promise<void>((resolve, reject) => {
        const start = Date.now();
        const check = () => {
          if (stripTerminalNoise(out).includes("WIN_REPLAY_MARKER")) resolve();
          else if (Date.now() > start + 15000) reject(new Error(`timeout: ${stripTerminalNoise(out).slice(-300)}`));
          else setTimeout(check, 25);
        };
        check();
      });
      const replay = await executor.replay(session.terminalId);
      assert.ok(replay && stripTerminalNoise(replay.data).includes("WIN_REPLAY_MARKER"));
      assert.equal(await session.dispose(), true);
      assert.equal(await executor.replay(session.terminalId), null);
    } finally {
      await session.dispose();
    }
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
