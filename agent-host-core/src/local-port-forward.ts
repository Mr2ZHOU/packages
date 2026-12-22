/**
 * PortForwardManager 本机 no-op 实现（host-dual-mode tasks 4.2）。
 *
 * 本机形态进程同机：open 即返回可用 forward（localhost 直连即达），
 * 无真实 socket 操作——契约统一，实现退化。
 */

import { randomUUID } from "node:crypto";
import type { PortForwardManager, PortForward, PortForwardSpec } from "@zero/agent-transport";

interface ManagedForward {
  spec: PortForwardSpec;
  forwardId: string;
  closed: boolean;
}

export class LocalPortForwardManager implements PortForwardManager {
  private readonly forwards = new Map<string, ManagedForward>();

  async open(spec: PortForwardSpec): Promise<PortForward> {
    const forwardId = randomUUID();
    const managed: ManagedForward = { spec, forwardId, closed: false };
    this.forwards.set(forwardId, managed);
    return {
      forwardId,
      localPort: spec.localPort,
      remoteHost: spec.remoteHost,
      remotePort: spec.remotePort,
      close: async () => {
        if (managed.closed) return false;
        managed.closed = true;
        return true;
      },
    };
  }

  async close(forwardId: string): Promise<boolean> {
    const managed = this.forwards.get(forwardId);
    if (!managed || managed.closed) return false;
    managed.closed = true;
    return true;
  }

  list(): PortForward[] {
    return [...this.forwards.values()]
      .filter((m) => !m.closed)
      .map((m) => ({
        forwardId: m.forwardId,
        localPort: m.spec.localPort,
        remoteHost: m.spec.remoteHost,
        remotePort: m.spec.remotePort,
        close: async () => this.close(m.forwardId),
      }));
  }
}
