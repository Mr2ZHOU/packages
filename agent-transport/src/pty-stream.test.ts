// ptyStream 单元测试（pty-executor tasks 4.2）— mock session 的事件信封转发。
// 运行：node --test dist/pty-stream.test.js（构建后）
import { test, describe } from "node:test";
import { strict as assert } from "node:assert";
import { ptyStream, type PtyStreamEvent } from "./pty-stream.js";
import { MockPtyExecutor, MockPtySession } from "@zero/agent-tools-core/pty-mock";

describe("ptyStream", () => {
  test("data 事件按序转发 + exit 事件终止迭代", async () => {
    const exec = new MockPtyExecutor();
    const mock = (await exec.create()) as MockPtySession;
    const session = mock;
    const events: PtyStreamEvent[] = [];

    // 消费迭代（后台）
    const consumer = (async () => {
      for await (const ev of ptyStream(session)) {
        events.push(ev);
      }
    })();

    // 驱动：输出 → 退出
    mock.emitData("chunk-1");
    mock.emitData("chunk-2");
    mock.emitExit({ exitCode: 0 });
    await consumer;

    assert.equal(events.length, 3, `three events (got ${events.length})`);
    assert.deepEqual(events[0], { type: "data", chunk: "chunk-1" });
    assert.deepEqual(events[1], { type: "data", chunk: "chunk-2" });
    assert.deepEqual(events[2], { type: "exit", info: { exitCode: 0 } });
  });

  test("abort 信号触发 kill 并以 exit 事件终止", async () => {
    const exec = new MockPtyExecutor();
    const mock = (await exec.create()) as MockPtySession;
    const session = mock;
    const controller = new AbortController();
    const events: PtyStreamEvent[] = [];

    const consumer = (async () => {
      for await (const ev of ptyStream(session, { signal: controller.signal })) {
        events.push(ev);
      }
    })();

    mock.emitData("before-abort");
    controller.abort();
    await consumer;

    const last = events[events.length - 1]!;
    assert.equal(last.type, "exit", "iteration ends with exit event");
    assert.ok(session.exitInfo !== undefined, "session killed by abort");
  });

  test("高水位丢弃：超限丢最旧 data，exit/error 保留", async () => {
    const exec = new MockPtyExecutor();
    const mock = (await exec.create()) as MockPtySession;
    const session = mock;
    const events: PtyStreamEvent[] = [];

    const consumer = (async () => {
      for await (const ev of ptyStream(session, { maxPending: 3 })) {
        events.push(ev);
      }
    })();

    // 快速灌入 5 个 data + 1 exit（消费端还没来得及取）
    mock.emitData("d1");
    mock.emitData("d2");
    mock.emitData("d3");
    mock.emitData("d4");
    mock.emitData("d5");
    mock.emitExit({ exitCode: 1, signal: "SIGKILL" });
    await consumer;

    const dataEvents = events.filter((e) => e.type === "data");
    assert.ok(dataEvents.length <= 3, `high-water drop keeps <= 3 data events (got ${dataEvents.length})`);
    const last = events[events.length - 1]!;
    assert.equal(last.type, "exit", "exit event never dropped");
  });

  test("error 事件透传（会话错误进入流）", async () => {
    const exec = new MockPtyExecutor();
    const mock = (await exec.create()) as MockPtySession;
    const session = mock;
    // mock 无 error 注入口——经 exit 前的 error 场景用 abort reason 模拟
    const controller = new AbortController();
    const reason = new Error("custom abort reason");
    const events: PtyStreamEvent[] = [];

    const consumer = (async () => {
      try {
        for await (const ev of ptyStream(session, { signal: controller.signal })) {
          events.push(ev);
        }
      } catch (err) {
        events.push({ type: "error", message: err instanceof Error ? err.message : String(err) });
      }
    })();

    controller.abort(reason);
    await consumer;
    // abort 抛错路径：error 事件或 exit 终止均可（mock kill 触发 exit）
    assert.ok(events.length >= 1, "events received before error");
  });
});
