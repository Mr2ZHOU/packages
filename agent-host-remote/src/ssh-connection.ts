/**
 * ssh-connection.ts — ssh2 单连接面真实实现（agent-host-remote-packaging D3，
 * host-dual-mode design D9）。
 *
 * SshConnection extends SshExec { exec, putFile }：
 * - exec(cmd)：单 channel exec，收集 stdout
 * - putFile(local, remote)：SFTP fastPut
 * - forwardOut({ remoteHost, remotePort })：本地 listen socket → ssh2
 *   forwardOut channel（与 ssh -L 等效，D5 ④）
 * - close()：断开 Client
 *
 * 单 Client 承载 exec/SFTP/forwardOut 多 channel 并发——部署完建隧道
 * 免二次握手认证（password 场景二次交互是负担）。
 *
 * 认证双路：privateKey（keyPath 读文件）| password（keyRef 由宿主先经
 * SecretStore 解析成明文传入——本模块不依赖 agent-secrets，保持传输面纯净）。
 */

import { createServer, type Server, type Socket } from "node:net";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { Client, type ConnectConfig, type SFTPWrapper } from "ssh2";

/** SSH 连接配置（profile 明文面 + 已解析秘密） */
export interface SshConnectOptions {
  host: string;
  port: number;
  username: string;
  /** keyPath 明文路径（agent-config SshProfile） */
  privateKeyPath?: string;
  agent?: string;
  /** 已解析明文口令（宿主经 keyRef ssh.<profileId>.password 从 SecretStore 取） */
  password?: string;
  /** 私钥 passphrase（同上，keyRef ssh.<profileId>.passphrase） */
  passphrase?: string;
  connectTimeoutMs?: number;
  /** Receives the OpenSSH-style SHA256 fingerprint; reject unless trusted. */
  verifyHostKey?: (fingerprint: string) => boolean | Promise<boolean>;
}

/** forwardOut 结果（PortForwardManager 远端实现的底层通道） */
export interface ForwardOutHandle {
  localPort: number;
  close(): Promise<void>;
}

export class SshCommandError extends Error {
  constructor(readonly exitCode: number | null, readonly signal?: string) {
    super(signal ? `SSH command terminated by signal ${signal}` : exitCode === null ? "SSH command outcome unknown" : `SSH command failed with exit code ${exitCode}`);
    this.name = "SshCommandError";
  }
}

export class SshConnection {
  private client: Client | null = null;
  private connecting: Client | null = null;
  private sftp: SFTPWrapper | null = null;
  private readonly listeners: Server[] = [];
  private readonly forwardedSockets = new Map<Server, Set<Socket>>();

  constructor(private readonly options: SshConnectOptions) {}

