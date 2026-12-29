/**
 * 远端部署器（host-dual-mode tasks 5.2-5.5，D5 链路）。
 *
 * ① 探测（probe.ts）→ ② 上传（SFTP + checksum）→ ③ 启动（setsid nohup +
 * 解析 PROXY_READY）→ ④ 隧道（ssh2 forwardOut）→ ⑤ WS 连接材料返回。
 *
 * SSH 执行面注入式（SshExec 接口）：真实实现用 ssh2，测试用内存桩——
 * 部署编排逻辑可离线验证。
 */

import { createHash } from "node:crypto";
import { parseProbeOutput, type ProbeOptions, type ProbeOutcome } from "./probe.js";

/** SSH 执行面（宿主用 ssh2 实现；测试注入桩） */
export interface SshExec {
  /** 执行命令，返回 stdout */
  exec(command: string): Promise<string>;
  /** 上传文件到远端路径 */
  putFile(localPath: string, remotePath: string): Promise<void>;
}

/** Route B 多文件 bundle 描述项（如薄 `agent.cjs` + `remote-agent.jsc`） */
export interface BundleFileSpec {
  /** 本地文件路径 */
  localPath: string;
  /** 远端 `bundle/` 下的安全相对路径（例如 `"agent.cjs"`、`"remote-agent.jsc"`） */
  remoteName: string;
}

export interface DeployOptions {
  beforeStart?: () => void;
  checkpoint?: () => void;
  /**
   * 本地单文件 bundle 路径（P0 Route A / 旧版默认：`bundle/agent.cjs`）。
   * 若提供 `bundleArchivePath` 或 `bundleFiles`（Route B）则可省略；
   * 优先级：`bundleArchivePath` > `bundleFiles` > `bundlePath`。
   */
  bundlePath?: string;
  /**
   * Route B 多文件 bundle（例如 `agent.cjs` + `remote-agent.jsc`）。
   * 必须包含 `remoteName === "agent.cjs"`；全部文件均经 `.new` 临时文件上传、
   * 逐一校验 SHA-256 后原子 `mv -f` 替换（`agent.cjs` 最后翻转）。
   */
  bundleFiles?: ReadonlyArray<BundleFileSpec>;
  /**
   * Route B 打包后的 bundle 归档路径（例如 `agent-bundle-linux-x64.tar.gz`，内含 `agent.cjs` + `remote-agent.jsc`）。
   * 上传至临时归档、校验 SHA-256、在 `umask 077` 下解压至 staging 并核验含 `agent.cjs` 后原子替换 `bundle/`。
   */
  bundleArchivePath?: string;
  /**
   * Route B 探测选项：设为 `true` 时固定 `needsRuntime = true`，强制使用固定版本便携 Node 运行时，
   * 绝不复用版本未知的宿主机 Node；默认 `false`（向后兼容）。
   */
  forceBundledRuntime?: boolean;
  /** 本地便携运行时 tarball 路径（needsRuntime 时必填） */
  runtimeTarballPath?: string;
  /** 本地 node-pty-only 小包路径（needsRuntime=false 时必填，terminal domain 不降级） */
  ptyOnlyTarballPath?: string;
  /** 远端部署目录（缺省 ~/.agent-proxy，host-dual-mode D10 更名） */
  remoteDir?: string;
  /** 代理监听端口（缺省随机） */
  port?: number;
  /** 运行时版本标记（manifest 跳传判定；缺省取 tarball 文件名） */
  runtimeVersion?: string;
}

export interface DeployResult {
  probe: ProbeOutcome;
  /** 代理地址（远端视角，如 127.0.0.1:41235） */
  address: string;
  /** 代理 token（经 SSH 通道获取，不落日志） */
  token: string;
  /** 远端代理 pid */
  pid: number;
  /** 本次部署动作摘要（升级语义观测） */
  actions: { runtimeUploaded: boolean; runtimeFlipped: boolean; oldProcessKilled: boolean; prunedVersions: string[] };
}

