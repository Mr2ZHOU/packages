/**
 * remote-port-forward.ts — PortForwardManager 远端实现（agent-host-remote-packaging 4.2）。
 *
 * 包装 SshConnection.forwardOut：open/close/list 语义对齐 agent-transport
 * port-forward 契约（localPort 占用抛明确错误不自动换端口；close 幂等）。
 * 本机形态用 agent-host-core 的 LocalPortForwardManager（no-op），两实现对称。
 */

import { createHash } from "node:crypto";
import type { PortForward, PortForwardManager, PortForwardSpec } from "@zero/agent-transport";
import type { SshConnection } from "./ssh-connection.js";

interface ActiveForward {
  forward: PortForward;
  channel: { close(): Promise<void> };
}

export class RemotePortForwardManager implements PortForwardManager {
  private readonly active = new Map<string, ActiveForward>();
  private seq = 0;

  constructor(private readonly connection: SshConnection) {}

  async open(spec: PortForwardSpec): Promise<PortForward> {
    const handle = await this.connection.forwardOut({
      localPort: spec.localPort,
      remoteHost: spec.remoteHost,
      remotePort: spec.remotePort,
    });
    const forwardId = `pf-${++this.seq}-${createHash("sha1").update(`${spec.remoteHost}:${spec.remotePort}:${Date.now()}`).digest("hex").slice(0, 8)}`;
    const forward: PortForward = {
      forwardId,
      localPort: handle.localPort,
      remoteHost: spec.remoteHost,
      remotePort: spec.remotePort,
      close: async () => {
        if (!this.active.has(forwardId)) return false;
        this.active.delete(forwardId);
        await handle.close();
        return true;
      },
    };
    this.active.set(forwardId, { forward, channel: handle });
    return forward;
  }

  async close(forwardId: string): Promise<boolean> {
    const entry = this.active.get(forwardId);
    if (!entry) return false;
    return entry.forward.close();
  }

  list(): PortForward[] {
    return [...this.active.values()].map((e) => e.forward);
  }
}
