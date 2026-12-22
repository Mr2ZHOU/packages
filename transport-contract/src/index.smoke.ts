import { buildChannel, channelToRoute, routeToChannel, channelToWsRoute } from "./mapping.js";

const channel = buildChannel("smoke:domain", "run");
if (channel !== "smoke:domain:run") throw new Error("channel build failed");
if (channelToRoute(channel) !== "/api/smoke/domain/run") throw new Error("route mapping failed");
if (routeToChannel("/api/smoke/domain/run") !== channel) throw new Error("route reverse mapping failed");
if (channelToWsRoute(channel) !== "/ws/smoke/domain/run") throw new Error("ws mapping failed");
