/**
 * smoke：部署器编排（内存 SshExec 桩，全离线）+ 远端装配 invoke 路由。
 */

import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { RemoteDeployer, parseProxyReady, sha256, type SshExec } from "./deployer.js";
import { startRemoteHost } from "./remote-host.js";
import { parseEntryArgs, resolvePtyModulePath, resolveRemoteDir } from "./agent-entry.js";
import { RemotePortForwardManager } from "./remote-port-forward.js";
import type { ProcessManager } from "@zero/agent-tools-core";

// ── 内存 SshExec 桩 ──

function fakeSsh(): SshExec & { files: Map<string, Buffer>; logs: string[] } {
  const files = new Map<string, Buffer>();
  const logs: string[] = [];
  return {
    files,
    logs,
    async exec(cmd: string) {
      logs.push(cmd);
      if (cmd.includes("node -v")) return "v22.20.0";
      if (cmd.includes("uname")) return "x86_64";
      if (cmd.includes("ldd")) return "ldd (Ubuntu GLIBC 2.35-0ubuntu3) 2.35";
      if (cmd.startsWith("sha256sum")) {
        const path = cmd.split(" ")[1]!;
        return `${sha256(files.get(path) ?? Buffer.alloc(0))} ${path}`;
      }
      if (cmd.includes("proxy.log")) {
        return "PROXY_READY address=127.0.0.1:41235 token=tok-abc pid=4242";
      }
      return "";
    },
    async putFile(local, remote) {
      // 模拟真实上传：内容与本地文件一致（checksum 校验的前提）
      files.set(remote, readFileSync(local));
    },
  };
}

function fakeProcessManager(): ProcessManager {
  return {
    spawn: async () => { throw new Error("not used in smoke"); },
    get: () => null,
    list: () => [],
    kill: async () => {},
    killAll: async () => {},
  };
}

