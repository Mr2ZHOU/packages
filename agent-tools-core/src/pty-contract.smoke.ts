/**
 * pty-contract smoke — 接口形状位 + 三态生命周期断言（pty-executor tasks 1.2）。
 */
import type { PtyExecutor, PtySession } from "./pty-contract.js";
import { MockPtyExecutor } from "./pty-mock.js";

// 形状位：MockPtyExecutor 满足契约（编译期断言）
const executor: PtyExecutor = new MockPtyExecutor();
void executor;

// 运行位：三态生命周期
{
  const exec = new MockPtyExecutor();
  const session = (await exec.create()) as PtySession;

  // running
  if (session.exitInfo !== undefined) throw new Error("fresh session must be running");
  let got = "";
  session.onData((c) => (got += c));
  (session as import("./pty-mock.js").MockPtySession).emitData("hello ");
  (session as import("./pty-mock.js").MockPtySession).emitData("world");

  // replay（running 会话可用——重连通用机制）
  const r1 = await exec.replay(session.terminalId);
  if (!r1 || r1.data !== "hello world") throw new Error("replay running failed");
  const r2 = await exec.replay(session.terminalId, 6);
  if (!r2 || r2.data !== "world") throw new Error("replay incremental failed");

  // exited：缓冲保留，write 静默，list alive false
  (session as import("./pty-mock.js").MockPtySession).emitExit({ exitCode: 0 });
  const exitInfo = session.exitInfo as unknown as import("./pty-contract.js").PtyExitInfo;
  if (exitInfo.exitCode !== 0) throw new Error("exitInfo must be set after exit");
  session.write("ignored"); // 不抛错
  const list = await exec.list();
  if (list.length !== 1 || list[0]!.alive !== false) throw new Error("exited session must be listed alive:false");
  const r3 = await exec.replay(session.terminalId);
  if (!r3 || r3.data !== "hello world") throw new Error("replay after exit failed");

  // disposed：缓冲释放，list/get/replay 全空
  if ((await session.dispose()) !== true) throw new Error("first dispose must return true");
  if ((await session.dispose()) !== false) throw new Error("second dispose must return false");
  if ((await exec.get(session.terminalId)) !== null) throw new Error("disposed session get must be null");
  if ((await exec.replay(session.terminalId)) !== null) throw new Error("disposed session replay must be null");
  if ((await exec.list()).length !== 0) throw new Error("disposed session must be removed from list");
  void got;
}

console.log("ℹ smoke pass: pty contract (shapes + three-state lifecycle + replay)");
