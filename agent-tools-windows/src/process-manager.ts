/**
 * WindowsProcessManager — ProcessManager 的 Windows 实现（host-dual-mode tasks 3.2）。
 *
 * - spawn：child_process.spawn（stdio pipe，服务型进程输出可采摘）
 * - killTree：taskkill /PID <pid> /T /F（child.kill() 只杀直接子进程，
 *   Chrome/dev server 会留僵尸树——契约 D2 语义；Job Object 为备选实现留接口位）
 * - kill 宽限期：taskkill（无 /F 温和请求）→ killGraceMs → taskkill /F 强杀
 * - killAll：best-effort（单点失败不阻塞其余清理）
 */

import { spawn as nodeSpawn, execFile, type ChildProcess } from "node:child_process";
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

/** taskkill 执行器（测试可注入） */
export type TaskkillFn = (pid: number, force: boolean) => Promise<void>;

const defaultTaskkill: TaskkillFn = (pid, force) =>
  new Promise((resolve, reject) => {
    const args = force ? ["/PID", String(pid), "/T", "/F"] : ["/PID", String(pid), "/T"];
    execFile("taskkill", args, { cwd: tmpdir(), windowsHide: true }, (err) => (err ? reject(err) : resolve()));
  });

export class WindowsProcessManager implements ProcessManager {
  private readonly processes = new Map<string, ManagedProcess>();
  /** taskkill 注入位（Job Object 备选实现替换点） */
  taskkill: TaskkillFn = defaultTaskkill;

  async spawn(spec: ProcessSpec): Promise<ProcessHandle> {
    const child = nodeSpawn(spec.cmd, spec.args ?? [], {
      cwd: spec.cwd ?? tmpdir(),
      env: spec.env ? { ...process.env, ...spec.env } : process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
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
    child.on("error", () => {
      const info: ProcessExitInfo = { exitCode: null };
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
        if (managed.exitInfo) { handler(managed.exitInfo); return () => {}; }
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
    const self = this;
    return {
      id,
      get pid() { return managed.child.pid; },
      get exitInfo() { return managed.exitInfo; },
      stdout: managed.child.stdout ?? (async function* () {})(),
      stderr: managed.child.stderr ?? (async function* () {})(),
      wait: () => (managed.exitInfo ? Promise.resolve(managed.exitInfo) : new Promise<ProcessExitInfo>((resolve) => managed.exitWaiters.push(resolve))),
      kill: (signal?: NodeJS.Signals) => self.killProcess(managed, signal),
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
    await Promise.allSettled(
      [...this.processes.values()]
        .filter((m) => !m.exitInfo)
        .map((m) => this.killProcess(m)),
    );
  }

  /** 核心终止：taskkill /T（树）→ 宽限期 → taskkill /T /F 强杀 */
  private async killProcess(managed: ManagedProcess, _signal?: NodeJS.Signals): Promise<void> {
    if (managed.exitInfo) return;
    if (managed.killPromise) return managed.killPromise;

    const graceMs = managed.spec.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    const pid = managed.child.pid;
    if (pid === undefined) return;

    managed.killPromise = (async () => {
      // 温和请求（无 /F）：Windows 无 SIGTERM 等价物，taskkill /T 通知进程树退出
      try { await this.taskkill(pid, false); } catch { /* 已死或权限不足，继续 */ }
      await new Promise<void>((resolve) => {
        if (managed.exitInfo) return resolve();
        const t = setTimeout(() => resolve(), graceMs);
        managed.exitHandlers.push(() => { clearTimeout(t); resolve(); });
      });
      if (managed.exitInfo) return;
      // 强杀：/F 不可拒绝，/T 连带整树
      try { await this.taskkill(pid, true); } catch { /* 已死 */ }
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
