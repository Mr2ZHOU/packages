/**
 * 远程 shell 执行器（D5）—— 实现本地 `ShellExecutor` 同一接口。
 *
 * 底层直接使用 `ssh2` 的 `conn.exec(command, { pty: false })`：
 * - `run`：捕获 stdout/stderr/exitCode；总超时 / 空闲超时 / 输出溢出均走分层终止：
 *   `SIGTERM`（优雅）→ 宽限期 → `SIGKILL` → `channel.close()/destroy()` → 最终兜底 `conn.end()`。
 * - `idleTimeout`：stdout/stderr 每来一个 chunk 就续命计时器（复用本地 idle 语义）。
 * - `runScript`：先 SFTP 写 `/tmp/zero-remote-<uuid>.sh`，再 `bash <tmp>`，执行后删除，
 *   绕开 `exec` 的 shell 转义与 heredoc 差异（与本地 `shouldUseScriptFile()` 思路一致）。
 *
 * 安全约定：本文件不接触任何凭据明文；`host` 仅用于 progressFooter 的 `[remote:<host>]`
 * 与审批前缀展示（非秘密）。
 */

import type { Client, ClientChannel, SFTPWrapper } from "ssh2";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { ShellExecutor, ExecResult } from "../shell/types.js";

const MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * 分层终止参数：
 * - TERM_GRACE_MS：SIGTERM 发出后等待 channel 正常 close 的宽限期。
 * - KILL_GRACE_MS：SIGKILL（及 channel.close/destroy）发出后仍无响应的兜底宽限期，
 *   到期才回退到 conn.end()（断开整条连接）。
 */
const TERM_GRACE_MS = 500;
const KILL_GRACE_MS = 500;

export interface RemoteShellExecutorOptions {
  /** 已 ready 的 ssh2 连接（由连接池 acquire 提供） */
  conn: Client;
  /** 目标主机展示标识（如 user@host:port，非秘密） */
  host: string;
}

