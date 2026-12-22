/**
 * e2e-real-machine.mjs — 真机全链路 E2E（agent-host-remote-packaging §6，
 * host-dual-mode tasks 5.5b/5.7；Node 脚本作桌面替身，完整产品闭环随 2.13b）。
 *
 * 目标机：192.168.10.1:10022（id_ed25519，无 node / x86_64 / glibc 2.35）。
 *
 * 阶段（缺省 all 顺序执行；单阶段仅供调试——upgrade/terminal 依赖前置状态）：
 *   first    6.1 首部署全链路：clean → probe → deploy(便携运行时) → 布局断言
 *            → forwardOut 隧道 → WsManagedTransportChannel 连接 → HTTP invoke
 *            process spawn/kill 断言
 *   upgrade  6.2 升级路径：同版本跳传（runtimeUploaded=false）+ 停旧生效；
 *            换版本翻转 current；第三版本触发保留 2 版本清理；无新旧并存
 *   terminal 6.3 terminal domain：node-pty 经 modulePath 加载 → create/write/
 *            data stream(WS)/replay/kill/exit 断言；node-pty 缺失场景诚实降级
 *   teardown 6.4 clean() 清理 ~/.agent-proxy + 进程无残留
 *
 * 用法：node scripts/e2e-real-machine.mjs [first|upgrade|terminal|teardown|all]
 * 环境变量：ZERO_E2E_HOST / ZERO_E2E_PORT / ZERO_E2E_USER / ZERO_E2E_KEY
 */

import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { RemoteDeployer } from "../dist/deployer.js";
import { SshConnection } from "../dist/ssh-connection.js";
import { WsManagedTransportChannel } from "@zero/agent-transport";

const HOST = process.env.ZERO_E2E_HOST ?? "192.168.10.1";
const PORT = Number(process.env.ZERO_E2E_PORT ?? 10022);
const USER = process.env.ZERO_E2E_USER ?? "root";
const KEY = (process.env.ZERO_E2E_KEY ?? "~/.ssh/id_ed25519").replace(/^~/, homedir());
const DIR = "~/.agent-proxy";
const DIST = join(dirname(fileURLToPath(import.meta.url)), "..", "dist-remote");
const BUNDLE = join(DIST, "agent.cjs");
const RUNTIME_TAR = join(DIST, "runtime-v22.20.0-linux-x64.tar.gz");
const PTY_TAR = join(DIST, "node-pty-v1.1.0-beta34-linux-x64.tar.gz");
const RUNTIME_VERSION = "v22.20.0";

const phase = process.argv[2] ?? "all";
const t0 = Date.now();
const log = (...a) => console.log("[e2e]", Math.round((Date.now() - t0) / 1000) + "s", ...a);

// 全局硬超时兜底：ssh channel 被远端常驻进程持住写端时 exec 永不 resolve
// （真机实证卡死点）——10 分钟无进展强制退出，防 E2E 挂死无输出
const HARD_TIMEOUT_MS = 10 * 60_000;
setTimeout(() => {
  console.error(`[e2e] HARD TIMEOUT（${HARD_TIMEOUT_MS / 60_000}min）——疑似 ssh channel 被远端进程持住，强制退出`);
  process.exit(2);
}, HARD_TIMEOUT_MS).unref?.();

function timeout(ms, label) {
  return new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout: ${label}`)), ms));
}

/** HTTP invoke（经 forwardOut 隧道；__route 信封约定见 HostAssembly.attachToProxy） */
async function invoke(base, token, domain, action, args) {
  const res = await fetch(`http://${base}/invoke`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ requestId: randomUUID(), params: { __route: { domain, action }, args } }),
  });
  const json = await res.json();
  if (!json.ok) {
    const err = new Error(`invoke ${domain}.${action} failed: ${JSON.stringify(json.error)}`);
    err.remote = json.error;
    throw err;
  }
  return json.data;
}

