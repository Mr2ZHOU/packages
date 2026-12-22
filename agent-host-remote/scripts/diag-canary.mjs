/**
 * diag-canary.mjs — 金丝雀矩阵：钉死「ssh2 exec 通道关闭杀死后台进程」的触发条件。
 * 用 sleep 1000 排除 bundle/端口/信号处理干扰。用后即删。
 */
import { SshConnection } from "../dist/ssh-connection.js";
import { homedir } from "node:os";
import { execSync } from "node:child_process";

const conn = new SshConnection({ host: "192.168.10.1", port: 10022, username: "root", privateKeyPath: homedir() + "/.ssh/id_ed25519" });
await conn.connect();
const exec = (c) => conn.exec(c);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const CLEAN = "pkill -f canary-sleep-1000 2>/dev/null; sleep 0.3; true";
// 用唯一标记参数避免 pgrep/pkill 自匹配
const SLEEP = "sleep 1000 canary-sleep-1000";
const alive = (pid) => exec(`kill -0 ${pid} 2>/dev/null && echo ALIVE || echo DEAD`);

// E1: setsid nohup + 通道保持 1s（deployer 同款形态）
await exec(CLEAN);
const e1 = await exec(`${SLEEP} > /dev/null 2>&1 < /dev/null & echo PID=$!`).catch((e) => "ERR " + e.message);
// 注：上面没加 setsid，先来最朴素的
console.log("E0 plain-bg:", JSON.stringify(e1.trim()));
let pid = /PID=(\d+)/.exec(e1)?.[1];
if (pid) {
  await wait(3000);
  console.log("E0 +3s:", (await alive(pid)).trim());
}

// E1: setsid nohup + 通道保持 1s
await exec(CLEAN);
const e1b = await exec(`setsid nohup ${SLEEP} > /dev/null 2>&1 < /dev/null & sleep 1; echo PID=$(pgrep -f canary-sleep-1000 | head -1)`);
pid = /PID=(\d+)/.exec(e1b)?.[1];
console.log("E1 setsid+nohup hold1s: pid=" + pid);
if (pid) { await wait(3000); console.log("E1 +3s:", (await alive(pid)).trim()); }

// E2: 通道保持 8s（区分「通道关闭」vs「启动即死」）
await exec(CLEAN);
const e2 = await exec(`setsid nohup ${SLEEP} > /dev/null 2>&1 < /dev/null & sleep 8; echo PID=$(pgrep -f canary-sleep-1000 | head -1)`);
pid = /PID=(\d+)/.exec(e2)?.[1];
console.log("E2 setsid+nohup hold8s: pid=" + pid);
if (pid) {
  console.log("E2 in-channel(+8s):", (await alive(pid)).trim());
  await wait(3000);
  console.log("E2 +3s after close:", (await alive(pid)).trim());
}

// E3: wrapper 模式（中间 bash 存活 wait）
await exec(CLEAN);
const e3 = await exec(`bash -c '${SLEEP} > /dev/null 2>&1 < /dev/null & wait' < /dev/null > /dev/null 2>&1 & sleep 2; echo PID=$(pgrep -f canary-sleep-1000 | head -1)`);
pid = /PID=(\d+)/.exec(e3)?.[1];
console.log("E3 wrapper hold2s: pid=" + pid);
if (pid) { await wait(3000); console.log("E3 +3s:", (await alive(pid)).trim()); }

await exec(CLEAN);
await conn.close();
console.log("== OpenSSH 对照（E1 形态）==");
execSync(`timeout 10 ssh -o BatchMode=yes -o StrictHostKeyChecking=no -p 10022 root@192.168.10.1 "setsid nohup sleep 1000 canary-sleep-1000 > /dev/null 2>&1 < /dev/null & sleep 1; pgrep -f canary-sleep-1000 | head -1"`, { stdio: "inherit" });
const ospid = execSync(`timeout 10 ssh -o BatchMode=yes -o StrictHostKeyChecking=no -p 10022 root@192.168.10.1 "pgrep -f canary-sleep-1000 | head -1; sleep 3; kill -0 \$(pgrep -f canary-sleep-1000 | head -1) 2>/dev/null && echo ALIVE || echo DEAD"`, { encoding: "utf8" });
console.log("OpenSSH control +3s:", ospid.trim());
execSync(`timeout 10 ssh -o BatchMode=yes -o StrictHostKeyChecking=no -p 10022 root@192.168.10.1 "pkill -f canary-sleep-1000 2>/dev/null; true"`, { stdio: "ignore" });
process.exit(0);
