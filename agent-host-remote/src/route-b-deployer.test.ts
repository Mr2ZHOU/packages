/**
 * Route B 远端运行时协议单测（packaging-encryption-and-auto-update Task 5.2）：
 * - `parseProbeOutput` / `RemoteDeployer.probe({ forceBundledRuntime: true })`
 * - 多文件 `bundleFiles`（`agent.cjs` + `remote-agent.jsc`）原子上传、双文件 SHA-256 校验与 `mv -f` 顺序
 * - `bundleArchivePath`（`agent-bundle-linux-x64.tar.gz`）暂存解压、入口校验与原子目录替换
 * - `umask 077` / `chmod 700` 防同机其他用户读取
 * - `runtimes/current/node/bin/node bundle/agent.cjs` 启动形态与 `/proc/<pid>/cmdline` 停旧兼容
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseProbeOutput } from "./probe.js";
import { RemoteDeployer, sha256, type SshExec } from "./deployer.js";

function createMemorySsh(opts: {
  nodeVersion?: string;
  arch?: string;
  ldd?: string;
  existingSessionPid?: number;
  existingCmdline?: string;
  corruptRemotePath?: string;
  archiveEntryMissing?: boolean;
} = {}): SshExec & { files: Map<string, Buffer>; commands: string[]; writtenManifest: string } {
  const files = new Map<string, Buffer>();
  const commands: string[] = [];
  let writtenManifest = "";
  let oldAlive = opts.existingSessionPid !== undefined;

  return {
    files,
    commands,
    get writtenManifest() {
      return writtenManifest;
    },
    async exec(cmd: string) {
      commands.push(cmd);
      if (cmd.includes("node -v")) return opts.nodeVersion ?? "v22.20.0";
      if (cmd.includes("uname -m")) return opts.arch ?? "x86_64";
      if (cmd.includes("ldd --version")) return opts.ldd ?? "ldd (Ubuntu GLIBC 2.35-0ubuntu3) 2.35";
      if (cmd.startsWith("sha256sum ")) {
        const target = cmd.split(" ")[1]!;
        if (opts.corruptRemotePath && target === opts.corruptRemotePath) {
          return `${"0".repeat(64)} ${target}`;
        }
        const buf = files.get(target) ?? Buffer.alloc(0);
        return `${sha256(buf)} ${target}`;
      }
      if (cmd.includes("state/session.json") && cmd.startsWith("cat ")) {
        return opts.existingSessionPid ? JSON.stringify({ pid: opts.existingSessionPid }) : "";
      }
      if (opts.existingSessionPid && cmd.includes(`kill -0 ${opts.existingSessionPid}`)) {
        return oldAlive ? "alive" : "dead";
      }
      if (opts.existingSessionPid && cmd.includes(`/proc/${opts.existingSessionPid}/cmdline`)) {
        return opts.existingCmdline ?? "runtimes/current/node/bin/node bundle/agent.cjs";
      }
      if (opts.existingSessionPid && cmd.includes(`kill -TERM ${opts.existingSessionPid}`)) {
        oldAlive = false;
        return "";
      }
      if (cmd.includes("test -f") && cmd.includes("bundle.staging/agent.cjs")) {
        return opts.archiveEntryMissing ? "missing" : "ok";
      }
      if (cmd.startsWith("cat > ") && cmd.includes("manifest.json")) {
        const lines = cmd.split("\n");
        writtenManifest = lines[1] ?? "";
        return "";
      }
      if (cmd.includes("proxy.log")) {
        return "PROXY_READY address=127.0.0.1:41239 token=tok-route-b pid=7788";
      }
      return "";
    },
    async putFile(localPath: string, remotePath: string) {
      files.set(remotePath, readFileSync(localPath));
    },
  };
}

test("parseProbeOutput enforces forceBundledRuntime=true while keeping arch & glibc gates", () => {
  const hostNodeOk = parseProbeOutput("v22.20.0\n", "x86_64\n", "ldd (Ubuntu GLIBC 2.35) 2.35\n");
  assert.equal(hostNodeOk.result.nodeOk, true);
  assert.equal(hostNodeOk.needsRuntime, false, "default mode preserves backward-compatible host node reuse");

  const routeB = parseProbeOutput(
    "v22.20.0\n",
    "x86_64\n",
    "ldd (Ubuntu GLIBC 2.35) 2.35\n",
    { forceBundledRuntime: true },
  );
  assert.equal(routeB.result.nodeOk, true);
  assert.equal(routeB.result.glibcOk, true);
  assert.equal(routeB.result.arch, "x64");
  assert.equal(routeB.needsRuntime, true, "Route B forces bundled fixed-ABI runtime even when host node >= 22.13");
  assert.equal(routeB.issues.length, 0);

  const oldGlibc = parseProbeOutput(
    "v22.20.0\n",
    "x86_64\n",
    "ldd (GNU libc) 2.17\n",
    { forceBundledRuntime: true },
  );
  assert.equal(oldGlibc.result.glibcOk, false);
  assert.equal(oldGlibc.needsRuntime, true);
  assert.equal(oldGlibc.issues.some((i) => i.field === "glibc"), true);

  const arm64 = parseProbeOutput(
    "v22.20.0\n",
    "aarch64\n",
    "ldd (Ubuntu GLIBC 2.35) 2.35\n",
    { forceBundledRuntime: true },
  );
  assert.equal(arm64.result.arch, "arm64");
  assert.equal(arm64.needsRuntime, true);
});

test("Route B multi-file bundleFiles deploys agent.cjs + remote-agent.jsc with umask 077, dual SHA-256 & bundled Node launch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-host-remote-routeb-multi-"));
  try {
    const loaderPath = join(dir, "agent.cjs");
    const jscPath = join(dir, "remote-agent.jsc");
    const runtimeTar = join(dir, "runtime-v22.20.0-linux-x64.tar.gz");
    writeFileSync(loaderPath, "// thin jsc loader\nconsole.log('ready');\n");
    writeFileSync(jscPath, Buffer.concat([Buffer.from("ZB01"), Buffer.from([1, 2, 3, 4, 5, 6])]));
    writeFileSync(runtimeTar, Buffer.from("fake-runtime-tarball-content"));

    const ssh = createMemorySsh({
      nodeVersion: "v22.20.0",
      existingSessionPid: 5511,
      existingCmdline: "runtimes/current/node/bin/node bundle/agent.cjs",
    });
    const deployer = new RemoteDeployer(ssh);
    const remoteDir = "/tmp/studio-ssh-RouteB0001";

    const res = await deployer.deploy({
      remoteDir,
      forceBundledRuntime: true,
      runtimeTarballPath: runtimeTar,
      runtimeVersion: "runtime-v22.20.0-linux-x64",
      bundleFiles: [
        { localPath: loaderPath, remoteName: "agent.cjs" },
        { localPath: jscPath, remoteName: "remote-agent.jsc" },
      ],
    });

    assert.equal(res.probe.result.nodeOk, true);
    assert.equal(res.probe.needsRuntime, true, "forceBundledRuntime=true ignores host node");
    assert.equal(res.actions.runtimeUploaded, true);
    assert.equal(res.actions.runtimeFlipped, true);
    assert.equal(res.actions.oldProcessKilled, true, "old process matched node + agent.cjs cmdline");
    assert.equal(res.token, "tok-route-b");
    assert.equal(res.pid, 7788);

    // Directory creation enforces umask 077 & chmod 700
    assert.ok(
      ssh.commands.some((c) => c.includes("umask 077") && c.includes(`mkdir -p ${remoteDir}/bundle`) && c.includes("chmod 700")),
      "remote deployment directories must be created with umask 077 and chmod 700",
    );

    // Both files uploaded as .new and verified via sha256sum
    assert.ok(ssh.files.has(`${remoteDir}/bundle/agent.cjs.new`));
    assert.ok(ssh.files.has(`${remoteDir}/bundle/remote-agent.jsc.new`));
    assert.ok(ssh.commands.some((c) => c.startsWith(`sha256sum ${remoteDir}/bundle/agent.cjs.new`)));
    assert.ok(ssh.commands.some((c) => c.startsWith(`sha256sum ${remoteDir}/bundle/remote-agent.jsc.new`)));

    // Atomic mv -f flips companion remote-agent.jsc BEFORE entry agent.cjs
    const mvJscIdx = ssh.commands.findIndex(
      (c) => c === `mv -f ${remoteDir}/bundle/remote-agent.jsc.new ${remoteDir}/bundle/remote-agent.jsc`,
    );
    const mvEntryIdx = ssh.commands.findIndex(
      (c) => c === `mv -f ${remoteDir}/bundle/agent.cjs.new ${remoteDir}/bundle/agent.cjs`,
    );
    assert.ok(mvJscIdx >= 0 && mvEntryIdx > mvJscIdx, "remote-agent.jsc must be flipped atomically before agent.cjs");

    // Start command uses bundled node + bundle/agent.cjs under umask 077 (cmdline compatible)
    assert.ok(
      ssh.commands.some(
        (c) => c.includes("umask 077") && c.includes('runtimes/current/node/bin/node bundle/agent.cjs'),
      ),
      "start must invoke runtimes/current/node/bin/node bundle/agent.cjs under umask 077",
    );

    // Manifest records both file hashes
    const manifest = JSON.parse(ssh.writtenManifest) as {
      bundleSha: string;
      bundleFiles: Record<string, string>;
      runtimeVersion: string;
    };
    assert.equal(manifest.runtimeVersion, "runtime-v22.20.0-linux-x64");
    assert.equal(manifest.bundleFiles["agent.cjs"], sha256(readFileSync(loaderPath)));
    assert.equal(manifest.bundleFiles["remote-agent.jsc"], sha256(readFileSync(jscPath)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Route B multi-file checksum mismatch aborts before flipping any file and cleans .new temps", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-host-remote-routeb-corrupt-"));
  try {
    const loaderPath = join(dir, "agent.cjs");
    const jscPath = join(dir, "remote-agent.jsc");
    const runtimeTar = join(dir, "runtime.tar.gz");
    writeFileSync(loaderPath, "module.exports = {};\n");
    writeFileSync(jscPath, Buffer.from("ZB01-payload"));
    writeFileSync(runtimeTar, Buffer.from("rt"));

    const remoteDir = "/tmp/studio-ssh-RouteB0002";
    const ssh = createMemorySsh({ corruptRemotePath: `${remoteDir}/bundle/remote-agent.jsc.new` });
    const deployer = new RemoteDeployer(ssh);

    await assert.rejects(
      () =>
        deployer.deploy({
          remoteDir,
          forceBundledRuntime: true,
          runtimeTarballPath: runtimeTar,
          bundleFiles: [
            { localPath: loaderPath, remoteName: "agent.cjs" },
            { localPath: jscPath, remoteName: "remote-agent.jsc" },
          ],
        }),
      /bundle checksum mismatch \(remote-agent\.jsc\)/,
    );

    // Neither file was moved over live bundle/
    assert.equal(ssh.commands.some((c) => c.startsWith(`mv -f ${remoteDir}/bundle/`)), false);
    // Cleanup removed uploaded .new temp files
    assert.ok(
      ssh.commands.some(
        (c) =>
          c.startsWith("rm -f ")
          && c.includes(`${remoteDir}/bundle/agent.cjs.new`)
          && c.includes(`${remoteDir}/bundle/remote-agent.jsc.new`),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Route B bundleFiles validates required agent.cjs and rejects unsafe remote paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-host-remote-routeb-invalid-"));
  try {
    const f = join(dir, "remote-agent.jsc");
    writeFileSync(f, "data");
    const ssh = createMemorySsh();
    const deployer = new RemoteDeployer(ssh);

    await assert.rejects(
      () => deployer.deploy({ forceBundledRuntime: true, runtimeTarballPath: f, bundleFiles: [{ localPath: f, remoteName: "remote-agent.jsc" }] }),
      /must include entry file "agent\.cjs"/,
    );
    await assert.rejects(
      () =>
        deployer.deploy({
          forceBundledRuntime: true,
          runtimeTarballPath: f,
          bundleFiles: [
            { localPath: f, remoteName: "agent.cjs" },
            { localPath: f, remoteName: "../escape.jsc" },
          ],
        }),
      /unsafe remote bundle file path|invalid remote bundle file name/,
    );
    await assert.rejects(
      () =>
        deployer.deploy({
          forceBundledRuntime: true,
          runtimeTarballPath: f,
          bundleFiles: [
            { localPath: f, remoteName: "agent.cjs" },
            { localPath: f, remoteName: "bad;rm -rf /" },
          ],
        }),
      /invalid remote bundle file name/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Route B bundleArchivePath verifies archive SHA-256, extracts with umask 077, and atomically swaps bundle/", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-host-remote-routeb-archive-"));
  try {
    const archivePath = join(dir, "agent-bundle-linux-x64.tar.gz");
    const runtimeTar = join(dir, "runtime-v22.20.0-linux-x64.tar.gz");
    writeFileSync(archivePath, Buffer.from("fake-agent-bundle-tarball"));
    writeFileSync(runtimeTar, Buffer.from("fake-runtime-tarball"));

    const remoteDir = "/tmp/studio-ssh-RouteB0003";
    const ssh = createMemorySsh();
    const deployer = new RemoteDeployer(ssh);

    const res = await deployer.deploy({
      remoteDir,
      forceBundledRuntime: true,
      bundleArchivePath: archivePath,
      runtimeTarballPath: runtimeTar,
    });
    assert.equal(res.probe.needsRuntime, true);
    assert.equal(res.actions.runtimeUploaded, true);
    assert.ok(ssh.files.has(`${remoteDir}/bundle.tar.gz.new`));
    assert.ok(ssh.commands.some((c) => c.startsWith(`sha256sum ${remoteDir}/bundle.tar.gz.new`)));
    assert.ok(ssh.commands.some((c) => c.includes("umask 077") && c.includes(`tar xzf ${remoteDir}/bundle.tar.gz.new -C ${remoteDir}/bundle.staging`)));
    assert.ok(ssh.commands.some((c) => c.includes(`mv -T ${remoteDir}/bundle.staging ${remoteDir}/bundle`)));

    // Missing agent.cjs inside archive fails loudly and cleans staging without replacing bundle/
    const badSsh = createMemorySsh({ archiveEntryMissing: true });
    await assert.rejects(
      () =>
        new RemoteDeployer(badSsh).deploy({
          remoteDir,
          forceBundledRuntime: true,
          bundleArchivePath: archivePath,
          runtimeTarballPath: runtimeTar,
        }),
      /missing required entry file agent\.cjs/,
    );
    assert.equal(badSsh.commands.some((c) => c.includes(`mv -T ${remoteDir}/bundle.staging ${remoteDir}/bundle`)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
