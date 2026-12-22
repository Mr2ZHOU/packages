import { spawn, type ChildProcess } from "node:child_process";
import { writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import type { ExecResult, ShellExecutor } from "@zero/agent-tools-core";

const activeChildren = new Set<ChildProcess>();

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid) {
      process.kill(-child.pid, signal);
      return;
    }
  } catch {
    // Fall back to direct child kill when process group is unavailable.
  }
  try { child.kill(signal); } catch {}
}

export async function killAllUnixShellProcesses(timeoutMs = 2_000): Promise<void> {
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
          clearTimeout(escalateTimer);
          clearTimeout(deadlineTimer);
          activeChildren.delete(child);
          resolve();
        };
        const escalateTimer = setTimeout(() => {
          if (!done) signalProcessGroup(child, "SIGKILL");
        }, Math.min(250, timeoutMs));
        const deadlineTimer = setTimeout(finish, timeoutMs);
        child.once("exit", finish);
        child.once("close", finish);
        child.once("error", finish);
        signalProcessGroup(child, "SIGTERM");
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
      }),
    ),
  );
}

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
    let output = "";
    let error = "";
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let overallTimer: ReturnType<typeof setTimeout> | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(command, args, {
      cwd: cwd ?? tmpdir(),
      env: env ? { ...process.env, ...env } : undefined,
      detached: true,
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
      resolve({
        success: !timedOut && !idleTimedOut && child.exitCode === 0,
        output: (output + (error ? `\n[stderr]\n${error}` : "")).trim() || "(no output)",
        exitCode: child.exitCode,
        signal: null,
        timedOut,
        idleTimedOut,
        progressFooter: `[unix] ${Date.now() - started}ms`,
      });
    };

    const kill = (idle: boolean) => {
      signalProcessGroup(child, "SIGTERM");
      if (!settleTimer) {
        settleTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            signalProcessGroup(child, "SIGKILL");
          }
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

    child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); armIdle(); });
    child.stderr?.on("data", (chunk: Buffer) => { error += chunk.toString(); armIdle(); });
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
          progressFooter: `[unix] ${Date.now() - started}ms`,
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

export const unixShellExecutor: ShellExecutor = {
  kind: "bash",
  run: (command, timeoutMs, idleTimeoutMs, cwd, stdin, env) => execute("/bin/bash", ["-c", command], timeoutMs, idleTimeoutMs, cwd, stdin, env),
  runScript: async (script, timeoutMs, idleTimeoutMs, cwd, stdin, env) => {
    const path = join(tmpdir(), `agent-unix-${randomUUID()}.sh`);
    await writeFile(path, script, "utf8");
    try { return await execute("/bin/bash", [path], timeoutMs, idleTimeoutMs, cwd, stdin, env); } finally { await unlink(path).catch(() => {}); }
  },
};
