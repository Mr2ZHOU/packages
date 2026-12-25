import { execFile, spawn, type ChildProcess } from "node:child_process";
import { writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import type { ExecResult, ShellExecutor } from "@zero/agent-tools-core";

const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
let gb18030Decoder: TextDecoder | null | undefined;

function getGb18030Decoder(): TextDecoder | null {
  if (gb18030Decoder !== undefined) return gb18030Decoder;
  try {
    gb18030Decoder = new TextDecoder("gb18030");
  } catch {
    gb18030Decoder = null;
  }
  return gb18030Decoder;
}

function looksLikeUtf16Le(buf: Buffer): boolean {
  if (buf.length < 2) return false;
  if (buf[0] === 0xff && buf[1] === 0xfe) return true;
  if (buf.length < 4 || buf.length % 2 !== 0) return false;

  let evenNul = 0;
  let oddNul = 0;
  let hasUtf16Newline = false;
  const pairs = buf.length / 2;
  for (let i = 0; i < buf.length; i += 2) {
    const lo = buf[i]!;
    const hi = buf[i + 1]!;
    if (lo === 0) evenNul += 1;
    if (hi === 0) {
      oddNul += 1;
      if (lo === 0x0a || lo === 0x0d) hasUtf16Newline = true;
    }
  }
  if (oddNul < 2) return false;
  if (oddNul < evenNul * 4) return false;
  return hasUtf16Newline || oddNul / pairs >= 0.15;
}

/**
 * Decode raw Windows process stdout/stderr bytes cleanly:
 * 1. UTF-16LE (BOM or BOM-less, e.g. `wsl.exe` / `cmd /u`)
 * 2. Strict UTF-8 (strip optional UTF-8 BOM)
 * 3. GB18030 / CP936 fallback for Chinese Windows native CLI tools
 */
export function decodeWindowsOutput(buf: Buffer): string {
  if (buf.length === 0) return "";
  if (looksLikeUtf16Le(buf)) {
    const slice = buf[0] === 0xff && buf[1] === 0xfe ? buf.subarray(2) : buf;
    return slice.toString("utf16le").replace(/^\uFEFF/, "");
  }
  try {
    return UTF8_FATAL_DECODER.decode(buf).replace(/^\uFEFF/, "");
  } catch {
    const gb = getGb18030Decoder();
    if (gb) {
      try {
        return gb.decode(buf).replace(/^\uFEFF/, "");
      } catch {
        // Fall through to permissive UTF-8
      }
    }
    return buf.toString("utf8").replace(/^\uFEFF/, "");
  }
}

export interface WindowsShellExecutorDeps {
  spawnProcess?: typeof spawn;
  killTree?: (pid: number) => Promise<void>;
  defaultShell?: string;
}

const activeChildren = new Set<ChildProcess>();

export function killWindowsProcessTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { cwd: tmpdir(), windowsHide: true }, () => {
      resolve();
    });
  });
}

function terminateChild(child: ChildProcess, killTree: (pid: number) => Promise<void>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const pid = child.pid;
  if (pid !== undefined) {
    return killTree(pid).catch(() => {
      try { child.kill(); } catch {}
    });
  }
  try { child.kill(); } catch {}
  return Promise.resolve();
}

export async function killAllWindowsShellProcesses(
  timeoutMs = 2_000,
  killTree: (pid: number) => Promise<void> = killWindowsProcessTree,
): Promise<void> {
  const children = [...activeChildren];
  if (children.length === 0) return;

  await Promise.allSettled(
    children.map((child) =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          activeChildren.delete(child);
          resolve();
          return;
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          activeChildren.delete(child);
          resolve();
        };
        const timer = setTimeout(finish, timeoutMs);
        child.once("exit", finish);
        child.once("close", finish);
        child.once("error", finish);
        void terminateChild(child, killTree).then(() => {
          try { child.stdout?.destroy(); } catch {}
          try { child.stderr?.destroy(); } catch {}
          if (child.exitCode !== null || child.signalCode !== null) finish();
        });
      }),
    ),
  );
}

