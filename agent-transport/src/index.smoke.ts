import type { ManagedTransportChannel } from "./index.js";

const channel: ManagedTransportChannel = {
  connect: async () => ({ protocolVersion: "1.0", primitives: ["invoke"], features: [] }),
  disconnect: async () => {},
  isConnected: false,
  configure: () => {},
  pendingRequestCount: 0,
};
if (channel.isConnected) throw new Error("transport contract smoke failed");
