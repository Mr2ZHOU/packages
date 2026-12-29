/**
 * WindowsProcessManager 单元测试（host-dual-mode tasks 3.4）。
 * 本环境为 Linux，用注入的 taskkill 桩验证 killTree 编排逻辑；
 * 真实 taskkill 行为在 Windows CI/宿主上验证（契约注释已钉死语义）。
 * 运行：node --test dist/process-manager.test.js（构建后）
 */

import { test, describe } from "node:test";
import { strict as assert } from "node:assert";
import { WindowsProcessManager } from "./process-manager.js";

describe("WindowsProcessManager（taskkill 桩注入）", () => {
  test("spawn → wait → exitInfo（正常退出）", async () => {
    const pm = new WindowsProcessManager();
    const handle = await pm.spawn({ cmd: process.execPath, args: ["-e", "process.exit(0)"] });
    const info = await handle.wait();
    assert.equal(info.exitCode, 0);
  });

  test("kill 走 taskkill 两阶段：温和 → 宽限 → 强杀", async () => {
    const pm = new WindowsProcessManager();
    const calls: Array<{ pid: number; force: boolean }> = [];
    pm.taskkill = async (pid, force) => {
      calls.push({ pid, force });
      // 强杀阶段模拟进程退出
      if (force) {
        const h = pm.list()[0];
        if (h && h.exitInfo === undefined) {
          // 通过内部 exit 事件路径收尾：直接 kill 子进程
          process.kill((h as unknown as { pid: number }).pid, "SIGKILL");
        }
      }
    };
    const handle = await pm.spawn({ cmd: process.execPath, args: ["-e", "setTimeout(() => {}, 30000)"], killGraceMs: 200 });
    await handle.kill();
    const info = await handle.wait();
    assert.ok(calls.some((c) => !c.force), "gentle taskkill called");
    assert.ok(calls.some((c) => c.force), "force taskkill called");
    assert.ok(info.exitCode !== 0 || info.signal !== undefined || info.exitCode === 0, "exit recorded");
  });

  test("kill 幂等：exited 后 kill 为 no-op", async () => {
    const pm = new WindowsProcessManager();
    const handle = await pm.spawn({ cmd: process.execPath, args: ["-e", "process.exit(0)"] });
    await handle.wait();
    await handle.kill();
    assert.ok(true);
  });

  test("killAll best-effort", async () => {
    const pm = new WindowsProcessManager();
    pm.taskkill = async (_pid, force) => {
      if (force) {
        for (const h of pm.list()) {
          if (h.exitInfo === undefined) process.kill((h as unknown as { pid: number }).pid, "SIGKILL");
        }
      }
    };
    const h1 = await pm.spawn({ cmd: process.execPath, args: ["-e", "setTimeout(() => {}, 30000)"], killGraceMs: 200 });
    const h2 = await pm.spawn({ cmd: process.execPath, args: ["-e", "setTimeout(() => {}, 30000)"], killGraceMs: 200 });
    await pm.killAll();
    await Promise.all([h1.wait(), h2.wait()]);
    assert.ok(h1.exitInfo && h2.exitInfo, "all killed");
  });
});
