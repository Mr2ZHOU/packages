/**
 * NodePtyExecutor — PtyExecutor 的 Unix 实现（node-pty forkpty 后端）。
 *
 * pty-executor 变更 tasks 2.2：
 * - node-pty 动态 import（安装失败时 create 抛明确错误，诚实降级）
 * - 每会话独立输出环形缓冲（cap 可配，缺省 1MB，满丢头部）+ replay 字节偏移增量
 * - 三态生命周期：running → exited（缓冲保留）→ disposed（释放）
 * - kill 语义：SIGTERM → killGraceMs 宽限 → SIGKILL
 * - dispose：alive 先 kill 等 exit → 释放缓冲 → list 移除（幂等）
 */

import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import type {
  PtyCreateOptions,
  PtyExecutor,
  PtyExitInfo,
  PtyReplayResult,
  PtySession,
  PtySessionInfo,
} from "@zero/agent-tools-core";

/** node-pty 原生模块的最小形状（避免编译期依赖其类型） */
interface NativePtyProcess {
  readonly pid?: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(cb: (data: string) => void): void;
  onExit(cb: (exit: { exitCode: number; signal?: number }) => void): void;
}

interface NativePtyModule {
  spawn(file: string, args: string[], opts: Record<string, unknown>): NativePtyProcess;
}

/** 环形缓冲：cap 满丢头部；totalWritten 单调递增（偏移量基准） */
class OutputRingBuffer {
  private chunks: string[] = [];
  private bytes = 0;
  private totalWritten = 0;

  constructor(readonly capBytes: number) {}

  append(chunk: string): void {
    const len = Buffer.byteLength(chunk, "utf8");
    this.chunks.push(chunk);
    this.bytes += len;
    this.totalWritten += len;
    while (this.bytes > this.capBytes && this.chunks.length > 1) {
      const dropped = this.chunks.shift()!;
      this.bytes -= Buffer.byteLength(dropped, "utf8");
    }
  }

  /** sinceByte 起的输出；null = 偏移已超出缓冲（头部被丢，需全量重放） */
  read(sinceByte: number): { data: string; nextByte: number } | null {
    const bufferStart = this.totalWritten - this.bytes;
    if (sinceByte < bufferStart) return null;
    let remaining = sinceByte - bufferStart;
    let data = "";
    for (const chunk of this.chunks) {
      const len = Buffer.byteLength(chunk, "utf8");
      if (remaining >= len) {
        remaining -= len;
        continue;
      }
      data += remaining > 0 ? chunk.slice(remaining) : chunk;
      remaining = 0;
    }
    return { data, nextByte: this.totalWritten };
  }

  clear(): void {
    this.chunks = [];
    this.bytes = 0;
  }
}

export class NodePtySession implements PtySession {
  readonly terminalId: string;
  private _exitInfo?: PtyExitInfo;
  private readonly dataHandlers = new Set<(chunk: string) => void>();
  private readonly exitHandlers = new Set<(info: PtyExitInfo) => void>();
  private readonly buffer: OutputRingBuffer;
  private readonly graceMs: number;

  constructor(
    terminalId: string,
    private readonly native: NativePtyProcess,
    opts: PtyCreateOptions,
    private readonly registry: Set<NodePtySession>,
  ) {
    this.terminalId = terminalId;
    this.graceMs = opts.killGraceMs ?? 2000;
    this.buffer = new OutputRingBuffer(opts.bufferCapBytes ?? 1024 * 1024);

    native.onData((data) => {
      this.buffer.append(data);
      for (const h of this.dataHandlers) h(data);
    });
    native.onExit(({ exitCode, signal }) => {
      this._exitInfo = { exitCode, signal: signal !== undefined ? String(signal) : undefined };
      for (const h of this.exitHandlers) h(this._exitInfo);
    });
  }

  get exitInfo(): PtyExitInfo | undefined {
    return this._exitInfo;
  }

  write(data: string): void {
    if (this._exitInfo) return; // 静默丢弃（死面板输入）
    this.native.write(data);
  }

  resize(cols: number, rows: number): void {
    if (this._exitInfo) return;
    this.native.resize(cols, rows);
  }

  private signalProcessGroup(signal: NodeJS.Signals): void {
    const pid = this.native.pid;
    if (process.platform !== "win32" && typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) {
      // 交互式登录 shell 开启作业控制时，前后台子进程会分配独立 pgid 但共享 PTY 的 session id（sid === pid）。
      // 在 Linux/WSL 下扫描 /proc 找出同会话的全部进程及进程组一并终止，避免残留占用工作目录。
      if (process.platform === "linux") {
        try {
          const targets = new Set<number>([pid]);
          const groups = new Set<number>([pid]);
          for (const entry of readdirSync("/proc")) {
            if (!/^\d+$/.test(entry)) continue;
            const candidate = Number(entry);
            try {
              const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
              const closeParen = stat.lastIndexOf(")");
              if (closeParen < 0) continue;
              const fields = stat.slice(closeParen + 2).split(" ");
              const ppid = Number(fields[1]);
              const pgid = Number(fields[2]);
              const sid = Number(fields[3]);
              if (sid === pid || pgid === pid || ppid === pid) {
                targets.add(candidate);
                if (Number.isSafeInteger(pgid) && pgid > 0) groups.add(pgid);
              }
            } catch {
              /* process exited while scanning */
            }
          }
          for (const pgid of groups) {
            try { process.kill(-pgid, signal); } catch { /* ignore */ }
          }
          for (const target of targets) {
            try { process.kill(target, signal); } catch { /* ignore */ }
          }
        } catch {
          /* fallback below */
        }
      }
      try {
        process.kill(-pid, signal);
      } catch {
        /* process group may already have exited */
      }
    }
    try {
      this.native.kill(signal);
    } catch {
      /* pty may already have exited */
    }
  }

