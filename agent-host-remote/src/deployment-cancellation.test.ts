import { test } from "node:test";
import assert from "node:assert/strict";
import { RemoteDeployer, type SshExec } from "./deployer.js";

test("deployment stops at the next safe checkpoint after an upload is cancelled", async () => {
  const controller = new AbortController();
  const commands: string[] = [];
  const ssh: SshExec = {
    exec: async command => {
      commands.push(command);
      if (command.includes("node -v")) return "v22.20.0";
      if (command.includes("uname -m")) return "x86_64";
      if (command.includes("ldd --version")) return "ldd (Ubuntu GLIBC 2.35) 2.35";
      return "";
    },
    putFile: async () => { controller.abort(); },
  };
  let started = false;
  await assert.rejects(new RemoteDeployer(ssh).deploy({ bundlePath: "unused", remoteDir: "/tmp/studio-ssh-abcdefghij", checkpoint: () => controller.signal.throwIfAborted(), beforeStart: () => { started = true; } }), { name: "AbortError" });
  assert.equal(started, false);
  assert.equal(commands.some(command => command.includes("sha256sum")), false);
  assert.equal(commands.some(command => command.includes("agent.cjs &")), false);
});