interface UploadedBundleSummary {
  mode: "single" | "multi" | "archive";
  bundleSha: string;
  bundleFiles?: Record<string, string>;
}

const SAFE_BUNDLE_RELATIVE_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

function validateBundleRemoteName(remoteName: string): string {
  if (typeof remoteName !== "string" || !SAFE_BUNDLE_RELATIVE_PATH_RE.test(remoteName)) {
    throw new Error(`invalid remote bundle file name: ${String(remoteName)}`);
  }
  const segments = remoteName.split("/");
  if (segments.some((seg) => seg === "." || seg === "..")) {
    throw new Error(`unsafe remote bundle file path: ${remoteName}`);
  }
  return remoteName;
}

/** PROXY_READY 机器可解析行（proxy-agent 现状协议） */
export function parseProxyReady(stdout: string): { address: string; token: string; pid: number } | null {
  const m = stdout.match(/PROXY_READY address=([\d.]+:\d+) token=(\S+) pid=(\d+)/);
  if (!m) return null;
  return { address: m[1]!, token: m[2]!, pid: Number(m[3]) };
}

/** 本地文件 sha256（上传校验用） */
export function sha256(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export class RemoteDeployer {
  constructor(private readonly ssh: SshExec) {}

  /** ① 探测（支持可选 `forceBundledRuntime: true` 以配合 Route B 固定 Node 字节码） */
  async probe(options?: ProbeOptions): Promise<ProbeOutcome> {
    const [nodeOut, archOut, lddOut] = await Promise.all([
      this.ssh.exec("node -v 2>/dev/null || echo none"),
      this.ssh.exec("uname -m"),
      this.ssh.exec("ldd --version 2>/dev/null | head -1 || echo unknown"),
    ]);
    return parseProbeOutput(nodeOut, archOut, lddOut, options);
  }

  /**
   * 清理远端部署目录（design Risks「真机状态污染」：联调反复部署留残留 →
   * teardown 用）。先确定性停旧（session.json pid，同 deploy() ⑥ 语义），
   * 再整目录删除。目录不存在时静默成功（幂等）。
   */
  async clean(remoteDir = "~/.agent-proxy"): Promise<void> {
    // 停旧：session.json pid → 探活 → cmdline 校验 → TERM → KILL（与 deploy() ⑥ 同语义）
    const sessionRaw = await this.ssh.exec(`cat ${remoteDir}/state/session.json 2>/dev/null`).catch(() => "");
    if (sessionRaw.trim()) {
      try {
        const pid = Number(JSON.parse(sessionRaw).pid);
        if (Number.isFinite(pid) && pid > 0) {
          const alive = (await this.ssh.exec(`kill -0 ${pid} 2>/dev/null && echo alive || echo dead`)).includes("alive");
          if (alive) {
            const cmdline = (await this.ssh.exec(`tr '\\0' ' ' < /proc/${pid}/cmdline 2>/dev/null`)).trim();
            if (cmdline.includes("node") && cmdline.includes("agent.cjs")) {
              await this.ssh.exec(`kill -TERM ${pid} 2>/dev/null; true`);
              for (let i = 0; i < 20; i++) {
                const still = await this.ssh.exec(`kill -0 ${pid} 2>/dev/null && echo alive || echo dead`);
                if (still.includes("dead")) break;
                await new Promise((r) => setTimeout(r, 100));
              }
              await this.ssh.exec(`kill -KILL ${pid} 2>/dev/null; true`);
            }
          }
        }
      } catch { /* session.json 损坏视为 stale，直接清目录 */ }
    }
    await this.ssh.exec(`rm -rf ${remoteDir}`);
  }

  /**
   * 原子上传并校验 bundle（兼容 Route A 单文件 `bundlePath`、Route B 多文件 `bundleFiles`、
   * 以及 Route B 归档 `bundleArchivePath`）。所有文件均先校验 SHA-256 再原子替换。
   */
  private async uploadAndSwapBundle(dir: string, opts: DeployOptions): Promise<UploadedBundleSummary> {
    const { readFileSync } = await import("node:fs");

    // Mode 1: Route B tarball archive (e.g. agent-bundle-linux-x64.tar.gz containing agent.cjs + remote-agent.jsc)
    if (opts.bundleArchivePath) {
      const remoteArchiveNew = `${dir}/bundle.tar.gz.new`;
      opts.checkpoint?.();
      await this.ssh.putFile(opts.bundleArchivePath, remoteArchiveNew);
      opts.checkpoint?.();
      const localSum = sha256(readFileSync(opts.bundleArchivePath));
      const remoteSum = (await this.ssh.exec(`sha256sum ${remoteArchiveNew} | cut -d' ' -f1`)).trim().split(/\s+/)[0]!;
      if (localSum !== remoteSum) {
        await this.ssh.exec(`rm -f ${remoteArchiveNew}`).catch(() => {});
        throw new Error(`bundle archive checksum mismatch: local=${localSum} remote=${remoteSum}`);
      }
      opts.checkpoint?.();
      await this.ssh.exec(
        `umask 077 && rm -rf ${dir}/bundle.staging && mkdir -p ${dir}/bundle.staging && chmod 700 ${dir}/bundle.staging && tar xzf ${remoteArchiveNew} -C ${dir}/bundle.staging && rm -f ${remoteArchiveNew}`,
      );
      const entryStatus = (
        await this.ssh.exec(
          `umask 077 && if [ ! -f ${dir}/bundle.staging/agent.cjs ] && [ -f ${dir}/bundle.staging/bundle/agent.cjs ]; then mv ${dir}/bundle.staging/bundle/* ${dir}/bundle.staging/ && rmdir ${dir}/bundle.staging/bundle; fi && test -f ${dir}/bundle.staging/agent.cjs && echo ok || echo missing`,
        )
      ).trim();
      if (entryStatus === "missing") {
        await this.ssh.exec(`rm -rf ${dir}/bundle.staging`).catch(() => {});
        throw new Error("bundle archive is missing required entry file agent.cjs");
      }
      await this.ssh.exec(
        `umask 077 && chmod 700 ${dir}/bundle.staging && rm -rf ${dir}/bundle.old && (test ! -e ${dir}/bundle || mv -f ${dir}/bundle ${dir}/bundle.old) && mv -T ${dir}/bundle.staging ${dir}/bundle && rm -rf ${dir}/bundle.old`,
      );
      return { mode: "archive", bundleSha: localSum };
    }

    // Mode 2: Route B multi-file bundle (e.g. thin agent.cjs + remote-agent.jsc)
    if (opts.bundleFiles && opts.bundleFiles.length > 0) {
      const seen = new Set<string>();
      const normalized: Array<{ localPath: string; remoteName: string }> = [];
      for (const spec of opts.bundleFiles) {
        const remoteName = validateBundleRemoteName(spec.remoteName);
        if (seen.has(remoteName)) {
          throw new Error(`duplicate remote bundle file: ${remoteName}`);
        }
        seen.add(remoteName);
        normalized.push({ localPath: spec.localPath, remoteName });
      }
      if (!seen.has("agent.cjs")) {
        throw new Error('bundleFiles must include entry file "agent.cjs"');
      }

      const uploadedTemps: string[] = [];
      const digests: Record<string, string> = {};
      try {
        for (const item of normalized) {
          const parentIdx = item.remoteName.lastIndexOf("/");
          if (parentIdx > 0) {
            const parentRel = item.remoteName.slice(0, parentIdx);
            await this.ssh.exec(`umask 077 && mkdir -p ${dir}/bundle/${parentRel} && chmod 700 ${dir}/bundle/${parentRel}`);
          }
          const remoteTemp = `${dir}/bundle/${item.remoteName}.new`;
          opts.checkpoint?.();
          await this.ssh.putFile(item.localPath, remoteTemp);
          uploadedTemps.push(remoteTemp);
          opts.checkpoint?.();
          const localSum = sha256(readFileSync(item.localPath));
          const remoteSum = (await this.ssh.exec(`sha256sum ${remoteTemp} | cut -d' ' -f1`)).trim().split(/\s+/)[0]!;
          if (localSum !== remoteSum) {
            throw new Error(`bundle checksum mismatch (${item.remoteName}): local=${localSum} remote=${remoteSum}`);
          }
          digests[item.remoteName] = localSum;
        }
      } catch (err) {
        if (uploadedTemps.length > 0) {
          await this.ssh.exec(`rm -f ${uploadedTemps.join(" ")}`).catch(() => {});
        }
        throw err;
      }

      // 全部 SHA-256 校验通过后再原子替换：先替换伴随文件（如 remote-agent.jsc），最后翻转入口 agent.cjs
      const ordered = [
        ...normalized.filter((f) => f.remoteName !== "agent.cjs"),
        ...normalized.filter((f) => f.remoteName === "agent.cjs"),
      ];
      for (const item of ordered) {
        await this.ssh.exec(`mv -f ${dir}/bundle/${item.remoteName}.new ${dir}/bundle/${item.remoteName}`);
      }

      const compositeSeed = Object.keys(digests)
        .sort()
        .map((k) => `${k}:${digests[k]}`)
        .join("\n");
      const bundleSha =
        normalized.length === 1 && normalized[0]!.remoteName === "agent.cjs"
          ? digests["agent.cjs"]!
          : sha256(Buffer.from(compositeSeed, "utf8"));
      return { mode: "multi", bundleSha, bundleFiles: digests };
    }

    // Mode 3: Legacy / P0 Route A single-file bundlePath -> bundle/agent.cjs
    if (!opts.bundlePath) {
      throw new Error("one of bundleArchivePath, bundleFiles, or bundlePath must be provided");
    }
    opts.checkpoint?.();
    await this.ssh.putFile(opts.bundlePath, `${dir}/bundle/agent.cjs.new`);
    opts.checkpoint?.();
    const localSum = sha256(readFileSync(opts.bundlePath));
    const remoteSum = (await this.ssh.exec(`sha256sum ${dir}/bundle/agent.cjs.new | cut -d' ' -f1`)).trim().split(/\s+/)[0]!;
    if (localSum !== remoteSum) {
      await this.ssh.exec(`rm -f ${dir}/bundle/agent.cjs.new`).catch(() => {});
      throw new Error(`bundle checksum mismatch: local=${localSum} remote=${remoteSum}`);
    }
    await this.ssh.exec(`mv -f ${dir}/bundle/agent.cjs.new ${dir}/bundle/agent.cjs`);
    return { mode: "single", bundleSha: localSum };
  }

  /** ② 上传 bundle（+ 需要时便携运行时）并校验 checksum（独立入口，deploy() 内部已含升级语义版） */
  async upload(outcome: ProbeOutcome, opts: DeployOptions): Promise<void> {
    if (!outcome.result.glibcOk) {
      throw new Error(outcome.issues.find((i) => i.field === "glibc")?.message ?? "glibc check failed");
    }
    const dir = opts.remoteDir ?? "~/.agent-proxy";
    await this.ssh.exec(`umask 077 && mkdir -p ${dir}/bundle && chmod 700 ${dir} ${dir}/bundle`);
    await this.uploadAndSwapBundle(dir, opts);
    if (outcome.needsRuntime) {
      if (!opts.runtimeTarballPath) {
        throw new Error("remote node missing/old but runtimeTarballPath not provided");
      }
      const { readFileSync } = await import("node:fs");
      await this.ssh.putFile(opts.runtimeTarballPath, `${dir}/runtime.tar.gz`);
      const runtimeSum = sha256(readFileSync(opts.runtimeTarballPath));
      const remoteRuntimeSum = (await this.ssh.exec(`sha256sum ${dir}/runtime.tar.gz | cut -d' ' -f1`)).trim().split(/\s+/)[0]!;
      if (runtimeSum !== remoteRuntimeSum) {
        throw new Error(`runtime checksum mismatch`);
      }
      await this.ssh.exec(`umask 077 && cd ${dir} && tar xzf runtime.tar.gz && rm runtime.tar.gz`);
    }
  }

  /** ③ 启动代理并解析 PROXY_READY */
  async start(outcome: ProbeOutcome, opts: DeployOptions): Promise<{ address: string; token: string; pid: number }> {
    const dir = opts.remoteDir ?? "~/.agent-proxy";
    // 真机实证（2026-09-08，192.168.10.1）：ssh2 exec 通道关闭会杀死「exec shell
    // 直接后台的子进程」（setsid/nohup 均不免）；经中间 sh（后台 + wait 持住）的
    // 孙进程存活。故启动命令用 wrapper 形状：sh -c "node ... & wait" 整体后台。
    // 相对路径：cd dir 后 node/pty 均相对 dir（~ 在双引号内不展开，不能用绝对 ~ 路径）。
    // 启动命令恒保持 `bundle/agent.cjs`，与 `/proc/<pid>/cmdline`（含 node + agent.cjs）校验 100% 兼容。
    const nodeCmd = outcome.needsRuntime ? "runtimes/current/node/bin/node" : "node";
    const portArg = opts.port !== undefined ? ` --port ${opts.port}` : "";
    const cmd = `cd ${dir} && umask 077 && sh -c "${nodeCmd} bundle/agent.cjs${portArg} > proxy.log 2>&1 < /dev/null & wait" > /dev/null 2>&1 < /dev/null & sleep 1; cat ${dir}/proxy.log 2>/dev/null || true`;
    // 外层后台作业 stdio 全脱离 channel（> /dev/null 2>&1 < /dev/null）：sh 的
    // wait 持有 channel stdout 写端 → node 常驻 → channel 永不 EOF → exec 永不
    // resolve（真机实证）。保留 10s race 兜底（防御远端 shell 行为差异）。
    const stdout = await Promise.race([
      this.ssh.exec(cmd),
      new Promise<string>((r) => setTimeout(() => r(""), 10_000)),
    ]);
    let ready = parseProxyReady(stdout);
    if (!ready) {
      // 真机上 node 冷启动可能超 1s（首次解压页缓存未热）——轮询等待 PROXY_READY
      for (let i = 0; i < 15 && !ready; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const log = await this.ssh.exec(`cat ${dir}/proxy.log 2>/dev/null`).catch(() => "");
        ready = parseProxyReady(log);
      }
    }
    if (!ready) {
      const log = await this.ssh.exec(`cat ${dir}/proxy.log 2>/dev/null`).catch(() => "");
      throw new Error(`proxy did not report PROXY_READY; log: ${log.slice(-500)}`);
    }
    return ready;
  }

  /** 全链路（D10 升级语义 + Route B 支持）：探测 → 停旧 → 上传（跳传判定）→ 原子翻转 → 启动 → 清理 */
  async deploy(opts: DeployOptions): Promise<DeployResult> {
    opts.checkpoint?.();
    const outcome = await this.probe(
      opts.forceBundledRuntime !== undefined ? { forceBundledRuntime: opts.forceBundledRuntime } : undefined,
    );
    opts.checkpoint?.();
    if (outcome.result.arch !== "x64") {
      // 用户裁决（host-dual-mode 2026-09-07）：arm64 后续覆盖，先明确报暂不支持
      throw new Error(`arch ${outcome.result.arch} 暂不支持（当前仅 x64）`);
    }
    if (!outcome.result.glibcOk) {
      // glibc 门 fail-loud（不静默降级，host-dual-mode D3）
      throw new Error(outcome.issues.find((i) => i.field === "glibc")?.message ?? "glibc check failed");
    }
    const dir = opts.remoteDir ?? "~/.agent-proxy";
    const actions = { runtimeUploaded: false, runtimeFlipped: false, oldProcessKilled: false, prunedVersions: [] as string[] };

    // ⑤ 前置：目录骨架（bundle/ runtimes/ state/ node_modules/），强制 umask 077 + chmod 700 防同机越权读取
    await this.ssh.exec(
      `umask 077 && mkdir -p ${dir}/bundle ${dir}/runtimes ${dir}/state ${dir}/node_modules && chmod 700 ${dir} ${dir}/bundle ${dir}/runtimes ${dir}/state ${dir}/node_modules`,
    );

    // ⑥ 确定性停旧：state/session.json pid → 探活 → cmdline 校验 → TERM → KILL 兜底
    const sessionRaw = await this.ssh.exec(`cat ${dir}/state/session.json 2>/dev/null`).catch(() => "");
    if (sessionRaw.trim()) {
      try {
        const pid = Number(JSON.parse(sessionRaw).pid);
        if (Number.isFinite(pid) && pid > 0) {
          const alive = (await this.ssh.exec(`kill -0 ${pid} 2>/dev/null && echo alive || echo dead`)).includes("alive");
          if (alive) {
            // 防 pid 复用误杀：cmdline 必须含 node + agent.cjs
            const cmdline = (await this.ssh.exec(`tr '\\0' ' ' < /proc/${pid}/cmdline 2>/dev/null`)).trim();
            if (cmdline.includes("node") && cmdline.includes("agent.cjs")) {
              await this.ssh.exec(`kill -TERM ${pid} 2>/dev/null; true`);
              for (let i = 0; i < 20; i++) {
                const still = await this.ssh.exec(`kill -0 ${pid} 2>/dev/null && echo alive || echo dead`);
                if (still.includes("dead")) break;
                await new Promise((r) => setTimeout(r, 100));
              }
              await this.ssh.exec(`kill -KILL ${pid} 2>/dev/null; true`);
              actions.oldProcessKilled = true;
            }
          }
          // stale（进程已死）或已停：清 session 文件
          await this.ssh.exec(`rm -f ${dir}/state/session.json`);
        }
      } catch { /* session.json 损坏视为 stale，继续部署 */ }
    }

    // ④ manifest 跳传判定：runtimeVersion 一致且 current 有效 → 免传运行时
    const manifestRaw = await this.ssh.exec(`cat ${dir}/manifest.json 2>/dev/null`).catch(() => "");
    const localRuntimeVersion = opts.runtimeVersion ?? (opts.runtimeTarballPath ? opts.runtimeTarballPath.split("/").pop()!.replace(/\.tar\.gz$/, "") : undefined);
    let remoteManifest: { bundleSha?: string; runtimeVersion?: string } = {};
    try { remoteManifest = JSON.parse(manifestRaw || "{}"); } catch { /* 损坏视为无 manifest */ }
    const currentValid = (await this.ssh.exec(`test -e ${dir}/runtimes/current/node/bin/node && echo ok || echo missing`)).includes("ok");
    const runtimeUnchanged = outcome.needsRuntime
      && remoteManifest.runtimeVersion !== undefined
      && remoteManifest.runtimeVersion === localRuntimeVersion
      && currentValid;

    // ② 上传 bundle（单文件 / 多文件 agent.cjs + remote-agent.jsc / tarball 归档）并校验 SHA-256 后原子替换
    const uploadedBundle = await this.uploadAndSwapBundle(dir, opts);
    const { readFileSync } = await import("node:fs");

    // ⑤⑦ runtime：跳传 or 上传 staging → 解压版本目录 → 原子翻转 current
    if (outcome.needsRuntime) {
      if (!opts.runtimeTarballPath) {
        throw new Error("remote node missing/old but runtimeTarballPath not provided");
      }
      if (runtimeUnchanged) {
        // ④ 跳传：runtimeVersion 一致且 current 有效，省 ~47MB
      } else {
        actions.runtimeUploaded = true;
        const version = localRuntimeVersion ?? `v${Date.now()}`;
        const versionDir = `${dir}/runtimes/${version}`;
        opts.checkpoint?.();
        await this.ssh.putFile(opts.runtimeTarballPath, `${dir}/runtime.tar.gz`);
        opts.checkpoint?.();
        const runtimeSum = sha256(readFileSync(opts.runtimeTarballPath));
        const remoteRuntimeSum = (await this.ssh.exec(`sha256sum ${dir}/runtime.tar.gz | cut -d' ' -f1`)).trim().split(/\s+/)[0]!;
        if (runtimeSum !== remoteRuntimeSum) {
          throw new Error(`runtime checksum mismatch`);
        }
        // tarball 根 runtime/ 经 --strip-components=1 解入版本目录（直接含 node/）
        await this.ssh.exec(
          `umask 077 && rm -rf ${versionDir} && mkdir -p ${versionDir} && chmod 700 ${versionDir} && tar xzf ${dir}/runtime.tar.gz -C ${versionDir} --strip-components=1 && rm -f ${dir}/runtime.tar.gz`,
        );
        // ⑦ 原子翻转：ln -s → mv -T（ln -sfn 有 unlink 窗口不用）
        await this.ssh.exec(`ln -sfn ${versionDir} ${dir}/runtimes/.tmp-current && mv -T ${dir}/runtimes/.tmp-current ${dir}/runtimes/current`);
        actions.runtimeFlipped = true;
        // ⑩ 清理保留最近 2 个版本目录（current 指向的除外）
        const listed = (await this.ssh.exec(`ls -1t ${dir}/runtimes 2>/dev/null | grep -v '^current$'`)).trim().split("\n").filter(Boolean);
        const stale = listed.slice(2);
        for (const v of stale) {
          await this.ssh.exec(`rm -rf ${dir}/runtimes/${v}`);
          actions.prunedVersions.push(v);
        }
      }
    } else if (opts.ptyOnlyTarballPath) {
      // needsRuntime=false：node-pty-only 小包（terminal domain 不降级，用户裁决 b）
      opts.checkpoint?.();
      await this.ssh.putFile(opts.ptyOnlyTarballPath, `${dir}/pty.tar.gz`);
      opts.checkpoint?.();
      const ptySum = sha256(readFileSync(opts.ptyOnlyTarballPath));
      const remotePtySum = (await this.ssh.exec(`sha256sum ${dir}/pty.tar.gz | cut -d' ' -f1`)).trim().split(/\s+/)[0]!;
      if (ptySum !== remotePtySum) throw new Error(`node-pty tarball checksum mismatch`);
      await this.ssh.exec(`umask 077 && tar xzf ${dir}/pty.tar.gz -C ${dir} && rm -f ${dir}/pty.tar.gz`);
    }

    // manifest 更新（bundleSha/bundleFiles/runtimeVersion/deployedAt）
    const manifestPayload = {
      bundleSha: uploadedBundle.bundleSha,
      ...(uploadedBundle.bundleFiles ? { bundleFiles: uploadedBundle.bundleFiles } : {}),
      runtimeVersion: outcome.needsRuntime ? (runtimeUnchanged ? remoteManifest.runtimeVersion : localRuntimeVersion) : undefined,
      deployedAt: new Date().toISOString(),
    };
    await this.ssh.exec(`cat > ${dir}/manifest.json <<'EOF'
${JSON.stringify(manifestPayload)}
EOF
chmod 600 ${dir}/manifest.json`);

    // ⑧⑨ 启动 + PROXY_READY 解析
    opts.checkpoint?.();
    opts.beforeStart?.();
    const { address, token, pid } = await this.start(outcome, opts);
    return { probe: outcome, address, token, pid, actions };
  }
}
