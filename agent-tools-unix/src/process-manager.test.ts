/**
 * UnixProcessManager 单元测试（host-dual-mode tasks 3.4）。
 * 运行：node --test dist/process-manager.test.js（构建后）
 */

import { test, describe } from "node:test";
import { strict as assert } from "node:assert";
import { UnixProcessManager } from "./process-manager.js";

describe("UnixProcessManager", () => {
  test("spawn → wait → exitInfo（正常退出）", async () => {
    const pm = new UnixProcessManager();
    const handle = await pm.spawn({ cmd: "sh", args: ["-c", "exit 0"] });
    const info = await handle.wait();
    assert.equal(info.exitCode, 0);
    assert.equal(handle.exitInfo?.exitCode, 0);
  });

  test("killTree=true 杀进程组（父进程派生子进程后 kill，子进程一并退出）", async () => {
    const pm = new UnixProcessManager();
    // 父进程 fork 子进程并 sleep；killTree 应整组终止
    const handle = await pm.spawn({
      cmd: "sh",
      args: ["-c", "sleep 30 & sleep 30"],
      killTree: true,
      killGraceMs: 500,
    });
    await new Promise((r) => setTimeout(r, 200)); // 等子进程 fork
    await handle.kill("SIGTERM");
    const info = await handle.wait();
    // 进程组被 SIGTERM/SIGKILL 终止：非正常退出（signal 或非零码）
    assert.ok(info.exitCode !== 0 || info.signal !== undefined, "process group terminated");
  });

  test("kill 幂等：exited 后 kill 为 no-op", async () => {
    const pm = new UnixProcessManager();
    const handle = await pm.spawn({ cmd: "sh", args: ["-c", "exit 0"] });
    await handle.wait();
    await handle.kill(); // 不应抛错
    assert.ok(true);
  });

  test("killAll best-effort：多进程全部终止", async () => {
    const pm = new UnixProcessManager();
    const h1 = await pm.spawn({ cmd: "sh", args: ["-c", "sleep 30"], killGraceMs: 300 });
    const h2 = await pm.spawn({ cmd: "sh", args: ["-c", "sleep 30"], killGraceMs: 300 });
    await pm.killAll();
    await Promise.all([h1.wait(), h2.wait()]);
    assert.ok(h1.exitInfo && h2.exitInfo, "all killed");
  });

  test("stdout 流式消费", async () => {
    const pm = new UnixProcessManager();
    const handle = await pm.spawn({ cmd: "sh", args: ["-c", "echo hello-stream"] });
    const chunks: Buffer[] = [];
    for await (const chunk of handle.stdout) {
      chunks.push(chunk as Buffer);
      break;
    }
    await handle.wait();
    assert.ok(chunks.join("").includes("hello-stream"));
  });
});