interface RemoteExecOutcome {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  idleTimedOut: boolean;
  overflowed: boolean;
  spawnError?: string;
  durationMs: number;
  msSinceLastOutput: number;
  bytesOut: number;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function combineOutput(r: RemoteExecOutcome): string {
  let out = r.stdout || "";
  if (r.stderr) out += (out ? "\n" : "") + "[stderr]\n" + r.stderr;
  return out;
}

function formatProgressFooter(
  host: string,
  durationMs: number,
  msSinceLastOutput: number,
  bytesOut: number,
): string {
  const sec = (ms: number) => (ms / 1000).toFixed(1);
  return `[remote:${host}] [progress] ran ${sec(durationMs)}s, last output ${sec(
    msSinceLastOutput,
  )}s ago, ${bytesOut} bytes`;
}

function toExecResult(
  r: RemoteExecOutcome,
  idleTimeoutMs: number,
  timeoutMs: number,
  host: string,
): ExecResult {
  let output = combineOutput(r);
  if (r.idleTimedOut) {
    output +=
      (output ? "\n" : "") +
      `[idle-timeout] No output for ${(idleTimeoutMs / 1000).toFixed(
        0,
      )}s; remote process terminated (SIGTERM/SIGKILL) to interrupt command`;
  } else if (r.timedOut) {
    output +=
      (output ? "\n" : "") +
      `[timeout] Reached max ${(timeoutMs / 1000).toFixed(
        0,
      )}s; remote process terminated (SIGTERM/SIGKILL) to interrupt command`;
  }
  if (r.overflowed) {
    output +=
      (output ? "\n" : "") +
      "[overflow] Output exceeded 1MiB, remote process terminated (SIGTERM/SIGKILL)";
  }

  return {
    success:
      !r.timedOut && !r.idleTimedOut && !r.overflowed && !r.spawnError && r.exitCode === 0,
    output: output.trim() || "(no output)",
    exitCode: r.exitCode,
    signal: r.signal,
    timedOut: r.timedOut,
    idleTimedOut: r.idleTimedOut,
    spawnError: r.spawnError,
    progressFooter: formatProgressFooter(host, r.durationMs, r.msSinceLastOutput, r.bytesOut),
  };
}

/**
 * 用 `conn.exec` 执行一条命令并收集结果。
 * 返回值永不 reject（错误以字段回传），与本地 runManagedProcess 语义对齐。
 */
function execRemote(
  conn: Client,
  command: string,
  timeoutMs: number,
  idleTimeoutMs: number,
  stdin?: string,
): Promise<RemoteExecOutcome> {
  return new Promise<RemoteExecOutcome>((resolve) => {
    const startedAt = Date.now();
    let lastOutputAt = startedAt;
    let resolved = false;

    let stdout = "";
    let stderr = "";
    let totalBytes = 0;
    let exitCode: number | null = null;
    let signal: NodeJS.Signals | null = null;
    let timedOut = false;
    let idleTimedOut = false;
    let overflowed = false;
    let spawnError: string | undefined;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    let totalTimer: NodeJS.Timeout | null = null;
    let idleTimer: NodeJS.Timeout | null = null;
    let termGraceTimer: NodeJS.Timeout | null = null;
    let killGraceTimer: NodeJS.Timeout | null = null;

    let channel: ClientChannel | null = null;
    // 分层终止已启动：宽限期 / 兜底计时器已在运转，避免被后续 chunk 重复触发。
    let terminating = false;

    const clearTimers = () => {
      if (totalTimer) clearTimeout(totalTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (termGraceTimer) clearTimeout(termGraceTimer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
    };

    const finalize = () => {
      if (resolved) return;
      resolved = true;
      try { stdout += stdoutDecoder.end(); } catch { /* ignore */ }
      try { stderr += stderrDecoder.end(); } catch { /* ignore */ }
      clearTimers();
      const now = Date.now();
      resolve({
        stdout,
        stderr,
        exitCode,
        signal,
        timedOut,
        idleTimedOut,
        overflowed,
        spawnError,
        durationMs: now - startedAt,
        msSinceLastOutput: now - lastOutputAt,
        bytesOut: totalBytes,
      });
    };

    /**
     * 分层终止远端进程（total / idle timeout 与 overflow 共用）：
     *   SIGTERM → 宽限期(TERM_GRACE_MS) → SIGKILL + close/destroy → 兜底(conn.end)
     * 全程不提前 finalize：只有 channel 真正 close、或 killGrace 耗尽后兜底 conn.end()
     * 时才 resolve。若远端不支持 signal，close() 仍会触发 close 事件并走正常 finalize。
     */
    const beginTermination = () => {
      if (resolved || terminating) return;
      terminating = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (channel) {
        try {
          channel.signal("SIGTERM");
        } catch {
          /* 远端/连接异常时忽略，走兜底 close */
        }
        termGraceTimer = setTimeout(() => {
          if (resolved) return;
          try {
            channel?.signal("SIGKILL");
          } catch {
            /* ignore */
          }
          try {
            channel?.close();
          } catch {
            /* ignore */
          }
          killGraceTimer = setTimeout(() => {
            if (resolved) return;
            conn.end(); // 最终兜底：断开整条连接（不保证远端进程存活，R1 已知边界）
            finalize();
          }, KILL_GRACE_MS);
        }, TERM_GRACE_MS);
      } else {
        // channel 尚未建立（exec 回调未返回）：留给回调里的 err 分支或直接兜底。
        conn.end();
        finalize();
      }
    };

    const onTotalTimeout = () => {
      if (resolved) return;
      timedOut = true;
      beginTermination();
    };

    const onIdleTimeout = () => {
      if (resolved) return;
      idleTimedOut = true;
      beginTermination();
    };

    const armIdleTimer = () => {
      if (idleTimeoutMs <= 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(onIdleTimeout, idleTimeoutMs);
    };

    const onChunk = (which: "stdout" | "stderr", chunk: Buffer) => {
      if (resolved || terminating || overflowed) return;
      const cap = MAX_OUTPUT_BYTES > 0 ? MAX_OUTPUT_BYTES : 64 * 1024 * 1024;
      const remaining = Math.max(0, cap - totalBytes);
      totalBytes += chunk.length;
      lastOutputAt = Date.now();
      if (remaining > 0) {
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        try {
          if (which === "stdout") stdout += stdoutDecoder.write(slice);
          else stderr += stderrDecoder.write(slice);
        } catch {
          totalBytes = cap + 1;
        }
      }
      if (totalBytes > cap && !overflowed && !timedOut && !idleTimedOut) {
        overflowed = true;
        try { channel?.removeAllListeners("data"); } catch { /* ignore */ }
        try { channel?.stderr?.removeAllListeners("data"); } catch { /* ignore */ }
        beginTermination();
        return;
      }
      armIdleTimer();
    };

    totalTimer = setTimeout(onTotalTimeout, timeoutMs);

    conn.exec(command, { pty: false }, (err, ch) => {
      if (resolved) return;
      if (err) {
        spawnError = err.message;
        finalize();
        return;
      }
      channel = ch as ClientChannel;
      ch.on("data", (d: Buffer) => onChunk("stdout", d));
      ch.stderr.on("data", (d: Buffer) => onChunk("stderr", d));
      ch.on("exit", (code: number | null, sig?: string) => {
        if (typeof code === "number") exitCode = code;
        else if (sig) signal = sig as NodeJS.Signals;
      });
      ch.on("close", () => finalize());
      ch.on("error", (e: Error) => {
        if (resolved) return;
        spawnError = e.message;
        finalize();
      });

      // stdin 注入（EPIPE 静默处理）
      if (stdin != null && ch.stdin) {
        ch.stdin.on("error", () => {});
        ch.stdin.write(stdin);
        ch.stdin.end();
      }

      armIdleTimer();
    });
  });
}

function getSftp(conn: Client): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    conn.sftp((err, sftp) => (err ? reject(err) : resolve(sftp)));
  });
}

function sftpWriteFile(sftp: SFTPWrapper, path: string, data: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.writeFile(path, data, (err) => (err ? reject(err) : resolve()));
  });
}

