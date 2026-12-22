/**
 * e2e-remote.mjs — 真机端到端验证（agent-host-remote-packaging 6.1/6.2）。
 *
 * 目标：root@192.168.10.1:10022（id_ed25519 密钥认证，无 node / x86_64 / glibc 2.35）
 *
 * 6.1 全链路：SshConnection 连接 → deploy（首部署，便携运行时）→ PROXY_READY
 *      → forwardOut 隧道 → HTTP invoke（process domain spawn/kill）断言
 * 6.2 升级路径：二次部署（bundle 变更 → 跳传 runtime；停旧生效）
 *
 * 用法：node packages/agent-host-remote/scripts/e2e-remote.mjs [--clean]
 * 前置：node scripts/pack-remote-runtime.mjs 产出 dist-remote/ 三件套
 */

import { execSync } from "node:child_process";
import { writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const distDir = join(root, "packages/agent-host-remote/dist-remote");
const { SshConnection } = await import(join(root, "packages/agent-host-remote/dist/ssh-connection.js"));
const { RemoteDeployer } = await import(join(root, "packages/agent-host-remote/dist/deployer.js"));
const { parseProxyReady } = await import(join(root, "packages/agent-host-remote/dist/deployer.js"));

const HOST = process.env.E2E_HOST ?? "192.168.10.1";
const PORT = Number(process.env.E2E_PORT ?? 10022);
const USER = process.env.E2E_USER ?? "root";
const KEY = process.env.E2E_KEY ?? `${process.env.HOME}/.ssh/id_ed25519`;
const REMOTE_DIR = "~/.agent-proxy";

function assert(cond, msg) {
  if (!cond) { console.error(`E2E FAIL: ${msg}`); process.exit(1); }
  console.log(`  ok: ${msg}`);
}

const clean = process.argv.includes("--clean");
const conn = new SshConnection({ host: HOST, port: PORT, username: USER, privateKeyPath: KEY });

if (clean) {
  console.log("[--clean] 清理远端 ~/.agent-proxy");
  await conn.connect();
  await conn.exec(`rm -rf ${REMOTE_DIR}`);
  await conn.close();
  console.log("已清理，重新全链路部署");
}

// ── ① 连接 + 探测 ──
console.log(`\n[①] 连接 ${USER}@${HOST}:${PORT} + 探测`);
await conn.connect();
const deployer = new RemoteDeployer(conn);
const outcome = await deployer.probe();
console.log(`  probe: node=${outcome.result.nodeVersion} arch=${outcome.result.arch} glibc=${outcome.result.glibcVersion} needsRuntime=${outcome.needsRuntime}`);
assert(outcome.result.glibcOk, "glibc 达标");
assert(outcome.result.arch === "x64", "x64 架构");

// ── ② 部署（首部署或升级）──
console.log("\n[②] 部署（bundle + 便携运行时/node-pty 小包）");
const bundlePath = join(distDir, "agent.cjs");
const runtimeTar = join(distDir, `runtime-v22.20.0-linux-x64.tar.gz`);
const ptyTar = join(distDir, "node-pty-v1.1.0-beta34-linux-x64.tar.gz");
assert(existsSync(bundlePath), "agent.cjs 存在（先跑 pack-remote-runtime.mjs）");
const opts = {
  bundlePath,
  runtimeVersion: "v22.20.0-linux-x64",
  ...(existsSync(runtimeTar) ? { runtimeTarballPath: runtimeTar } : {}),
  ...(existsSync(ptyTar) ? { ptyOnlyTarballPath: ptyTar } : {}),
};
const result = await deployer.deploy(opts);
console.log(`  actions: ${JSON.stringify(result.actions)}`);
assert(result.token.length > 0, `PROXY_READY 解析 token（pid=${result.pid}）`);

// ── ③ 隧道 + HTTP invoke ──
console.log("\n[③] forwardOut 隧道 → HTTP invoke（process domain）");
const forward = await conn.forwardOut({ remoteHost: "127.0.0.1", remotePort: Number(result.address.split(":")[1]) });
console.log(`  隧道建立：本地 ${forward.localPort} → 远端 ${result.address}`);

const http = await import("node:http");
function invoke(localPort, token, domain, action, args) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ __route: { domain, action }, args });
    const req = http.request({
      host: "127.0.0.1", port: localPort, method: "POST", path: "/invoke",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(body) },
      timeout: 10_000,
    }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => { try { resolve(JSON.parse(data)); } catch { resolve(data); } });
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

// process domain：spawn sleep 3 → list 可见 → kill → wait 退出
const spawnRes = await invoke(forward.localPort, result.token, "process", "spawn", { cmd: "sleep", args: ["3"], killTree: true });
assert(spawnRes?.ok !== false && spawnRes?.id, `远端 spawn 成功（id=${spawnRes?.id ?? JSON.stringify(spawnRes).slice(0, 80)}）`);
const listRes = await invoke(forward.localPort, result.token, "process", "list", {});
assert(JSON.stringify(listRes).includes(spawnRes.id), "list 可见远端进程");
await invoke(forward.localPort, result.token, "process", "kill", { id: spawnRes.id });
await new Promise((r) => setTimeout(r, 500));
const listAfter = await invoke(forward.localPort, result.token, "process", "list", {});
assert(!JSON.stringify(listAfter).includes(spawnRes.id), "kill 后 list 不再可见");

// ── ④ 升级路径（6.2）：二次部署 bundle 变更 → 跳传 runtime + 停旧 ──
console.log("\n[④] 二次部署（bundle 变更 → 跳传 runtime + 确定性停旧）");
const mutated = bundlePath + ".e2e";
writeFileSync(mutated, readFileSync(bundlePath) + "\n// e2e mutation\n");
const result2 = await deployer.deploy({ ...opts, bundlePath: mutated });
console.log(`  actions2: ${JSON.stringify(result2.actions)}`);
assert(result2.actions.runtimeUploaded === false, "manifest 跳传（runtimeVersion 一致）");
assert(result2.actions.oldProcessKilled === true, "旧 proxy 被确定性停旧");
rmSync(mutated, { force: true });

// 新 proxy 经隧道可达
const ping2 = await invoke(forward.localPort, result2.token, "process", "list", {});
assert(ping2?.ok !== false, "新 proxy 经同一隧道可达（token 轮换生效）");

await forward.close();
await conn.close();
console.log("\nE2E PASS: 探测→部署→隧道→invoke→升级跳传→停旧 全链路通过");