/** 建隧道 + WS 通道连接（桌面替身连接路径） */
async function connectThrough(conn, proxyAddress, token) {
  const proxyPort = Number(proxyAddress.split(":")[1]);
  const fwd = await conn.forwardOut({ remoteHost: "127.0.0.1", remotePort: proxyPort });
  const localAddress = `127.0.0.1:${fwd.localPort}`;
  const channel = new WsManagedTransportChannel({ token });
  const caps = await channel.connect({ media: "websocket", address: localAddress });
  assert.ok(caps.primitives.includes("stream"), "能力协商含 stream");
  assert.ok(channel.isConnected, "WS 通道已连接（经 SSH 隧道）");
  return { fwd, channel, localAddress };
}

/** 在通道底层 ws 上旁挂监听收集 stream 事件（WsManagedTransportChannel 未暴露
 *  message 面——E2E 旁挂验证协议路径；产品消费面归 2.13b 宿主装配） */
function collectStreamEvents(channel, requestId) {
  const events = [];
  const ws = channel.ws;
  const handler = (raw) => {
    try {
      const msg = JSON.parse(String(raw));
      if (msg.requestId === requestId) events.push(msg);
    } catch { /* 非 JSON 忽略 */ }
  };
  ws.on("message", handler);
  return { events, detach: () => ws.off("message", handler) };
}

