import { test, describe } from "node:test";
import { strict as assert } from "node:assert";
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { createWindowsShellExecutor, decodeWindowsOutput, killAllWindowsShellProcesses } from "./shell.js";

describe("Windows shell executor cleanup", () => {
  test("defaults cwd to tmpdir and calls killTree on timeout", async () => {
    const seenCwds: Array<string | URL | undefined> = [];
    const killedPids: number[] = [];
    let spawnedChild: ChildProcess | undefined;

    const executor = createWindowsShellExecutor({
      defaultShell: process.execPath,
      spawnProcess: ((_cmd: string, _args: readonly string[], opts?: { cwd?: string | URL }) => {
        seenCwds.push(opts?.cwd);
        spawnedChild = nodeSpawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
          cwd: typeof opts?.cwd === "string" ? opts.cwd : undefined,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
        });
        return spawnedChild;
      }) as typeof nodeSpawn,
      killTree: async (pid) => {
        killedPids.push(pid);
        try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
      },
    });

    const result = await executor.run("sleep 30", 150, 0);
    assert.equal(seenCwds[0], tmpdir());
    assert.ok(spawnedChild?.pid && killedPids.includes(spawnedChild.pid), "killTree should be invoked with child pid");
    assert.equal(result.success, false);
  });

  test("killAllWindowsShellProcesses terminates active tracked shell children", async () => {
    const killedPids: number[] = [];
    let spawnedChild: ChildProcess | undefined;

    const executor = createWindowsShellExecutor({
      defaultShell: process.execPath,
      spawnProcess: ((_cmd: string, _args: readonly string[], opts?: { cwd?: string | URL }) => {
        spawnedChild = nodeSpawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
          cwd: typeof opts?.cwd === "string" ? opts.cwd : undefined,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
        });
        return spawnedChild;
      }) as typeof nodeSpawn,
      killTree: async (pid) => {
        killedPids.push(pid);
        try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
      },
    });

    const pending = executor.run("sleep 30", 30_000, 0);
    await new Promise((r) => setTimeout(r, 80));
    await killAllWindowsShellProcesses(2_000, async (pid) => {
      killedPids.push(pid);
      try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
    });
    const result = await pending;
    assert.ok(spawnedChild?.pid && killedPids.includes(spawnedChild.pid), "active child should be killed");
    assert.equal(result.success, false);
  });

  test("run uses UTF-16LE -EncodedCommand to preserve quotes and unicode verbatim", async () => {
    let capturedArgs: readonly string[] = [];
    const cmd = `python -c "print('hello \\"world\\" 中文')"`;
    const executor = createWindowsShellExecutor({
      spawnProcess: ((_cmd: string, args: readonly string[]) => {
        capturedArgs = args;
        return nodeSpawn(process.execPath, ["-e", "process.exit(0)"], { stdio: ["ignore", "pipe", "pipe"] });
      }) as typeof nodeSpawn,
    });
    const result = await executor.run(cmd, 5_000, 0);
    assert.equal(result.success, true);
    const encIdx = capturedArgs.indexOf("-EncodedCommand");
    assert.ok(encIdx >= 0, "expected -EncodedCommand flag");
    const decoded = Buffer.from(capturedArgs[encIdx + 1]!, "base64").toString("utf16le");
    assert.equal(decoded, cmd);
  });

  test("execute injects PYTHONUNBUFFERED=1 and PYTHONUTF8=1 by default while allowing explicit overrides", async () => {
    const seenEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    const executor = createWindowsShellExecutor({
      spawnProcess: ((_cmd: string, _args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => {
        seenEnvs.push(opts?.env);
        return nodeSpawn(process.execPath, ["-e", "process.exit(0)"], { stdio: ["ignore", "pipe", "pipe"] });
      }) as typeof nodeSpawn,
    });
    const prevUnbuf = process.env.PYTHONUNBUFFERED;
    const prevUtf8 = process.env.PYTHONUTF8;
    delete process.env.PYTHONUNBUFFERED;
    delete process.env.PYTHONUTF8;
    try {
      await executor.run("python -V", 5_000, 0);
      assert.equal(seenEnvs[0]?.PYTHONUNBUFFERED, "1");
      assert.equal(seenEnvs[0]?.PYTHONUTF8, "1");

      await executor.run("python -V", 5_000, 0, undefined, undefined, { PYTHONUNBUFFERED: "0", PYTHONUTF8: "0" });
      assert.equal(seenEnvs[1]?.PYTHONUNBUFFERED, "0");
      assert.equal(seenEnvs[1]?.PYTHONUTF8, "0");
    } finally {
      if (prevUnbuf === undefined) delete process.env.PYTHONUNBUFFERED; else process.env.PYTHONUNBUFFERED = prevUnbuf;
      if (prevUtf8 === undefined) delete process.env.PYTHONUTF8; else process.env.PYTHONUTF8 = prevUtf8;
    }
  });

  test("decodeWindowsOutput decodes BOM-less UTF-16LE (wsl.exe), UTF-8, and GBK cleanly", () => {
    const wslMsg = "不存在具有所提供名称的分发。\r\n错误代码: Wsl/Service/WSL_E_DISTRO_NOT_FOUND\r\n";
    assert.equal(decodeWindowsOutput(Buffer.from(wslMsg, "utf16le")), wslMsg);
    assert.equal(decodeWindowsOutput(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Ubuntu-24.04\r\n", "utf16le")])), "Ubuntu-24.04\r\n");
    assert.equal(decodeWindowsOutput(Buffer.from("正常 UTF-8 输出\n", "utf8")), "正常 UTF-8 输出\n");
    // GBK bytes for "测试"
    assert.equal(decodeWindowsOutput(Buffer.from([0xb2, 0xe2, 0xca, 0xd4])), "测试");
  });
});
