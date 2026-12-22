// NodePtyExecutor 单元测试（pty-executor tasks 2.3）— 真实 bash 会话。
// 运行：node --test dist/pty-executor.test.js（构建后）
import { test, describe, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodePtyExecutor } from "./pty-executor.js";

function waitUntil(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (pred()) resolve();
      else if (Date.now() > start + timeoutMs) reject(new Error("waitUntil timeout"));
      else setTimeout(check, 20);
    };
    check();
  });
}

/** 收集输出直到出现标记或超时 */
function collectUntil(session: import("./pty-executor.js").NodePtySession, marker: string, timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    const unsub = session.onData((c) => {
      out += c;
      if (out.includes(marker)) {
        unsub();
        resolve(out);
      }
    });
    setTimeout(() => {
      unsub();
      reject(new Error(`timeout waiting for "${marker}", got: ${out.slice(-200)}`));
    }, timeoutMs);
  });
}

describe("NodePtyExecutor (real bash)", () => {
  let dir: string;
  let executor: NodePtyExecutor;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "pty-test-"));
    executor = new NodePtyExecutor();
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("create + echo roundtrip + exit event", async () => {
    const session = (await executor.create({ cwd: dir })) as import("./pty-executor.js").NodePtySession;
    assert.ok(session.terminalId, "terminalId generated");
    assert.equal(session.exitInfo, undefined, "fresh session is running");

    const collected = collectUntil(session, "PTY_ECHO_OK");
    session.write("echo PTY_ECHO_OK\r");
    await collected;

    // exit：让 shell 退出
    const exitPromise = new Promise<void>((resolve) => session.onExit(() => resolve()));
    session.write("exit\r");
    await exitPromise;
    assert.ok(session.exitInfo !== undefined, "exitInfo set after exit");
    const info = session.exitInfo as import("@zero/agent-tools-core").PtyExitInfo;
    assert.equal(info.exitCode, 0, "normal exit code 0");
  });

  test("exit 后死面板：list alive:false + replay 可回看 + write 静默", async () => {
    const session = (await executor.create({ cwd: dir })) as import("./pty-executor.js").NodePtySession;
    const collected = collectUntil(session, "REPLAY_MARKER_42");
    session.write("echo REPLAY_MARKER_42\r");
    await collected;

    const exitPromise = new Promise<void>((resolve) => session.onExit(() => resolve()));
    session.write("exit\r");
    await exitPromise;

    // list 含 exited 会话
    const list = await executor.list();
    const item = list.find((i) => i.terminalId === session.terminalId);
    assert.ok(item, "exited session still listed");
    assert.equal(item!.alive, false, "alive false after exit");

    // get 返回对象且 exitInfo 有值
    const got = await executor.get(session.terminalId);
    assert.ok(got, "get returns exited session");
    assert.ok(got!.exitInfo !== undefined, "exitInfo present");

    // replay 可回看（exit 前的输出在缓冲里）
    const replay = await executor.replay(session.terminalId);
    assert.ok(replay, "replay available for exited session");
    assert.ok(replay!.data.includes("REPLAY_MARKER_42"), "buffer contains output");

    // write 静默丢弃（不抛错）
    session.write("ignored after exit");
    session.resize(100, 30); // 同样静默
  });

  test("dispose 幂等 + 释放后 get/replay/list 全空", async () => {
    const session = (await executor.create({ cwd: dir })) as import("./pty-executor.js").NodePtySession;
    const collected = collectUntil(session, "DISPOSE_TEST");
    session.write("echo DISPOSE_TEST\r");
    await collected;

    // dispose exited 会话
    const exitPromise = new Promise<void>((resolve) => session.onExit(() => resolve()));
    session.write("exit\r");
    await exitPromise;
    assert.equal(await session.dispose(), true, "first dispose true");
    assert.equal(await session.dispose(), false, "second dispose false (idempotent)");

    assert.equal(await executor.get(session.terminalId), null, "get null after dispose");
    assert.equal(await executor.replay(session.terminalId), null, "replay null after dispose");
    const list = await executor.list();
    assert.ok(!list.some((i) => i.terminalId === session.terminalId), "removed from list");
  });

  test("dispose 活会话：先杀进程（onExit 恰好一次）再释放", async () => {
    const session = (await executor.create({ cwd: dir })) as import("./pty-executor.js").NodePtySession;
    let exitCount = 0;
    session.onExit(() => exitCount++);

    const disposed = await session.dispose();
    assert.equal(disposed, true, "dispose running session returns true");
    assert.equal(exitCount, 1, "onExit fired exactly once");
    assert.ok(session.exitInfo !== undefined, "exitInfo set by dispose");
    assert.equal(await executor.get(session.terminalId), null, "removed after dispose");
  });

  test("kill 终止长驻进程（sleep 1000）", async () => {
    const session = (await executor.create({ cwd: dir })) as import("./pty-executor.js").NodePtySession;
    session.write("sleep 1000\r");
    await new Promise((r) => setTimeout(r, 300)); // 等 sleep 启动
    const info = await session.kill();
    assert.ok(info.exitCode !== 0 || info.signal, "killed process: nonzero code or signal");
    assert.ok(session.exitInfo !== undefined);
  });

  test("replay 增量同步（重连场景：running 会话）", async () => {
    const session = (await executor.create({ cwd: dir })) as import("./pty-executor.js").NodePtySession;
    // 输出值用命令行不含的唯一标记（命令回显会污染 marker 匹配）
    session.write("echo INCVAL_A_7391\r");
    await collectUntil(session, "INCVAL_A_7391");
    session.write("echo INCVAL_A_7391_DONE\r");
    await collectUntil(session, "INCVAL_A_7391_DONE");
    const r1 = await executor.replay(session.terminalId);
    assert.ok(r1 && r1.data.includes("INCVAL_A_7391"), "first replay has marker A");
    const cursor = r1!.nextByte;

    // 新输出后增量 replay
    session.write("echo INCVAL_B_8452\r");
    await collectUntil(session, "INCVAL_B_8452");
    const r2 = await executor.replay(session.terminalId, cursor);
    assert.ok(r2, "incremental replay available");
    assert.ok(r2!.data.includes("INCVAL_B_8452"), "incremental has marker B");
    assert.ok(!r2!.data.includes("INCVAL_A_7391"), "incremental excludes old marker");

    await session.dispose();
  });

  test("resize 不炸（真实 bash 会话）", async () => {
    const session = (await executor.create({ cwd: dir })) as import("./pty-executor.js").NodePtySession;
    session.resize(120, 40);
    session.resize(60, 20);
    const collected = collectUntil(session, "AFTER_RESIZE");
    session.write("echo AFTER_RESIZE\r");
    await collected; // resize 后会话仍可用
    await session.dispose();
  });

  test("诚实降级：坏 modulePath 时 create 抛明确错误", async () => {
    const bad = new NodePtyExecutor({ modulePath: "/nonexistent/node-pty-path" });
    await assert.rejects(() => bad.create(), /node-pty 未安装或加载失败/, "clear error message");
  });

  test("dispose 终止交互式登录 shell 及其后台子进程，不残留目录占用", async () => {
    const { existsSync, readFileSync } = await import("node:fs");
    const pidFile = join(dir, "bg-child.pid");
    const session = (await executor.create({ cwd: dir, args: ["-l"] })) as import("./pty-executor.js").NodePtySession;
    let childPid = 0;
    try {
      session.write(`sleep 60 & echo $! > '${pidFile}'\r`);
      await waitUntil(() => existsSync(pidFile) && /^\d+$/.test(readFileSync(pidFile, "utf8").trim()), 5000);
      childPid = Number(readFileSync(pidFile, "utf8").trim());
      assert.ok(childPid > 0, "background child pid recorded");
    } finally {
      await session.dispose();
    }
    await new Promise((r) => setTimeout(r, 150));
    let deadOrZombie = false;
    try {
      process.kill(childPid, 0);
      try {
        deadOrZombie = /\)\s+Z\s/.test(readFileSync(`/proc/${childPid}/stat`, "utf8"));
      } catch {
        deadOrZombie = true;
      }
    } catch {
      deadOrZombie = true;
    }
    assert.equal(deadOrZombie, true, "child process in PTY session must be terminated");
  });
});
