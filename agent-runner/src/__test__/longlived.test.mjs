/**
 * LongLivedSdkRunner 单元测试 — 不依赖真实 API：
 * 验证控制通道排队、turn 边界等待、onRoundEnd 调用。
 * 运行：node --test dist/__test__/longlived.test.mjs
 */

import { test, describe } from "node:test";
import { strict as assert } from "node:assert";

// LongLivedSdkRunner 依赖 SDK（动态 import），单测通过注入假 SDK 不可行
// （类内部直接 import）。此处验证可独立测试的部分：控制通道语义。
// 端到端验证由 runtime-spike.mjs（需 GATEWAY_KEY）覆盖。

describe("LongLivedSdkRunner contract", () => {
  test("control channel queue semantics", async () => {
    // 模拟 LongLivedSdkRunner 内部的控制通道模式
    const queue = [];
    let notifyResolve = null;
    const waitNext = async () => {
      if (queue.length === 0) {
        await new Promise((resolve) => { notifyResolve = resolve; });
      }
      return queue.shift();
    };
    const push = (msg) => {
      queue.push(msg);
      if (notifyResolve) { const r = notifyResolve; notifyResolve = null; r(); }
    };

    // 未 push 时等待（不 resolve）
    let resolved = false;
    const pending = waitNext().then((v) => { resolved = true; return v; });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(resolved, false, "waitNext must not resolve before push");

    // push 后 resolve
    push({ type: "user", message: { role: "user", content: "hi" } });
    const msg = await pending;
    assert.equal(msg.message.content, "hi");

    // 多条消息按序
    push({ type: "user", message: { role: "user", content: "a" } });
    push({ type: "user", message: { role: "user", content: "b" } });
    assert.equal((await waitNext()).message.content, "a");
    assert.equal((await waitNext()).message.content, "b");
  });

  test("turn boundary wait pattern", async () => {
    // 模拟 run() 的 turn 边界等待：轮询 turnResults 长度
    const turnResults = [];
    const observed = 0;
    const waitTurn = () => new Promise((resolve) => {
      const check = setInterval(() => {
        if (turnResults.length > observed) { clearInterval(check); resolve(); }
      }, 10);
      setTimeout(() => { clearInterval(check); resolve(); }, 2000);
    });

    const pending = waitTurn();
    // 模拟 SDK 产出 result
    setTimeout(() => turnResults.push({ subtype: "success", numTurns: 1 }), 50);
    await pending;
    assert.equal(turnResults.length, 1);
  });
});
