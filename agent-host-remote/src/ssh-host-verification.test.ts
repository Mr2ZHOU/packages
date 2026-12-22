import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { generateKeyPairSync } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import ssh2 from "ssh2";
import { SshCommandError, SshConnection } from "./ssh-connection.js";

test("SSH refuses to connect without an explicit host-key verifier", async () => {
  const connection = new SshConnection({ host: "localhost", port: 22, username: "user", password: "unused" });
  await assert.rejects(connection.connect(), /host key verification is required/);
});

test("SSH command distinguishes success, failure, and unknown outcome", async () => {
  const connection = new SshConnection({ host: "localhost", port: 22, username: "user" });
  let exitCode: number | null = 0;
  const client = {
    exec: (_command: string, callback: (error: null, stream: EventEmitter & { stderr: EventEmitter }) => void) => {
      const stream = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
      callback(null, stream);
      queueMicrotask(() => {
        stream.emit("data", Buffer.from("output"));
        if (exitCode !== null) stream.emit("exit", exitCode);
        stream.emit("close");
      });
    },
  };
  (connection as unknown as { client: unknown }).client = client;
  assert.equal(await connection.exec("success"), "output");
  exitCode = 7;
  await assert.rejects(connection.exec("failure"), (error: unknown) => error instanceof SshCommandError && error.exitCode === 7);
  exitCode = null;
  await assert.rejects(connection.exec("disconnect"), (error: unknown) => error instanceof SshCommandError && error.exitCode === null && /unknown/.test(error.message));
});

test("SFTP directory browsing resolves paths and excludes files and unsafe names", async () => {
  const connection = new SshConnection({ host: "localhost", port: 22, username: "user" });
  let pathSeen = "";
  const sftp = {
    realpath: (path: string, callback: (error: Error | null, result: string) => void) => callback(null, path === "/alias" ? "/home/user" : path),
    readdir: (path: string, callback: (error: Error | null, result: unknown[]) => void) => {
      pathSeen = path;
      if (path === "/denied") return callback(new Error("Permission denied"), []);
      callback(null, [
        { filename: "project", attrs: { mode: 0o040755 } },
        { filename: "file", attrs: { mode: 0o100644 } },
        { filename: "..", attrs: { mode: 0o040755 } },
        { filename: "unsafe/name", attrs: { mode: 0o040755 } },
      ]);
    },
  };
  (connection as unknown as { sftp: unknown }).sftp = sftp;
  assert.deepEqual(await connection.listDirectories("/alias"), { path: "/home/user", directories: ["project"] });
  assert.equal(pathSeen, "/home/user");
  await assert.rejects(connection.listDirectories("relative"), /无效的远程目录/);
  await assert.rejects(connection.listDirectories("/denied"), /Permission denied/);
});

