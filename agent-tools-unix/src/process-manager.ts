/**
 * LocalProcessManager — ProcessManager 的 Unix 实现（host-dual-mode tasks 3.1）。
 *
 * - spawn：child_process.spawn（killTree 时 detached: true 建立独立进程组）
 * - killTree：process.kill(-pid, signal) 杀整个进程组（契约 D2 语义）
 * - kill 宽限期：SIGTERM → killGraceMs → SIGKILL
 * - killAll：best-effort（单点失败不阻塞其余清理）
 */

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type {
  ProcessManager,
  ProcessSpec,
  ProcessHandle,
  ProcessExitInfo,
} from "@zero/agent-tools-core";

const DEFAULT_KILL_GRACE_MS = 2_000;

interface ManagedProcess {
  child: ChildProcess;
  spec: ProcessSpec;
  exitInfo?: ProcessExitInfo;
  exitWaiters: Array<(info: ProcessExitInfo) => void>;
  exitHandlers: Array<(info: ProcessExitInfo) => void>;
  killPromise?: Promise<void>;
}

export class UnixProcessManager implements ProcessManager {
  private readonly processes = new Map<string, ManagedProcess>();

  async spawn(spec: ProcessSpec): Promise<ProcessHandle> {
    const killTree = spec.killTree ?? true;
    const child = nodeSpawn(spec.cmd, spec.args ?? [], {
      cwd: spec.cwd ?? tmpdir(),
      env: spec.env ? { ...process.env, ...spec.env } : process.env,
      // detached：独立进程组，killTree 时可 process.kill(-pid) 整组终止
      detached: killTree,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const id = randomUUID();
    const managed: ManagedProcess = { child, spec, exitWaiters: [], exitHandlers: [] };
    this.processes.set(id, managed);

    child.on("exit", (code, signal) => {
      const info: ProcessExitInfo = { exitCode: code, ...(signal ? { signal } : {}) };
      managed.exitInfo = info;
      for (const w of managed.exitWaiters.splice(0)) w(info);
      for (const h of managed.exitHandlers.splice(0)) h(info);
    });
    child.on("error", (err) => {
      // spawn 失败（ENOENT 等）：以非零退出收尾
      const info: ProcessExitInfo = { exitCode: null, ...(err.message ? {} : {}) };
      managed.exitInfo = info;
      for (const w of managed.exitWaiters.splice(0)) w(info);
      for (const h of managed.exitHandlers.splice(0)) h(info);
    });

    const self = this;
    const handle: ProcessHandle = {
      id,
      get pid() { return child.pid; },
      get exitInfo() { return managed.exitInfo; },
      stdout: child.stdout ?? (async function* () {})(),
      stderr: child.stderr ?? (async function* () {})(),
      wait(): Promise<ProcessExitInfo> {
        if (managed.exitInfo) return Promise.resolve(managed.exitInfo);
        return new Promise((resolve) => managed.exitWaiters.push(resolve));
      },
      kill: (signal?: NodeJS.Signals) => self.killProcess(managed, signal),
      onExit(handler) {
        if (managed.exitInfo) {
          handler(managed.exitInfo);
          return () => {};
        }
        managed.exitHandlers.push(handler);
        return () => {
          const i = managed.exitHandlers.indexOf(handler);
          if (i >= 0) managed.exitHandlers.splice(i, 1);
        };
      },
    };
    return handle;
  }

  get(id: string): ProcessHandle | null {
    const managed = this.processes.get(id);
    if (!managed) return null;
    // 简化：get 返回轻量视图（完整句柄在 spawn 返回值中持有）
    return {
      id,
      get pid() { return managed.child.pid; },
      get exitInfo() { return managed.exitInfo; },
      stdout: managed.child.stdout ?? (async function* () {})(),
      stderr: managed.child.stderr ?? (async function* () {})(),
      wait: () => (managed.exitInfo ? Promise.resolve(managed.exitInfo) : new Promise<ProcessExitInfo>((resolve) => managed.exitWaiters.push(resolve))),
      kill: (signal?: NodeJS.Signals) => this.killProcess(managed, signal),
      onExit(handler) {
        if (managed.exitInfo) { handler(managed.exitInfo); return () => {}; }
        managed.exitHandlers.push(handler);
        return () => {
          const i = managed.exitHandlers.indexOf(handler);
          if (i >= 0) managed.exitHandlers.splice(i, 1);
        };
      },
    };
  }

  list(): ProcessHandle[] {
    return [...this.processes.keys()].map((id) => this.get(id)!);
  }

  async kill(id: string, signal?: NodeJS.Signals): Promise<void> {
    const managed = this.processes.get(id);
    if (!managed || managed.exitInfo) return;
    await this.killProcess(managed, signal);
  }

  async killAll(): Promise<void> {
    // best-effort：单点失败不阻塞其余清理（契约「宿主退出兜底」语义）
    await Promise.allSettled(
      [...this.processes.values()]
        .filter((m) => !m.exitInfo)
        .map((m) => this.killProcess(m)),
    );
  }

  /** 核心终止：killTree → 进程组信号；宽限期后 SIGKILL */
  private async killProcess(managed: ManagedProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
    if (managed.exitInfo) return;
    if (managed.killPromise) return managed.killPromise;

    const killTree = managed.spec.killTree ?? true;
    const graceMs = managed.spec.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    const pid = managed.child.pid;

    const sendSignal = (sig: NodeJS.Signals) => {
      try {
        if (killTree && pid !== undefined) {
          // 负 pid = 杀整个进程组（detached spawn 建立组）
          process.kill(-pid, sig);
        } else {
          managed.child.kill(sig);
        }
      } catch {
        // 进程已死：ESRCH，忽略
      }
    };

    managed.killPromise = (async () => {
      sendSignal(signal);
      // 等待退出（宽限期封顶）；exit 事件经 child.on("exit") 已置 exitInfo
      await new Promise<void>((resolve) => {
        if (managed.exitInfo) return resolve();
        const t = setTimeout(() => resolve(), graceMs);
        managed.exitHandlers.push(() => { clearTimeout(t); resolve(); });
      });
      if (managed.exitInfo) return;
      // 宽限期未退：强杀（SIGKILL 不可被忽略，进程组必死）
      sendSignal("SIGKILL");
      await new Promise<void>((resolve) => {
        if (managed.exitInfo) return resolve();
        const check = setInterval(() => {
          if (managed.exitInfo) { clearInterval(check); resolve(); }
        }, 50);
        setTimeout(() => { clearInterval(check); resolve(); }, graceMs);
      });
    })();

    return managed.killPromise;
  }
}
