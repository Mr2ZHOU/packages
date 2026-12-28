import { spawn, type SpawnOptions, type ChildProcessWithoutNullStreams } from "node:child_process";
import { tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";

/**
 * 统一的「跑外部命令」helper。
 *
 * 解决一个反复踩坑的问题：很多场景（`npx`、`npm install`、WSL 跨调 Windows `.cmd`、
 * opencli 内嵌 playwright 浏览器、yaml CLI 工具任意命令）会派生多级子进程；只 kill
 * 顶层子进程时，孙子进程仍占着 stdout/stderr 管道 -> Node 的 `'close'` 事件永远不
 * 触发 -> 调用方 Promise 一直 pending，超时形同虚设。
 *
 * 本 helper 的保证：
 *   1. **进程组 / 进程树 kill**：Unix 下 `detached:true` 让子进程成为独立进程组
 *      leader，超时时 `process.kill(-pid, SIG)` 收掉整组；Windows 下走
 *      `taskkill /pid <pid> /T /F` 递归。
 *   2. **两段式 kill**：先 SIGTERM 给 `killGraceMs`（默认 2s）优雅期，仍不退就
 *      SIGKILL 兜底。
 *   3. **双轨超时**：
 *        - `timeoutMs`：总超时（兜底硬上限）。
 *        - `idleTimeoutMs`：N 秒内 stdout/stderr 一字节都没有 -> 视为卡死，立即
 *          kill 并 resolve。每次有数据 chunk 都会续命 idle 计时器。这给「真在
 *          跑」的命令（npm install 边下边打进度）让出空间，又能在 30s 内就发现
 *          「真卡死」（DNS hang / TCP 黑洞 / WSL 跨调 .cmd 死循环）。
 *        - 同时返回 `lastOutputAt` / `idleTimedOut` / `bytesOut`，让上层把
 *          「最后一次输出在 X 秒前 / 累计 0 字节」这种进度信号带给模型，不再
 *          黑盒。
 *   4. **超时立即返回**：到时间立刻 resolve，**不再等 `'close'`**。同时
 *      `destroy()` 掉 stdout/stderr，释放 fd。
 *   5. **single-resolve 守卫**：超时 / close / error 任一先触发，其余忽略。
 *   6. **stdout 软上限**：超过 `maxOutputBytes` 时自动 kill 进程树，避免
 *      glob patterns like '**\/*' that would blow up memory.
 *
 * 注意 ripgrep 那种「单进程、几乎不会派生子进程」的命令也能用本 helper，但因为它
 * 通常需要逐行解析 stdout / 软上限触顶 kill，所以仍保留 search.ts 自己的版本。
 */

const isWindows = process.platform === "win32";
/** Absolute per-process capture ceiling (64 MiB) so V8 string limits can never throw RangeError. */
const HARD_MAX_CAPTURE_BYTES = 64 * 1024 * 1024;
const activeManagedChildren = new Set<ChildProcessWithoutNullStreams>();

function killManagedChild(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    if (isWindows) {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        cwd: tmpdir(),
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      process.kill(-child.pid, signal);
    }
  } catch {
    try { child.kill(signal); } catch {}
  }
}

export async function killAllManagedProcesses(timeoutMs = 2_000): Promise<void> {
  const children = [...activeManagedChildren];
  if (children.length === 0) return;

  await Promise.allSettled(
    children.map((child) =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          activeManagedChildren.delete(child);
          resolve();
          return;
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(escalateTimer);
          clearTimeout(deadlineTimer);
          activeManagedChildren.delete(child);
          resolve();
        };
        const escalateTimer = setTimeout(() => {
          if (!done) killManagedChild(child, "SIGKILL");
        }, Math.min(250, timeoutMs));
        const deadlineTimer = setTimeout(finish, timeoutMs);
        child.once("close", finish);
        child.once("error", finish);
        killManagedChild(child, "SIGTERM");
      }),
    ),
  );
}

export interface RunManagedProcessOptions {
  /** 总超时（ms）。到时间 SIGTERM 整组并立刻 resolve。 */
  timeoutMs: number;
  /**
   * 空闲超时（ms）。N ms 内 stdout/stderr 一字节都没有 -> 视为卡死，立即 kill。
   * 每次收到 chunk 都会重置计时器。传 0 或不传 = 不启用 idle 监控。
   *
   * 推荐值：
   *   - 普通调研/HTTP 类命令（opencli）：30s
   *   - 包管理 / 编译类（npm install / build）：60s
   *   - 完全自定义：根据命令性质给
   *
   * 注意：idle 触发不等同于失败，只是「这条命令很可能挂了」的强信号。
   */
  idleTimeoutMs?: number;
  /** 是否通过 shell 解释 `command`。默认 false（argv 模式，最安全）。 */
  shell?: boolean | string;
  /** 环境变量（默认透传 process.env）。 */
  env?: NodeJS.ProcessEnv;
  /** SIGTERM -> SIGKILL 的优雅期，默认 2000ms。 */
  killGraceMs?: number;
  /**
   * stdout+stderr 字节软上限。超过则立即 kill 进程树并以 `{ overflowed: true }`
   * 返回。默认 1 MiB；传 0 表示不限。
   */
  maxOutputBytes?: number;
  /** 子进程工作目录。 */
  cwd?: string;
  /** Windows 下隐藏窗口。默认 true。 */
  windowsHide?: boolean;
  /**
   * 可选的 stdin 数据。设置后 stdio[0] 从 "ignore" 切换为 "pipe"，
   * spawn 后将数据写入子进程 stdin 并 end()。
   * EPIPE 错误（子进程提前退出）会被静默处理。
   */
  stdin?: string;
}