test("SSH authenticates using a private key or a password after host verification", async () => {
  const { Server, utils } = ssh2;
  const directory = await mkdtemp(join(tmpdir(), "studio-ssh-auth-"));
  const hostKey = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const userKey = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const parsedKey = utils.parseKey(userKey.privateKey);
  assert.ok(!Array.isArray(parsedKey) && !(parsedKey instanceof Error));
  const methods: string[] = [];
  const server = new Server({ hostKeys: [hostKey.privateKey] }, client => {
    client.on("error", () => {});
    client.on("authentication", context => {
      methods.push(context.method);
      if (context.username === "keyboard" || context.username === "otp") {
        if (context.method !== "keyboard-interactive") return context.reject(["keyboard-interactive"]);
        return context.prompt({ prompt: context.username === "otp" ? "One-time code: " : "Password: ", echo: false }, responses => {
          if (context.username === "keyboard" && responses[0] === "secret") context.accept(); else context.reject();
        });
      }
      if (context.username !== "user") return context.reject();
      if (context.method === "password" && context.password === "secret") return context.accept();
      if (context.method === "publickey" && context.key.data.equals(parsedKey.getPublicSSH()) && (!context.signature || (context.blob && parsedKey.verify(context.blob, context.signature, context.hashAlgo) === true))) return context.accept();
      context.reject(["publickey", "password"]);
    });
    client.on("ready", () => client.on("session", accept => {
      const session = accept();
      session.on("sftp", acceptSftp => {
        const sftp = acceptSftp();
        const attrs = (mode: number) => ({ mode, uid: 1000, gid: 1000, size: 0, atime: 0, mtime: 0 });
        let read = false;
        sftp.on("REALPATH", (id, path) => sftp.name(id, [{ filename: path === "/alias" ? "/home/user" : path, longname: "", attrs: attrs(0o040755) }]));
        sftp.on("OPENDIR", (id, path) => { if (path === "/denied") sftp.status(id, 3, "Permission denied"); else { read = false; sftp.handle(id, Buffer.from("directory")); } });
        sftp.on("READDIR", id => {
          if (read) return sftp.status(id, 1);
          read = true;
          sftp.name(id, [{ filename: "project", longname: "project", attrs: attrs(0o040755) }, { filename: "file.txt", longname: "file.txt", attrs: attrs(0o100644) }]);
        });
        sftp.on("CLOSE", id => sftp.status(id, 0));
      });
    }));
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const keyPath = join(directory, "id_rsa");
    await writeFile(keyPath, userKey.privateKey, { mode: 0o600 });
    const fingerprints: string[] = [];
    const verifyHostKey = (fingerprint: string) => { fingerprints.push(fingerprint); return true; };
    const keyConnection = new SshConnection({ host: "127.0.0.1", port: address.port, username: "user", privateKeyPath: keyPath, verifyHostKey });
    await keyConnection.connect(); await keyConnection.close();
    const delayedConfirmation = new SshConnection({ host: "127.0.0.1", port: address.port, username: "user", password: "secret", connectTimeoutMs: 1000, verifyHostKey: async () => { await new Promise(resolve => setTimeout(resolve, 1200)); return true; } });
    await delayedConfirmation.connect(); await delayedConfirmation.close();
    let releaseConfirmation!: (accepted: boolean) => void;
    let confirmationStarted!: () => void;
    const started = new Promise<void>(resolve => { confirmationStarted = resolve; });
    const cancelled = new SshConnection({ host: "127.0.0.1", port: address.port, username: "user", password: "secret", verifyHostKey: () => { confirmationStarted(); return new Promise<boolean>(resolve => { releaseConfirmation = resolve; }); } });
    const pendingConnection = cancelled.connect();
    await started;
    await cancelled.close();
    await assert.rejects(pendingConnection, /SSH 连接已关闭/);
    releaseConfirmation(true);
    await assert.rejects(cancelled.exec("true"), /未连接/);
    if (process.platform !== "win32" && existsSync("/usr/bin/ssh-agent") && existsSync("/usr/bin/ssh-add")) {
      const socket = join(directory, "agent.sock");
      const agent = spawn("/usr/bin/ssh-agent", ["-D", "-a", socket], { stdio: ["ignore", "pipe", "pipe"] });
      try {
        await once(agent.stdout, "data");
        execFileSync("/usr/bin/ssh-add", [keyPath], { env: { ...process.env, SSH_AUTH_SOCK: socket }, stdio: "pipe" });
        const agentConnection = new SshConnection({ host: "127.0.0.1", port: address.port, username: "user", agent: socket, verifyHostKey });
        await agentConnection.connect(); await agentConnection.close();
      } finally { agent.kill("SIGTERM"); }
    }
    const passwordConnection = new SshConnection({ host: "127.0.0.1", port: address.port, username: "user", password: "secret", verifyHostKey });
    await passwordConnection.connect();
    assert.deepEqual(await passwordConnection.listDirectories("/alias"), { path: "/home/user", directories: ["project"] });
    await assert.rejects(passwordConnection.listDirectories("/denied"), /Permission denied/i);
    await passwordConnection.close();
    const keyboardConnection = new SshConnection({ host: "127.0.0.1", port: address.port, username: "keyboard", password: "secret", verifyHostKey });
    await keyboardConnection.connect(); await keyboardConnection.close();
    const otpConnection = new SshConnection({ host: "127.0.0.1", port: address.port, username: "otp", password: "secret", verifyHostKey });
    await assert.rejects(otpConnection.connect(), /不支持此 SSH 交互式认证提示/); await otpConnection.close();
    const mismatch = new SshConnection({ host: "127.0.0.1", port: address.port, username: "user", password: "secret", verifyHostKey: async () => { throw new Error("主机密钥已变化"); } });
    await assert.rejects(mismatch.connect(), /主机密钥已变化/); await mismatch.close();
    assert.ok(methods.includes("publickey")); assert.ok(methods.includes("password"));
    assert.ok(methods.includes("keyboard-interactive"));
    assert.ok(fingerprints.length >= 4); assert.ok(fingerprints.every(value => value === fingerprints[0]));
  } finally { server.close(); await rm(directory, { recursive: true, force: true }); }
});

test("SSH times out when the server does not complete its handshake", async () => {
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer(socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const connection = new SshConnection({ host: "127.0.0.1", port: address.port, username: "user", password: "secret", connectTimeoutMs: 100, verifyHostKey: () => true });
    await assert.rejects(connection.connect(), /SSH 连接超时/);
    await connection.close();
    const cancelled = new SshConnection({ host: "127.0.0.1", port: address.port, username: "user", password: "secret", connectTimeoutMs: 5000, verifyHostKey: () => true });
    const pending = cancelled.connect();
    await assert.rejects(cancelled.connect(), /SSH 正在连接/);
    await cancelled.close();
    await assert.rejects(pending, /SSH 连接已关闭/);
  } finally { for (const socket of sockets) socket.destroy(); server.close(); }
});
