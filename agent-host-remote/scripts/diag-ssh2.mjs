/**
 * diag-ssh2.mjs — 最小诊断：ssh2 通道与 OpenSSH 是否同一视图 + 代理启动后状态可见性。
 * 用后即删（临时诊断脚本）。
 */
import { SshConnection } from "../dist/ssh-connection.js";
import { homedir } from "node:os";

const conn = new SshConnection({
  host: process.env.ZERO_E2E_HOST ?? "192.168.10.1",
  port: Number(process.env.ZERO_E2E_PORT ?? 10022),
  username: "root",
  privateKeyPath: (process.env.ZERO_E2E_KEY ?? "~/.ssh/id_ed25519").replace(/^~/, homedir()),
});
await conn.connect();
const exec = (c) => conn.exec(c);

console.log("== ① ssh2 写 marker，ssh2 自读 ==");
console.log("write:", JSON.stringify(await exec("echo hello-diag > /tmp/diag-marker.txt && echo WROTE")));
console.log("read :", JSON.stringify(await exec("cat /tmp/diag-marker.txt 2>&1; stat -c '%i' /tmp/diag-marker.txt 2>&1")));
console.log("hostname:", JSON.stringify(await exec("hostname; cat /proc/self/cgroup | head -1")));

console.log("== ② ssh2 启动 proxy（deployer 同款命令），同连接轮询 ==");
await exec("cd ~/.agent-proxy && rm -f state/session.json");
await exec("cd ~/.agent-proxy && setsid nohup runtimes/current/node/bin/node bundle/agent.cjs > proxy.log 2>&1 < /dev/null & sleep 1; cat proxy.log | head -1");
for (let i = 1; i <= 6; i++) {
  const s = await exec("test -f ~/.agent-proxy/state/session.json && echo EXISTS || echo MISSING");
  const p = await exec("pgrep -c -f 'agent\\.cjs' || true");
  console.log(`t=${i}s session=${s.trim()} procs=${p.trim()}`);
  await new Promise((r) => setTimeout(r, 1000));
}
await conn.close();
console.log("== ③ 连接关闭后，请用 OpenSSH 对照：cat /tmp/diag-marker.txt; ls ~/.agent-proxy/state/ ==");