export interface ManagedProcessResult {
  /** code === 0 && !timedOut && !idleTimedOut && !spawnError && !overflowed。 */
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** 总超时触发？ */
  timedOut: boolean;
  /** 空闲超时触发？（N 秒内无任何输出）- 比总超时强得多的「卡死」信号。 */
  idleTimedOut: boolean;
  overflowed: boolean;
  /** spawn 抛错时（ENOENT 等）的描述；spawn 成功后为 undefined。 */
  spawnError?: string;
  /** 子进程总耗时（ms），方便调用方上报。 */
  durationMs: number;
  /** 最近一次有 stdout/stderr 输出距 resolve 的毫秒数；从未输出过 = 等于 durationMs。 */
  msSinceLastOutput: number;
  /** stdout+stderr 总字节数。配合 msSinceLastOutput 让上层判断「这次到底有没有跑」。 */
  bytesOut: number;
}

/**
 * 跑一个命令；返回值永远不会 reject（错误以字段形式回传）。
 *
 * @param command 可执行名或 shell 字符串（取决于 `shell`）。
 * @param args   argv（shell 模式下通常为空，命令本身写在 `command` 里）。
 */
export function runManagedProcess(
  command: string,
  args: string[],
  opts: RunManagedProcessOptions,
): Promise<ManagedProcessResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const killGraceMs = opts.killGraceMs ?? 2000;
    const maxOutputBytes = opts.maxOutputBytes ?? 1024 * 1024;
    const idleTimeoutMs = opts.idleTimeoutMs ?? 0;

    let lastOutputAt = startedAt;
    let resolved = false;
    const finalize = (
      r: Omit<ManagedProcessResult, "durationMs" | "msSinceLastOutput" | "bytesOut"> & {
        bytesOut: number;
      },
    ) => {
      if (resolved) return;
      resolved = true;
      const now = Date.now();
      resolve({
        ...r,
        durationMs: now - startedAt,
        msSinceLastOutput: now - lastOutputAt,
      });
    };

    const spawnOpts: SpawnOptions = {
      stdio: [opts.stdin != null ? "pipe" : "ignore", "pipe", "pipe"],
      shell: opts.shell ?? false,
      env: opts.env ?? process.env,
      cwd: opts.cwd ?? tmpdir(),
      // Unix 下另起进程组；Windows 用 taskkill /T 递归更靠谱
      ...(isWindows
        ? { windowsHide: opts.windowsHide ?? true }
        : { detached: true }),
    };

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, args, spawnOpts) as ChildProcessWithoutNullStreams;
      activeManagedChildren.add(child);
    } catch (e) {
      finalize({
        success: false,
        stdout: "",
        stderr: "",
        exitCode: null,
        signal: null,
        timedOut: false,
        idleTimedOut: false,
        overflowed: false,
        spawnError: e instanceof Error ? e.message : String(e),
        bytesOut: 0,
      });
      return;
    }

    // --- stdin pipe injection ---
    if (opts.stdin != null && child.stdin) {
      child.stdin.on("error", () => {}); // 静默 EPIPE（子进程提前退出）
      child.stdin.write(opts.stdin);
      child.stdin.end();
    }

    let stdout = "";
    let stderr = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let totalBytes = 0;
    let timedOut = false;
    let idleTimedOut = false;
    let overflowed = false;
    let killEscalateTimer: NodeJS.Timeout | null = null;
    let idleTimer: NodeJS.Timeout | null = null;

    const killTree = (signal: NodeJS.Signals) => {
      killManagedChild(child, signal);
    };

    /** 把 stdout/stderr 立即解绑并关掉、释放 fd，防止子树死前继续往父写导致内存暴涨。 */
    const detachStreams = () => {
      try {
        child.stdout?.removeAllListeners("data");
        child.stdout?.destroy();
      } catch {
        /* ignore */
      }
      try {
        child.stderr?.removeAllListeners("data");
        child.stderr?.destroy();
      } catch {
        /* ignore */
      }
    };

    const clearTimers = () => {
      clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      if (killEscalateTimer) clearTimeout(killEscalateTimer);
    };

    const escalateKill = () => {
      killTree("SIGTERM");
      killEscalateTimer = setTimeout(() => killTree("SIGKILL"), killGraceMs);
      killEscalateTimer.unref?.();
    };

    const onTotalTimeout = () => {
      if (resolved) return;
      timedOut = true;
      clearTimers();
      escalateKill();
      detachStreams();
      finalize({
        success: false,
        stdout,
        stderr,
        exitCode: null,
        signal: null,
        timedOut: true,
        idleTimedOut: false,
        overflowed: false,
        bytesOut: totalBytes,
      });
    };

    const onIdleTimeout = () => {
      if (resolved) return;
      idleTimedOut = true;
      clearTimers();
      escalateKill();
      detachStreams();
      finalize({
        success: false,
        stdout,
        stderr,
        exitCode: null,
        signal: null,
        timedOut: false,
        idleTimedOut: true,
        overflowed: false,
        bytesOut: totalBytes,
      });
    };

    const timer = setTimeout(onTotalTimeout, opts.timeoutMs);
    const armIdleTimer = () => {
      if (idleTimeoutMs <= 0 || resolved) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(onIdleTimeout, idleTimeoutMs);
    };
    armIdleTimer();

    const effectiveCap =
      maxOutputBytes > 0
        ? Math.min(maxOutputBytes, HARD_MAX_CAPTURE_BYTES)
        : HARD_MAX_CAPTURE_BYTES;

    const onChunk = (which: "stdout" | "stderr", chunk: Buffer) => {
      if (resolved || overflowed || timedOut || idleTimedOut) return;
      const remaining = Math.max(0, effectiveCap - totalBytes);
      totalBytes += chunk.length;
      lastOutputAt = Date.now();

      if (remaining > 0) {
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        try {
          if (which === "stdout") stdout += stdoutDecoder.write(slice);
          else stderr += stderrDecoder.write(slice);
        } catch {
          // Guard against V8 RangeError: Invalid string length — trigger overflow cleanly instead of crashing main process.
          totalBytes = effectiveCap + 1;
        }
      }

      if (totalBytes > effectiveCap) {
        overflowed = true;
        clearTimers();
        escalateKill();
        detachStreams();
        try { stdout += stdoutDecoder.end(); } catch { /* ignore */ }
        try { stderr += stderrDecoder.end(); } catch { /* ignore */ }
        finalize({
          success: false,
          stdout,
          stderr,
          exitCode: null,
          signal: null,
          timedOut: false,
          idleTimedOut: false,
          overflowed: true,
          bytesOut: totalBytes,
        });
        return;
      }

      armIdleTimer(); // 续命 idle 计时器
    };

    child.stdout?.on("data", (d: Buffer) => onChunk("stdout", d));
    child.stderr?.on("data", (d: Buffer) => onChunk("stderr", d));

    child.on("error", (err) => {
      activeManagedChildren.delete(child);
      clearTimers();
      finalize({
        success: false,
        stdout,
        stderr,
        exitCode: null,
        signal: null,
        timedOut: false,
        idleTimedOut: false,
        overflowed: false,
        spawnError: err.message,
        bytesOut: totalBytes,
      });
    });

    child.on("close", (code, signal) => {
      activeManagedChildren.delete(child);
      clearTimers();
      if (resolved) return; // 超时/溢出已 resolve 过
      try { stdout += stdoutDecoder.end(); } catch { /* ignore */ }
      try { stderr += stderrDecoder.end(); } catch { /* ignore */ }
      finalize({
        success: !timedOut && !idleTimedOut && !overflowed && code === 0,
        stdout,
        stderr,
        exitCode: code,
        signal: (signal as NodeJS.Signals | null) ?? null,
        timedOut,
        idleTimedOut,
        overflowed,
        bytesOut: totalBytes,
      });
    });
  });
}

/** 简化签名：拼好 stdout+stderr，常见调用方按需取。 */
export function combineOutput(r: ManagedProcessResult): string {
  let out = r.stdout || "";
  if (r.stderr) out += (out ? "\n" : "") + "[stderr]\n" + r.stderr;
  return out;
}

/**
 * 格式化「进度尾注」给 LLM 看。例如：
 *   `[progress] ran 12.4s, last output 12.4s ago, 0 bytes`
 *
 * 在 idle / 总超时 / spawn 失败时把它贴在错误消息后面，模型能立刻识别
 * 「这次到底有没有产出 / 是不是一直挂着」。
 */
export function formatProgressFooter(r: ManagedProcessResult): string {
  const sec = (ms: number) => (ms / 1000).toFixed(1);
  return `[progress] ran ${sec(r.durationMs)}s, last output ${sec(r.msSinceLastOutput)}s ago, ${r.bytesOut} bytes`;
}
