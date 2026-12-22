import { test } from "node:test";
import { strict as assert } from "node:assert";
import { connect } from "node:net";
import { PassThrough } from "node:stream";
import { SshConnection } from "./ssh-connection.js";

test("closing a forward destroys active sockets rather than waiting for clients", async () => {
  const connection = new SshConnection({ host: "unused", port: 22, username: "unused" });
  const channels: PassThrough[] = [];
  (connection as unknown as { client: unknown }).client = {
    forwardOut: (_source: string, _sourcePort: number, _target: string, _targetPort: number, callback: (error: null, channel: PassThrough) => void) => {
      const channel = new PassThrough();
      channels.push(channel);
      callback(null, channel);
    },
    end: () => {},
  };
  const forward = await connection.forwardOut({ remoteHost: "127.0.0.1", remotePort: 1234 });
  const socket = connect(forward.localPort, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    const socketClosed = new Promise<void>(resolve => socket.once("close", () => resolve()));
    await Promise.race([forward.close(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error("forward close timed out")), 1000))]);
    await socketClosed;
    assert.equal(socket.destroyed, true);
  } finally {
    socket.destroy();
    for (const channel of channels) channel.destroy();
    await connection.close();
  }
});

test("a disconnected SSH client closes forwarded sockets without throwing", async () => {
  const connection = new SshConnection({ host: "unused", port: 22, username: "unused" });
  (connection as unknown as { client: unknown }).client = { forwardOut: () => { throw new Error("Not connected"); }, end: () => {} };
  const forward = await connection.forwardOut({ remoteHost: "127.0.0.1", remotePort: 1234 });
  const socket = connect(forward.localPort, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => { socket.once("close", () => resolve()); socket.once("error", reject); });
    assert.equal(socket.destroyed, true);
  } finally { socket.destroy(); await forward.close(); await connection.close(); }
});