  async kill(): Promise<PtyExitInfo> {
    if (this._exitInfo) return this._exitInfo; // 幂等 no-op
    // 交互式登录 shell（如 bash -l）默认忽略 SIGTERM；先向整个 PTY 进程组发送 SIGHUP + SIGTERM。
    if (process.platform !== "win32") this.signalProcessGroup("SIGHUP");
    this.signalProcessGroup("SIGTERM");
    // 等宽限期；exit 事件未到则向整个进程组发送 SIGKILL 强杀
    const deadline = Date.now() + this.graceMs;
    while (!this._exitInfo && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    if (!this._exitInfo) {
      this.signalProcessGroup("SIGKILL");
      const hardDeadline = Date.now() + 2000;
      while (!this._exitInfo && Date.now() < hardDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      if (!this._exitInfo) {
        this._exitInfo = { exitCode: -1, signal: "SIGKILL" };
        for (const h of this.exitHandlers) h(this._exitInfo);
      }
    }
    return this._exitInfo!;
  }

  async dispose(): Promise<boolean> {
    if (!this.registry.has(this)) return false; // 幂等：已 disposed
    if (!this._exitInfo) await this.kill();
    this.buffer.clear();
    this.registry.delete(this);
    return true;
  }

  onData(handler: (chunk: string) => void): () => void {
    this.dataHandlers.add(handler);
    return () => this.dataHandlers.delete(handler);
  }

  onExit(handler: (info: PtyExitInfo) => void): () => void {
    if (this._exitInfo) {
      handler(this._exitInfo); // 订阅晚于退出：立即同步触发
      return () => {};
    }
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  /** replay 的会话内实现（executor 转发） */
  readBuffer(sinceByte: number): { data: string; nextByte: number } | null {
    return this.buffer.read(sinceByte);
  }
}

export interface NodePtyExecutorOptions {
  /** node-pty 模块路径（缺省 require("node-pty")；测试可注入 mock） */
  modulePath?: string;
}

export class NodePtyExecutor implements PtyExecutor {
  private readonly sessions = new Set<NodePtySession>();
  private seq = 0;
  private native: NativePtyModule | null = null;
  private nativeLoadError: string | null = null;

  constructor(options: NodePtyExecutorOptions = {}) {
    try {
      // 动态加载：node-pty 未安装时 create 抛明确错误（诚实降级），
      // 不影响本包其他能力（shell/file/search）。ESM 包经 createRequire。
      const require = createRequire(typeof __filename === "string" ? __filename : import.meta.url);
      this.native = require(options.modulePath ?? "node-pty") as NativePtyModule;
    } catch (err) {
      this.nativeLoadError =
        `node-pty 未安装或加载失败（${err instanceof Error ? err.message : String(err)}）。` +
        `安装方式：从 ~/.zero/cache/node-pty-*.tgz 解压到 packages/agent-tools-unix/node_modules/node-pty，` +
        `并经 node-gyp rebuild 编译（需 node-addon-api）。`;
    }
  }

  availability(): { available: true } | { available: false; reason: string } {
    return this.native ? { available: true } : { available: false, reason: this.nativeLoadError ?? "node-pty unavailable" };
  }

  async create(opts: PtyCreateOptions = {}): Promise<PtySession> {
    if (!this.native) {
      throw new Error(this.nativeLoadError ?? "node-pty unavailable");
    }
    const shell = opts.shell ?? "bash";
    const cols = opts.cols ?? 80;
    const rows = opts.rows ?? 24;
    const native = this.native.spawn(shell, opts.args ?? [], {
      name: "xterm-256color",
      cols,
      rows,
      cwd: opts.cwd ?? "/tmp",
      env: { ...process.env, ...(opts.env ?? {}) } as Record<string, string>,
    });
    const session = new NodePtySession(`pty-${++this.seq}-${Date.now().toString(36)}`, native, opts, this.sessions);
    this.sessions.add(session);
    return session;
  }

  async get(terminalId: string): Promise<PtySession | null> {
    for (const s of this.sessions) {
      if (s.terminalId === terminalId) return s;
    }
    return null;
  }

  async list(): Promise<PtySessionInfo[]> {
    return [...this.sessions].map((s) => ({
      terminalId: s.terminalId,
      alive: s.exitInfo === undefined,
    }));
  }

  async replay(terminalId: string, sinceByte = 0): Promise<PtyReplayResult | null> {
    for (const s of this.sessions) {
      if (s.terminalId === terminalId) return s.readBuffer(sinceByte);
    }
    return null;
  }
}