function sftpUnlink(sftp: SFTPWrapper, path: string): Promise<void> {
  return new Promise((resolve) => {
    sftp.unlink(path, () => resolve()); // 删除失败忽略（临时文件，不影响结果）
  });
}

function wrapCwd(command: string, cwd?: string): string {
  return cwd ? `cd ${shellQuote(cwd)} && ${command}` : command;
}

/**
 * 远程 ShellExecutor 实现（kind 恒为 "bash"）。
 */
export class RemoteShellExecutor implements ShellExecutor {
  readonly kind = "bash" as const;

  constructor(
    private readonly conn: Client,
    private readonly host: string,
  ) {}

  async run(
    command: string,
    timeoutMs: number,
    idleTimeoutMs: number,
    cwd?: string,
    stdin?: string,
  ): Promise<ExecResult> {
    const r = await execRemote(
      this.conn,
      wrapCwd(command, cwd),
      timeoutMs,
      idleTimeoutMs,
      stdin,
    );
    return toExecResult(r, idleTimeoutMs, timeoutMs, this.host);
  }

  async runScript(
    script: string,
    timeoutMs: number,
    idleTimeoutMs: number,
    cwd?: string,
    stdin?: string,
  ): Promise<ExecResult> {
    // 默认落在 /tmp；多数 Linux 发行版均有该目录（TMPDIR 差异见已知限制 R1 备注）。
    const tmpPath = `/tmp/zero-remote-${randomUUID()}.sh`;
    let sftp: SFTPWrapper | null = null;
    let wrote = false;
    try {
      sftp = await getSftp(this.conn);
      await sftpWriteFile(sftp, tmpPath, script);
      wrote = true;
      const r = await execRemote(
        this.conn,
        wrapCwd(`bash ${shellQuote(tmpPath)}`, cwd),
        timeoutMs,
        idleTimeoutMs,
        stdin,
      );
      return toExecResult(r, idleTimeoutMs, timeoutMs, this.host);
    } catch (err) {
      return toExecResult(
        {
          stdout: "",
          stderr: "",
          exitCode: null,
          signal: null,
          timedOut: false,
          idleTimedOut: false,
          overflowed: false,
          spawnError: err instanceof Error ? err.message : String(err),
          durationMs: 0,
          msSinceLastOutput: 0,
          bytesOut: 0,
        },
        idleTimeoutMs,
        timeoutMs,
        this.host,
      );
    } finally {
      if (wrote && sftp) await sftpUnlink(sftp, tmpPath).catch(() => {});
      if (sftp) {
        try {
          sftp.end();
        } catch {
          /* ignore */
        }
      }
    }
  }
}