export function createWindowsShellExecutor(deps: WindowsShellExecutorDeps = {}): ShellExecutor {
  const spawnProcess = deps.spawnProcess ?? spawn;
  const killTree = deps.killTree ?? killWindowsProcessTree;
  const defaultShell = deps.defaultShell ?? "powershell.exe";

  async function execute(
    command: string,
    args: string[],
    timeoutMs: number,
    idleTimeoutMs: number,
    cwd?: string,
    stdin?: string,
    env?: Record<string, string>,
  ): Promise<ExecResult> {
    return new Promise((resolve) => {
      const started = Date.now();
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let overallTimer: ReturnType<typeof setTimeout> | undefined;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;

      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...(process.env.WSL_UTF8 === undefined ? { WSL_UTF8: "1" } : {}),
        ...(process.env.PYTHONUNBUFFERED === undefined ? { PYTHONUNBUFFERED: "1" } : {}),
        ...(process.env.PYTHONUTF8 === undefined ? { PYTHONUTF8: "1" } : {}),
        ...(env ?? {}),
      };
      const child = spawnProcess(command, args, {
        cwd: cwd ?? tmpdir(),
        env: childEnv,
        windowsHide: true,
        stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
      activeChildren.add(child);

      const clearTimers = () => {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
        if (overallTimer) { clearTimeout(overallTimer); overallTimer = undefined; }
        if (settleTimer) { clearTimeout(settleTimer); settleTimer = undefined; }
      };

      const finish = (timedOut = false, idleTimedOut = false) => {
        if (settled) return;
        settled = true;
        clearTimers();
        const output = decodeWindowsOutput(Buffer.concat(stdoutChunks));
        const error = decodeWindowsOutput(Buffer.concat(stderrChunks));
        resolve({
          success: !timedOut && !idleTimedOut && child.exitCode === 0,
          output: (output + (error ? `\n[stderr]\n${error}` : "")).trim() || "(no output)",
          exitCode: child.exitCode,
          signal: null,
          timedOut,
          idleTimedOut,
          progressFooter: `[windows] ${Date.now() - started}ms`,
        });
      };

      const kill = (idle: boolean) => {
        void terminateChild(child, killTree);
        if (!settleTimer) {
          settleTimer = setTimeout(() => {
            try { child.stdout?.destroy(); } catch {}
            try { child.stderr?.destroy(); } catch {}
            if (!settled) finish(!idle, idle);
          }, 200);
        }
      };

      const armIdle = () => {
        if (idleTimeoutMs > 0) {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => kill(true), idleTimeoutMs);
        }
      };

      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        armIdle();
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        armIdle();
      });
      child.on("error", (err) => {
        activeChildren.delete(child);
        if (!settled) {
          settled = true;
          clearTimers();
          resolve({
            success: false,
            output: err.message,
            exitCode: null,
            signal: null,
            timedOut: false,
            idleTimedOut: false,
            spawnError: err.message,
            progressFooter: `[windows] ${Date.now() - started}ms`,
          });
        }
      });
      child.on("close", () => {
        activeChildren.delete(child);
        if (!settled) finish();
      });

      if (stdin !== undefined && child.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.end(stdin);
      }

      armIdle();
      overallTimer = setTimeout(() => {
        if (!settled) kill(false);
      }, timeoutMs);
    });
  }

  return {
    kind: "powershell",
    run: (command, timeoutMs, idleTimeoutMs, cwd, stdin, env) => {
      const encoded = Buffer.from(command, "utf16le").toString("base64");
      return execute(
        defaultShell,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
        timeoutMs,
        idleTimeoutMs,
        cwd,
        stdin,
        env,
      );
    },
    runScript: async (script, timeoutMs, idleTimeoutMs, cwd, stdin, env) => {
      const path = join(tmpdir(), `agent-windows-${randomUUID()}.ps1`);
      // Windows PowerShell 5.1 reads BOM-less .ps1 files in the system ANSI codepage (e.g. GBK);
      // prepend UTF-8 BOM so UTF-8 paths and Chinese text execute reliably.
      const content = script.startsWith("\uFEFF") ? script : `\uFEFF${script}`;
      await writeFile(path, content, "utf8");
      try {
        return await execute(defaultShell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path], timeoutMs, idleTimeoutMs, cwd, stdin, env);
      } finally {
        await unlink(path).catch(() => {});
      }
    },
  };
}

export const windowsShellExecutor: ShellExecutor = createWindowsShellExecutor();