async function main() {
  const conn = new SshConnection({ host: HOST, port: PORT, username: USER, privateKeyPath: KEY });
  await conn.connect();
  const deployer = new RemoteDeployer(conn);
  const exec = (cmd) => conn.exec(cmd);

  // ═══ 6.1 首部署全链路 ═══
  if (phase === "all" || phase === "first") {
    log("═══ 6.1 首部署全链路 ═══");
    await deployer.clean(); // 确保干净起点（幂等）

    const probe = await deployer.probe();
    assert.equal(probe.result.nodeVersion, null, `真机无 node（实测 ${probe.result.nodeVersion}）`);
    assert.equal(probe.result.arch, "x64", "x86_64 → x64");
    assert.equal(probe.result.glibcOk, true, `glibc ${probe.result.glibcVersion} ≥ 2.28`);
    assert.equal(probe.needsRuntime, true, "needsRuntime=true → 便携运行时");

    const r1 = await deployer.deploy({ bundlePath: BUNDLE, runtimeTarballPath: RUNTIME_TAR, runtimeVersion: RUNTIME_VERSION });
    assert.equal(r1.actions.runtimeUploaded, true, "首部署上传运行时");
    assert.equal(r1.actions.runtimeFlipped, true, "current 原子翻转");
    assert.equal(r1.actions.oldProcessKilled, false, "首次部署无停旧");
    assert.deepEqual(r1.actions.prunedVersions, [], "首部署无版本清理");
    log(`  deploy ✓ address=${r1.address} pid=${r1.pid}`);
    log(`  时序诊断: local=${new Date().toISOString()} remote=${(await exec("date -u +'%Y-%m-%dT%H:%M:%SZ'")).trim()} procNow=${(await exec("pgrep -c -f agent\\.cjs || echo 0")).trim()}`);

    // 布局断言（spec ssh-profile「部署目录与状态归位」）
    assert.ok((await exec(`test -e ${DIR}/bundle/agent.cjs && echo y`)).includes("y"), "bundle/agent.cjs");
    assert.ok((await exec(`test -e ${DIR}/runtimes/current/node/bin/node && echo y`)).includes("y"), "current/node/bin/node");
    assert.ok((await exec(`test -e ${DIR}/runtimes/current/node_modules/node-pty/build/Release/pty.node && echo y`)).includes("y"), "pty.node 就位");
    const manifest = JSON.parse(await exec(`cat ${DIR}/manifest.json`));
    assert.equal(manifest.runtimeVersion, RUNTIME_VERSION, "manifest.runtimeVersion");
    assert.equal(manifest.bundleSha, createHash("sha256").update(readFileSync(BUNDLE)).digest("hex"), "manifest.bundleSha 与本地一致");
    assert.ok(manifest.deployedAt, "manifest.deployedAt");
    // session.json 轮询等待（PROXY_READY 屏障语义验证点：正常应立即就绪；
    // 轮询仅为诊断容错——若超时说明屏障失效，诊断输出会暴露根因）
    let sessionPerm = "";
    for (let i = 0; i < 10; i++) {
      sessionPerm = (await exec(`stat -c '%a' ${DIR}/state/session.json 2>/dev/null`)).trim();
      if (sessionPerm === "600") break;
      await new Promise((r) => setTimeout(r, 500));
    }
    if (sessionPerm !== "600") {
      const dump = [
        `localNow=${new Date().toISOString()}`,
        `remoteNow=${(await exec("date -u +'%Y-%m-%dT%H:%M:%SZ'")).trim()}`,
        `proc=${(await exec("pgrep -c -f agent\\.cjs || echo 0")).trim()}`,
        `stateDir=${(await exec(`ls -la --time-style=full-iso ${DIR}/state/ 2>&1`)).trim()}`,
        `proxyLog=${(await exec(`cat ${DIR}/proxy.log 2>/dev/null`)).trim()}`,
      ].join(" | ");
      throw new Error(`session.json 未就绪（轮询 5s 超时）: ${dump}`);
    }
    assert.equal(sessionPerm, "600", `session.json 0600（实测 ${sessionPerm}）`);
    const session = JSON.parse(await exec(`cat ${DIR}/state/session.json`));
    assert.equal(session.pid, r1.pid, "session.json pid 与 PROXY_READY 一致");
    log("  布局断言 ✓");
    // 隧道 + WS 通道 + domain invoke（process spawn/kill）
    const { fwd, channel, localAddress } = await connectThrough(conn, r1.address, r1.token);
    log(`  隧道 ${localAddress} → ${r1.address} ✓ WS 连接 ✓`);

    const spawned = await invoke(localAddress, r1.token, "process", "spawn", { cmd: "sleep", args: ["37"] });
    assert.ok(spawned.id, "process.spawn 返回 id");
    assert.ok(spawned.pid > 0, "process.spawn 返回 pid");
    const listed = await invoke(localAddress, r1.token, "process", "list", {});
    assert.ok(listed.some((p) => p.id === spawned.id), "process.list 含新进程");
    await invoke(localAddress, r1.token, "process", "kill", { id: spawned.id });
    const after = await invoke(localAddress, r1.token, "process", "get", { id: spawned.id });
    assert.ok(after.exitInfo, "kill 后 exitInfo 有值（exited）");
    log("  process domain spawn/kill ✓");

    await channel.disconnect("phase first done");
    await fwd.close();
    // proxy 留着跑（grace 60s 内进入 upgrade 阶段 → 停旧分支可断言）
  }

  // ═══ 6.2 升级路径 ═══
  if (phase === "all" || phase === "upgrade") {
    log("═══ 6.2 升级路径 ═══");
    // ② 同版本跳传 + 停旧（6.1 留下的 proxy 在跑）
    const r2 = await deployer.deploy({ bundlePath: BUNDLE, runtimeTarballPath: RUNTIME_TAR, runtimeVersion: RUNTIME_VERSION });
    assert.equal(r2.actions.oldProcessKilled, true, "旧 proxy（6.1 部署）被确定性停旧");
    assert.equal(r2.actions.runtimeUploaded, false, "manifest 跳传（runtimeVersion 一致）");
    assert.equal(r2.actions.runtimeFlipped, false, "跳传不翻转");
    log("  同版本跳传 + 停旧 ✓");

    // ③ 换版本：上传 + 翻转（版本目录 v-b）
    const r3 = await deployer.deploy({ bundlePath: BUNDLE, runtimeTarballPath: RUNTIME_TAR, runtimeVersion: `${RUNTIME_VERSION}-b` });
    assert.equal(r3.actions.runtimeUploaded, true, "版本变更 → 重新上传");
    assert.equal(r3.actions.runtimeFlipped, true, "版本变更 → 翻转 current");
    assert.equal(r3.actions.oldProcessKilled, true, "停旧（r2 的 proxy）");
    const cur3 = (await exec(`readlink ${DIR}/runtimes/current`)).trim();
    assert.ok(cur3.endsWith(`${RUNTIME_VERSION}-b`), `current → v-b（实测 ${cur3}）`);
    log("  换版本翻转 ✓");

    // ④ 第三版本：触发保留 2 版本清理
    const r4 = await deployer.deploy({ bundlePath: BUNDLE, runtimeTarballPath: RUNTIME_TAR, runtimeVersion: `${RUNTIME_VERSION}-c` });
    assert.equal(r4.actions.runtimeFlipped, true, "第三版本翻转");
    assert.deepEqual(r4.actions.prunedVersions, [RUNTIME_VERSION], `保留最近 2 版本，删最旧（实测 ${JSON.stringify(r4.actions.prunedVersions)}）`);
    const versions = (await exec(`ls -1 ${DIR}/runtimes | grep -v current`)).trim().split("\n").sort();
    assert.deepEqual(versions, [`${RUNTIME_VERSION}-b`, `${RUNTIME_VERSION}-c`], "runtimes/ 恰剩 2 版本");
    log("  版本清理 ✓");

    // 无新旧并存：wrapper 启动形状是三层（bash/sh/node），bash/sh 的 cmdline
    // 以 proxy.log 结尾、只有 node 以 bundle/agent.cjs 结尾——精确匹配 node 进程；
    // [b] 括号技巧防 pgrep 自匹配；pgrep -c 恒有数字输出（勿加 || echo 0）
    const procCount = Number((await exec(`pgrep -c -f '[b]undle/agent\\.cjs$'`)).trim());
    assert.ok(Number.isFinite(procCount) && procCount === 1, `无新旧并存（实测 node 代理 ${procCount} 个，须恰 1）`);
    const liveSession = JSON.parse(await exec(`cat ${DIR}/state/session.json`));
    const cmdline = (await exec(`tr '\\0' ' ' < /proc/${liveSession.pid}/cmdline`)).trim();
    assert.ok(cmdline.includes("node") && cmdline.includes("agent.cjs"), "session.json pid 指向在跑的新 proxy");
    const manifest4 = JSON.parse(await exec(`cat ${DIR}/manifest.json`));
    assert.equal(manifest4.runtimeVersion, `${RUNTIME_VERSION}-c`, "manifest 更新为最新版本");
    log("  无新旧并存 + manifest 更新 ✓");
  }

  // ═══ 6.3 terminal domain ═══
  if (phase === "all" || phase === "terminal") {
    log("═══ 6.3 terminal domain ═══");
    // 单跑 terminal 时远端可能是任意状态：先按当前 manifest 版本对齐（跳传快速路径），
    // all 链时 6.2 已把版本推到 -c，这里同版本 → 跳传断言成立
    const curManifest = JSON.parse(await exec(`cat ${DIR}/manifest.json 2>/dev/null || echo '{}'`).catch(() => "{}"));
    const ver = curManifest.runtimeVersion ?? RUNTIME_VERSION;
    const rt = await deployer.deploy({ bundlePath: BUNDLE, runtimeTarballPath: RUNTIME_TAR, runtimeVersion: ver });
    assert.equal(rt.actions.runtimeUploaded, false, `同版本跳传（快速路径，ver=${ver}）`);
    const { fwd, channel, localAddress } = await connectThrough(conn, rt.address, rt.token);

    // create → node-pty 经 modulePath（runtimes/current/node_modules/node-pty）加载
    const term = await invoke(localAddress, rt.token, "terminal", "create", { shell: "bash", cols: 80, rows: 24 });
    assert.ok(term.terminalId, "terminal.create 返回 terminalId（node-pty 加载成功）");
    const listed = await invoke(localAddress, rt.token, "terminal", "list", {});
    assert.ok(listed.some((t) => t.terminalId === term.terminalId && t.alive), "terminal.list 含新会话");

    // data stream 经 WS 回传：write → 事件信封 {type:"data",chunk}
    const requestId = randomUUID();
    const stream = collectStreamEvents(channel, requestId);
    channel.requestStream(requestId, "terminal", "data", { terminalId: term.terminalId });
    await invoke(localAddress, rt.token, "terminal", "write", { terminalId: term.terminalId, data: "echo ZERO_E2E_MARKER_$((41+1))\n" });
    const marker = "ZERO_E2E_MARKER_42";
    await Promise.race([
      (async () => {
        for (let i = 0; i < 200; i++) {
          const hit = stream.events.find((e) => e.type === "data" && e.payload?.type === "data" && e.payload.chunk.includes(marker));
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error(`data stream 未回传 marker（events=${JSON.stringify(stream.events.slice(0, 5))}）`);
      })(),
      timeout(15_000, "data stream marker"),
    ]);
    log("  write → WS data stream 回传 ✓");

    // resize + replay（缓冲回看）
    await invoke(localAddress, rt.token, "terminal", "resize", { terminalId: term.terminalId, cols: 100, rows: 30 });
    const replay = await invoke(localAddress, rt.token, "terminal", "replay", { terminalId: term.terminalId });
    assert.ok(replay.data.includes(marker), "replay 缓冲含 marker");
    assert.ok(replay.nextByte > 0, "replay nextByte 游标推进");

    // kill → exit 事件（信封 {type:"exit",info}）
    await invoke(localAddress, rt.token, "terminal", "kill", { terminalId: term.terminalId });
    await Promise.race([
      (async () => {
        for (let i = 0; i < 100; i++) {
          const hit = stream.events.find((e) => e.type === "data" && e.payload?.type === "exit");
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error("exit 事件未回传");
      })(),
      timeout(10_000, "terminal exit event"),
    ]);
    stream.detach();
    log("  kill → exit 事件 ✓");

    // 降级断言：无 node-pty 布局的手动实例（假 HOME 隔离 session/secrets）。
    // 清场：上次中断（Ctrl+C）不清远端，残留实例/单元会干扰本轮
    await exec(`systemctl stop zero-e2e-degraded.service 2>/dev/null; pkill -f 'agent\\.cjs --port 0' 2>/dev/null; sleep 0.3; rm -rf /tmp/zero-e2e-degraded /tmp/zero-e2e-degraded-home; true`);
    await exec(`mkdir -p /tmp/zero-e2e-degraded/bundle /tmp/zero-e2e-degraded-home`);
    await exec(`cp ${DIR}/bundle/agent.cjs /tmp/zero-e2e-degraded/bundle/`);
    // systemd-run 启动（真机实证三要点）：
    // ① 脱离 ssh session scope——logind 在后续 SSH 连接触发旧 scope 清理时收编
    //    scope 内残留进程（wrapper/setsid 形状均死于该机制）；systemd-run 落 system.slice
    // ② HOME 经 Environment= 显式覆盖（假 HOME 隔离 session/secrets；systemd-run
    //    不继承 shell 的 HOME= 前缀赋值）
    // ③ PROXY_READY 从 journal 读（systemd-run 的 stdout 归 journal 不落 degraded.log）
    await exec(`systemd-run --quiet --unit=zero-e2e-degraded --property=KillMode=process --property=Environment=HOME=/tmp/zero-e2e-degraded-home --working-directory=/tmp/zero-e2e-degraded /root/.agent-proxy/runtimes/current/node/bin/node bundle/agent.cjs --port 0 --idle-ms 300000 2>/dev/null; true`);
    // PROXY_READY 轮询（journal，取最后一条——unit 名复用时 journal 累积历史
    // 条目，正则首匹配会拿到旧实例的已死端口/token，真机实证坑）
    let degradedReady = null;
    for (let i = 0; i < 30 && !degradedReady; i++) {
      const logText = await exec(`journalctl -q -u zero-e2e-degraded --no-pager 2>/dev/null`).catch(() => "");
      const entries = [...logText.matchAll(/PROXY_READY address=([\d.]+:\d+) token=(\S+) pid=(\d+)/g)];
      degradedReady = entries.at(-1);
      if (!degradedReady) await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(degradedReady, "降级实例启动（PROXY_READY）");
    const degraded = { address: degradedReady[1], token: degradedReady[2], pid: Number(degradedReady[3]) };
    const dfwd = await conn.forwardOut({ remoteHost: "127.0.0.1", remotePort: Number(degraded.address.split(":")[1]) });
    const dAddress = `127.0.0.1:${dfwd.localPort}`;
    // 先探测可达性（fetch failed 时现场诊断：实例存活/端口监听/远端直连）
    let degradedErr = null;
    try {
      await invoke(dAddress, degraded.token, "terminal", "create", { shell: "bash" });
    } catch (err) {
      degradedErr = err;
    }
    if (degradedErr && (degradedErr.remote?.message ?? degradedErr.message).includes("fetch failed")) {
      const diag = [
        `pidAlive=${(await exec(`kill -0 ${degraded.pid} 2>/dev/null && echo yes || echo no`)).trim()}`,
        `listen=${(await exec(`ss -tln 2>/dev/null | grep ':${degraded.address.split(":")[1]}' | head -1`)).trim() || "(no-listen)"}`,
        `remoteCurl=${(await exec(`curl -s -o /dev/null -w '%{http_code}' -X POST http://${degraded.address}/invoke 2>&1`)).trim()}`,
      ];
      throw new Error(`降级实例经隧道不可达（fetch failed）: ${diag.join(" | ")}`);
    }
    assert.ok(degradedErr, "terminal.create 必须报错（node-pty 缺失）");
    {
      const msg = degradedErr.remote?.message ?? degradedErr.message;
      assert.ok(msg.includes("node-pty"), `降级报错含 node-pty（实测 ${msg}）`);
    }
    log("  node-pty 缺失诚实降级 ✓");
    await exec(`systemctl stop zero-e2e-degraded.service 2>/dev/null; systemctl reset-failed zero-e2e-degraded.service 2>/dev/null; true`);
    await exec(`rm -rf /tmp/zero-e2e-degraded /tmp/zero-e2e-degraded-home`);
    await dfwd.close();
    await channel.disconnect("phase terminal done");
    await fwd.close();
  }

  // ═══ 6.4 teardown ═══
  if (phase === "all" || phase === "teardown") {
    log("═══ 6.4 teardown ═══");
    await deployer.clean();
    const dirGone = (await exec(`test -d ${DIR} && echo present || echo gone`)).trim();
    assert.equal(dirGone, "gone", "~/.agent-proxy 已清理");
    // 无残留：[b] 括号技巧防 pgrep 自匹配（bash -c 的 cmdline 含模式串自身）；
    // pgrep -c 无匹配时自身输出 0（exit 1）——勿加 || echo 0（会双行 0\n0 → NaN）
    const leftover = Number((await exec(`pgrep -c -f '[b]undle/agent\\.cjs$'`)).trim());
    assert.ok(Number.isFinite(leftover) && leftover === 0, `无 agent.cjs 进程残留（实测 ${leftover}）`);
    const tmpGone = (await exec(`test -d /tmp/zero-e2e-degraded && echo present || echo gone`)).trim();
    assert.equal(tmpGone, "gone", "降级实例临时目录已清理");
    const unitGone = (await exec(`systemctl status zero-e2e-degraded.service 2>&1 | head -1`)).includes("could not be found") || !(await exec(`systemctl is-active zero-e2e-degraded.service 2>/dev/null`)).trim().includes("active");
    assert.ok(unitGone, "降级 systemd unit 已停止");
    log("  真机状态无残留 ✓");
  }

  await conn.close();
  log(`E2E ${phase} 全部断言通过 ✓`);
}

main().catch((error) => {
  console.error("[e2e] FAILED:", error);
  process.exit(1);
});