async function main(): Promise<void> {
  // ── 1. PROXY_READY 解析 ──
  const ready = parseProxyReady("PROXY_READY address=127.0.0.1:41235 token=tok-abc pid=4242");
  assert.ok(ready);
  assert.equal(ready.token, "tok-abc");
  assert.equal(parseProxyReady("garbage"), null);

  // ── 2. 部署全链路（有 node 场景：免传运行时 + node-pty 小包）──
  const ssh = fakeSsh();
  const deployer = new RemoteDeployer(ssh);
  const bundlePath = join(dirname(fileURLToPath(import.meta.url)), "index.js");
  const result = await deployer.deploy({ bundlePath, ptyOnlyTarballPath: bundlePath });
  assert.equal(result.probe.result.nodeOk, true, "node 22.20 ok");
  assert.equal(result.probe.needsRuntime, false, "no runtime upload needed");
  assert.equal(result.token, "tok-abc");
  assert.ok(ssh.files.has("~/.agent-proxy/bundle/agent.cjs.new"), "bundle 上传为 .new（原子换语义）");
  assert.ok(ssh.logs.some((l) => l.includes("mv -f ~/.agent-proxy/bundle/agent.cjs.new ~/.agent-proxy/bundle/agent.cjs")), "checksum 后 mv -f 原子换");
  assert.ok(ssh.logs.some((l) => l.includes("tar xzf ~/.agent-proxy/pty.tar.gz -C ~/.agent-proxy")), "node-pty 小包解压至 node_modules 兜底位");

  // ── 3. glibc 不达标明确报错 ──
  const badSsh = fakeSsh();
  badSsh.exec = async (cmd) => {
    if (cmd.includes("ldd")) return "ldd (GNU libc) 2.17";
    if (cmd.includes("node -v")) return "none";
    if (cmd.includes("uname")) return "x86_64";
    return "";
  };
  const badDeployer = new RemoteDeployer(badSsh);
  await assert.rejects(
    () => badDeployer.deploy({ bundlePath }),
    /glibc .* < 2\.28 required|glibc check failed/,
    "glibc gate fails loudly",
  );

  // ── 4. 远端装配：invoke 路由 + onShutdown killAll ──
  let killAllCalled = false;
  const pm = fakeProcessManager();
  pm.killAll = async () => { killAllCalled = true; };
  const handle = await startRemoteHost({ process: pm }, { port: 0 });
  assert.ok(handle.token.length > 0, "remote host listening");
  await handle.shutdown("smoke done");
  assert.ok(killAllCalled, "onShutdown triggered killAll");

  // ── 5. agent-entry 纯函数（agent-host-remote-packaging 3.1）──
  // parseEntryArgs：与 proxy-agent cli.ts 同旗标
  const args = parseEntryArgs(["--port", "41000", "--bind", "127.0.0.1", "--idle-ms", "30000", "--grace-ms", "5000"]);
  assert.deepEqual(args, { port: 41000, bind: "127.0.0.1", idleTimeoutMs: 30000, gracePeriodMs: 5000 });
  assert.deepEqual(parseEntryArgs([]), {}, "无旗标 → 空对象");

  // resolveRemoteDir：相对 argv[1] 借 cwd 解析（deployer `cd dir && node bundle/agent.cjs` 场景）
  assert.equal(resolveRemoteDir("bundle/agent.cjs", "/home/u/.agent-proxy"), "/home/u/.agent-proxy");
  assert.equal(resolveRemoteDir("/abs/.agent-proxy/bundle/agent.cjs", "/tmp"), "/abs/.agent-proxy");
  assert.throws(() => resolveRemoteDir(undefined, "/tmp"), /argv\[1\]/, "缺 argv[1] 明确报错");

  // resolvePtyModulePath：current 优先 → 小包兜底 → null 诚实降级
  const existsAt = (...paths: string[]) => (p: string) => paths.includes(p);
  const cur = "/rd/runtimes/current/node_modules/node-pty";
  const pkg = "/rd/node_modules/node-pty";
  assert.equal(resolvePtyModulePath("/rd", existsAt(cur, pkg)), cur, "current 优先（版本绑定）");
  assert.equal(resolvePtyModulePath("/rd", existsAt(pkg)), pkg, "仅小包 → 小包位");
  assert.equal(resolvePtyModulePath("/rd", existsAt()), null, "两者皆无 → null（诚实降级）");

  // ── 6. RemotePortForwardManager（内存桩连接面，agent-host-remote-packaging 4.3）──
  {
    // 内存桩 SshConnection：forwardOut 模拟本地 listen（echo server 断言通道可达）
    const net = await import("node:net");
    const fakeConn = {
      async forwardOut(spec: { localPort?: number; remoteHost: string; remotePort: number }) {
        // 模拟：本地 listen 直接桥到"远端" echo server（同进程内存）
        const target = net.createServer((c) => c.pipe(c));
        await new Promise<void>((res) => target.listen(0, "127.0.0.1", res));
        const targetPort = (target.address() as { port: number }).port;
        const server = net.createServer((socket) => {
          const up = net.createConnection({ port: targetPort, host: "127.0.0.1" });
          socket.pipe(up).pipe(socket);
        });
        const localPort = await new Promise<number>((res) => server.listen(spec.localPort ?? 0, "127.0.0.1", () => res((server.address() as { port: number }).port)));
        return {
          localPort,
          close: async () => { await new Promise<void>((res) => server.close(() => res())); target.close(); },
        };
      },
    };
    const mgr = new RemotePortForwardManager(fakeConn as never);
    const pf = await mgr.open({ localPort: 0, remoteHost: "127.0.0.1", remotePort: 9999 });
    assert.ok(pf.forwardId.startsWith("pf-"), "forwardId 生成");
    assert.ok(pf.localPort > 0, "localPort 系统分配");
    assert.equal(mgr.list().length, 1, "list 含活跃转发");
    // 通道可达性：本地写 → echo 回读
    const echoed = await new Promise<string>((resolve, reject) => {
      const s = net.connect({ port: pf.localPort, host: "127.0.0.1" });
      s.on("data", (d) => { resolve(d.toString()); s.end(); });
      s.on("error", reject);
      s.write("ping");
      setTimeout(() => reject(new Error("echo timeout")), 2000);
    });
    assert.equal(echoed, "ping", "forwardOut 通道双向可达");
    assert.equal(await mgr.close(pf.forwardId), true, "close 幂等首次 true");
    assert.equal(await mgr.close(pf.forwardId), false, "close 幂等二次 false");
    assert.equal(mgr.list().length, 0, "close 后 list 清空");
  }

  // ── 7. 升级语义（agent-host-remote-packaging 5.1-5.4，D10）──
  {
    // needsRuntime=true 场景桩：无 node + manifest/session 状态可变
    const files = new Map<string, string | Buffer>(); // 远端文件系统
    let manifest = "{}";
    let session = JSON.stringify({ pid: 4242 }); // 旧 proxy 在跑（停旧分支触发前提）
    const runtimeTar = join(dirname(fileURLToPath(import.meta.url)), "index.js"); // 借真实文件过 readFileSync
    const upSsh: SshExec = {
      async exec(cmd) {
        if (cmd.includes("node -v")) return "none";
        if (cmd.includes("uname")) return "x86_64";
        if (cmd.includes("ldd")) return "ldd (Ubuntu GLIBC 2.35-0ubuntu3) 2.35";
        if (cmd.startsWith("sha256sum")) {
          const path = cmd.split(" ")[1]!.trim();
          const stored = files.get(path) ?? "";
          return `${createHash("sha256").update(stored).digest("hex")} ${path}`;
        }
        if (cmd.includes("cat ~/.agent-proxy/manifest.json")) return manifest;
        if (cmd.includes("cat ~/.agent-proxy/state/session.json")) return session;
        if (cmd.includes("kill -0 4242")) return "alive";
        if (cmd.includes("tr '\\0' ' ' < /proc/4242/cmdline")) return "node bundle/agent.cjs";
        if (cmd.includes("test -e ~/.agent-proxy/runtimes/current/node/bin/node")) return "ok";
        if (cmd.includes("ls -1t ~/.agent-proxy/runtimes")) return "v-new\nv-old\nv-older";
        if (cmd.includes("cat proxy.log")) return "PROXY_READY address=127.0.0.1:41235 token=tok-x pid=4243";
        if (cmd.startsWith("cat > ~/.agent-proxy/manifest.json")) {
          const lines = cmd.split("\n");
          manifest = lines.length >= 3 ? lines[1]!.trim() : "{}"; // heredoc 第 2 行即 JSON
          return "";
        }
        if (cmd.includes("rm -f ~/.agent-proxy/state/session.json")) { session = ""; return ""; }
        if (cmd.includes("rm -rf ~/.agent-proxy/runtimes/")) { const v = cmd.split("runtimes/")[1]!.trim(); files.delete(v); return ""; }
        return "";
      },
      async putFile(local, remote) {
        // 桩内容面：一律存本地文件真实内容（checksum 校验前提——
        // deployer 本地算 readFileSync(local)，远端算 files.get(remote)，两者必须同源）
        files.set(remote, readFileSync(local));
      },
    };
    const up = new RemoteDeployer(upSsh);
    // 首次升级部署：旧进程在跑（session pid=4242）→ 停旧 + runtime 上传 + 翻转 + 清理
    const r1 = await up.deploy({ bundlePath, runtimeTarballPath: runtimeTar, runtimeVersion: "v-new" });
    assert.equal(r1.actions.oldProcessKilled, true, "旧 proxy（pid 4242）被确定性停旧");
    assert.equal(r1.actions.runtimeUploaded, true, "runtime 上传");
    assert.equal(r1.actions.runtimeFlipped, true, "current 原子翻转");
    assert.deepEqual(r1.actions.prunedVersions, ["v-older"], "保留最近 2 版本，删 v-older");
    // 二次部署：runtimeVersion 一致 → 跳传
    manifest = JSON.stringify({ bundleSha: "x", runtimeVersion: "v-new", deployedAt: "t" });
    const r2 = await up.deploy({ bundlePath, runtimeTarballPath: runtimeTar, runtimeVersion: "v-new" });
    assert.equal(r2.actions.runtimeUploaded, false, "manifest 跳传（runtimeVersion 一致）");
    assert.equal(r2.actions.runtimeFlipped, false, "跳传时不翻转");
    // 非 x64 明确报暂不支持
    const armSsh = fakeSsh();
    armSsh.exec = async (cmd) => (cmd.includes("uname") ? "aarch64" : cmd.includes("node -v") ? "none" : cmd.includes("ldd") ? "ldd (Ubuntu GLIBC 2.35-0ubuntu3) 2.35" : "");
    await assert.rejects(() => new RemoteDeployer(armSsh).deploy({ bundlePath }), /暂不支持/, "arm64 报暂不支持");

    // ── 8. clean()（agent-host-remote-packaging 6.4 teardown 契约面）──
    {
      let killed = false;
      let dirRemoved = false;
      const cleanSsh: SshExec = {
        async exec(cmd) {
          if (cmd.includes("cat ~/.agent-proxy/state/session.json")) return JSON.stringify({ pid: 4242 });
          if (cmd.includes("kill -0 4242")) return "alive";
          if (cmd.includes("tr '\\0' ' ' < /proc/4242/cmdline")) return "node bundle/agent.cjs";
          if (cmd.includes("kill -TERM 4242")) { killed = true; return ""; }
          if (cmd.includes("kill -0 4242")) return "dead";
          if (cmd.startsWith("rm -rf ~/.agent-proxy")) { dirRemoved = true; return ""; }
          return "";
        },
        async putFile() { throw new Error("clean must not upload"); },
      };
      await new RemoteDeployer(cleanSsh).clean();
      assert.ok(killed, "clean 先确定性停旧（TERM）");
      assert.ok(dirRemoved, "clean 整目录删除");
      // 幂等：目录不存在（session cat 空）静默成功
      const emptySsh: SshExec = { async exec() { return ""; }, async putFile() { throw new Error("no upload"); } };
      await new RemoteDeployer(emptySsh).clean();
    }
  }

  console.log("host-remote smoke ok: deploy chain + remote assembly + entry pure fns + port-forward + upgrade");
  // 显式退出：§6 桩的 echo 桥接 socket 半开残留 Server 句柄，
  // 断言已全过，smoke 惯例显式 exit（catch 分支同样 exit(1)）
  process.exit(0);
}

void main().catch((error) => {
  console.error("host-remote smoke failed:", error);
  process.exit(1);
});