  /** 建立连接（幂等：已连接直接返回） */
  async connect(): Promise<void> {
    if (this.client) return;
    if (this.connecting) throw new Error("SSH 正在连接");
    if (!this.options.verifyHostKey) throw new Error("[ssh-connection] host key verification is required");
    const verifyHostKey = this.options.verifyHostKey;
    let verificationError: unknown;
    let interactiveError: Error | undefined;
    let passwordAnswered = false;
    const cfg: ConnectConfig = {
      host: this.options.host,
      port: this.options.port,
      username: this.options.username,
      readyTimeout: 0,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
    };
    if (this.options.privateKeyPath !== undefined) {
      cfg.privateKey = readFileSync(this.options.privateKeyPath);
      if (this.options.passphrase !== undefined) cfg.passphrase = this.options.passphrase;
    } else if (this.options.password !== undefined) {
      cfg.password = this.options.password;
      cfg.tryKeyboard = true;
    } else if (!this.options.agent) {
      throw new Error("[ssh-connection] 需要 privateKeyPath 或 password 之一");
    }
    if (this.options.agent) cfg.agent = this.options.agent;
    await new Promise<void>((resolve, reject) => {
      const client = new Client();
      this.connecting = client;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clearDeadline = () => { if (timer) clearTimeout(timer); timer = undefined; };
      const startDeadline = () => {
        clearDeadline();
        const timeout = this.options.connectTimeoutMs ?? 15_000;
        if (timeout > 0) timer = setTimeout(() => { if (settled) return; settled = true; if (this.connecting === client) this.connecting = null; client.destroy(); reject(new Error("SSH 连接超时")); }, timeout);
      };
      cfg.hostVerifier = (key: Buffer, callback: (verified: boolean) => void) => {
        clearDeadline();
        const fingerprint = `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
        Promise.resolve().then(() => verifyHostKey(fingerprint)).then(
          accepted => { if (!settled) { startDeadline(); callback(accepted === true); } },
          error => { if (!settled) { verificationError = error; startDeadline(); callback(false); } },
        );
      };
      client
        .on("keyboard-interactive", (_name, _instructions, _language, prompts, finish) => {
          if (!passwordAnswered && this.options.password !== undefined && prompts.length === 1 && !prompts[0]!.echo && /password|密码/i.test(prompts[0]!.prompt)) { passwordAnswered = true; finish([this.options.password]); }
          else { interactiveError = new Error("暂不支持此 SSH 交互式认证提示，请使用其他认证方式"); finish([]); }
        })
        .on("ready", () => {
          if (settled) { client.end(); return; }
          settled = true; clearDeadline();
          if (this.connecting === client) this.connecting = null;
          this.client = client;
          resolve();
        })
        .on("error", (err) => { client.end(); if (this.connecting === client) this.connecting = null; if (!settled) { settled = true; clearDeadline(); reject(verificationError ?? interactiveError ?? err); } })
        .on("close", () => {
          if (this.connecting === client) this.connecting = null;
          if (!settled) { settled = true; clearDeadline(); reject(new Error("SSH 连接已关闭")); }
          if (this.client === client) { this.client = null; this.sftp = null; this.remoteHome = null; }
        });
      startDeadline();
      try { client.connect(cfg); } catch (error) { settled = true; clearDeadline(); if (this.connecting === client) this.connecting = null; client.end(); reject(error); }
    });
  }

  private requireClient(): Client {
    if (!this.client) throw new Error("[ssh-connection] 未连接（先调用 connect()）");
    return this.client;
  }

  /** 执行命令，返回 stdout（deployer 探测/checksum/启动面） */
  async exec(command: string): Promise<string> {
    const client = this.requireClient();
    return new Promise<string>((resolve, reject) => {
      client.exec(command, (err, stream) => {
        if (err) return reject(err);
        let out = "";
        let outBytes = 0;
        let overflowed = false;
        const maxExecBytes = 16 * 1024 * 1024;
        let exitCode: number | null = null;
        let exitSignal: string | undefined;
        const append = (chunk: Buffer) => {
          if (overflowed) return;
          const remaining = maxExecBytes - outBytes;
          if (remaining <= 0) {
            overflowed = true;
            try { stream.destroy(); } catch { /* ignore */ }
            return;
          }
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          outBytes += slice.length;
          try { out += slice.toString("utf8"); } catch { overflowed = true; }
          if (chunk.length > remaining) {
            overflowed = true;
            try { stream.destroy(); } catch { /* ignore */ }
          }
        };
        stream.on("data", append);
        stream.stderr.on("data", append);
        stream.on("exit", (code: number | null, signal?: string) => { exitCode = code; exitSignal = signal; });
        stream.on("error", reject);
        stream.on("close", () => {
          if (overflowed) reject(new Error("SSH command output exceeded 16 MiB limit"));
          else if (exitCode === 0 && !exitSignal) resolve(out);
          else reject(new SshCommandError(exitCode, exitSignal));
        });
      });
    });
  }

  /** SFTP 上传（deployer 上传面）。SFTP 协议不展开 ~，先解析远端 HOME 为绝对路径 */
  async putFile(localPath: string, remotePath: string): Promise<void> {
    const client = this.requireClient();
    const sftp = await this.requireSftp();
    const resolved = await this.resolveRemotePath(remotePath);
    await new Promise<void>((resolve, reject) => {
      sftp.fastPut(localPath, resolved, (err) => (err ? reject(err) : resolve()));
    });
    void client;
  }

  /** 远端路径解析：~ 前缀 → 绝对路径（SFTP 无 shell 展开；结果缓存） */
  private async resolveRemotePath(p: string): Promise<string> {
    if (!p.startsWith("~")) return p;
    if (!this.remoteHome) {
      this.remoteHome = (await this.exec("echo $HOME")).trim();
    }
    return p === "~" ? this.remoteHome : `${this.remoteHome}/${p.slice(2)}`;
  }

  private remoteHome: string | null = null;

  private async requireSftp(): Promise<SFTPWrapper> {
    if (this.sftp) return this.sftp;
    const client = this.requireClient();
    this.sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((err, s) => (err ? reject(err) : resolve(s)));
    });
    return this.sftp;
  }

  async listDirectories(path: string): Promise<{ path: string; directories: string[] }> {
    if (!path.startsWith("/") || path.length > 4096 || /[\u0000-\u001f\u007f]/.test(path)) throw new Error("无效的远程目录");
    const sftp = await this.requireSftp();
    const resolved = await new Promise<string>((resolve, reject) => sftp.realpath(path, (error, result) => error ? reject(error) : resolve(result)));
    if (!resolved.startsWith("/") || resolved.length > 4096 || /[\u0000-\u001f\u007f]/.test(resolved)) throw new Error("远端返回了无效目录");
    const entries = await new Promise<import("ssh2").FileEntry[]>((resolve, reject) => sftp.readdir(resolved, (error, result) => error ? reject(error) : resolve(result)));
    return { path: resolved, directories: entries.filter(entry => (entry.attrs.mode & 0o170000) === 0o040000 && entry.filename !== "." && entry.filename !== ".." && !entry.filename.includes("/") && !/[\u0000-\u001f\u007f]/.test(entry.filename)).map(entry => entry.filename).sort((left, right) => left.localeCompare(right)) };
  }

  /**
   * 本地 listen → 远端 remoteHost:remotePort（与 ssh -L 等效）。
   * localPort=0 时系统分配，实际端口经 handle.localPort 返回。
   */
  async forwardOut(spec: { localPort?: number; remoteHost: string; remotePort: number }): Promise<ForwardOutHandle> {
    const client = this.requireClient();
    const sockets = new Set<Socket>();
    const server: Server = createServer((socket: Socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      try { client.forwardOut(
        "127.0.0.1", 0, spec.remoteHost, spec.remotePort,
        (err, channel) => {
          if (err) { socket.destroy(); return; }
          if (socket.destroyed) { channel.destroy(); return; }
          socket.pipe(channel).pipe(socket);
          socket.on("close", () => channel.destroy());
          socket.on("error", () => channel.end());
          channel.on("error", () => socket.destroy());
        },
      ); } catch { socket.destroy(); }
    });
    const localPort = await new Promise<number>((resolve, reject) => {
      server.on("error", reject);
      server.listen(spec.localPort ?? 0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr === "object") resolve(addr.port);
        else reject(new Error("[ssh-connection] listen 地址异常"));
      });
    });
    this.listeners.push(server);
    this.forwardedSockets.set(server, sockets);
    return {
      localPort,
      close: async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        this.forwardedSockets.delete(server);
        const i = this.listeners.indexOf(server);
        if (i >= 0) this.listeners.splice(i, 1);
      },
    };
  }

  /** 断开连接（先关全部本地 listener） */
  async close(): Promise<void> {
    this.connecting?.destroy();
    for (const l of this.listeners.splice(0)) {
      for (const socket of this.forwardedSockets.get(l) ?? []) socket.destroy();
      await new Promise<void>((resolve) => l.close(() => resolve()));
      this.forwardedSockets.delete(l);
    }
    this.sftp = null;
    const client = this.client;
    this.client = null;
    if (client) {
      await new Promise<void>((resolve) => {
        client.end();
        resolve();
      });
    }
  }
}
