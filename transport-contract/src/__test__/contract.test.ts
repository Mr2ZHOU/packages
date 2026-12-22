import { describe, it, expect } from "vitest";
import {
  TransportErrorCode,
  toTransportError,
  errorCodeToHttpStatus,
  httpStatusToErrorCode,
  buildChannel,
  channelToRoute,
  routeToChannel,
  channelToWsRoute,
  buildStreamChannel,
} from "../index.js";

describe("TransportErrorCode", () => {
  it("has all 10 error codes", () => {
    const codes = Object.values(TransportErrorCode);
    expect(codes).toHaveLength(10);
    expect(codes).toContain(TransportErrorCode.INVALID_REQUEST);
    expect(codes).toContain(TransportErrorCode.SERVICE_UNAVAILABLE);
  });
});

describe("toTransportError", () => {
  it("maps AbortError to CANCELLED", () => {
    const err = new DOMException("Aborted", "AbortError");
    const result = toTransportError(err);
    expect(result.code).toBe(TransportErrorCode.CANCELLED);
  });

  it("maps TimeoutError to TIMEOUT", () => {
    const err = new Error("Request timeout");
    const result = toTransportError(err);
    expect(result.code).toBe(TransportErrorCode.TIMEOUT);
  });

  it("maps 'not found' message to NOT_FOUND", () => {
    const err = new Error("File not found");
    const result = toTransportError(err);
    expect(result.code).toBe(TransportErrorCode.NOT_FOUND);
  });

  it("maps TypeError to INVALID_REQUEST", () => {
    const err = new TypeError("invalid parameter");
    const result = toTransportError(err);
    expect(result.code).toBe(TransportErrorCode.INVALID_REQUEST);
  });

  it("maps unknown Error to INTERNAL", () => {
    const err = new Error("something broke");
    const result = toTransportError(err);
    expect(result.code).toBe(TransportErrorCode.INTERNAL);
    expect(result.message).toBe("something broke");
  });

  it("maps string to INTERNAL", () => {
    const result = toTransportError("plain string error");
    expect(result.code).toBe(TransportErrorCode.INTERNAL);
    expect(result.message).toBe("plain string error");
  });

  it("passes through TransportError-like objects", () => {
    const err = { code: TransportErrorCode.NOT_FOUND, message: "missing" };
    const result = toTransportError(err);
    expect(result.code).toBe(TransportErrorCode.NOT_FOUND);
    expect(result.message).toBe("missing");
  });

  it("maps unknown to INTERNAL", () => {
    const result = toTransportError(undefined);
    expect(result.code).toBe(TransportErrorCode.INTERNAL);
  });
});

describe("errorCodeToHttpStatus", () => {
  it("maps each code to correct HTTP status", () => {
    expect(errorCodeToHttpStatus(TransportErrorCode.INVALID_REQUEST)).toBe(400);
    expect(errorCodeToHttpStatus(TransportErrorCode.UNAUTHORIZED)).toBe(401);
    expect(errorCodeToHttpStatus(TransportErrorCode.FORBIDDEN)).toBe(403);
    expect(errorCodeToHttpStatus(TransportErrorCode.NOT_FOUND)).toBe(404);
    expect(errorCodeToHttpStatus(TransportErrorCode.CONFLICT)).toBe(409);
    expect(errorCodeToHttpStatus(TransportErrorCode.RATE_LIMITED)).toBe(429);
    expect(errorCodeToHttpStatus(TransportErrorCode.CANCELLED)).toBe(499);
    expect(errorCodeToHttpStatus(TransportErrorCode.TIMEOUT)).toBe(504);
    expect(errorCodeToHttpStatus(TransportErrorCode.INTERNAL)).toBe(500);
    expect(errorCodeToHttpStatus(TransportErrorCode.SERVICE_UNAVAILABLE)).toBe(503);
  });
});

describe("httpStatusToErrorCode", () => {
  it("maps status back to code (round-trip)", () => {
    for (const code of Object.values(TransportErrorCode)) {
      const status = errorCodeToHttpStatus(code);
      const back = httpStatusToErrorCode(status);
      expect(back).toBe(code);
    }
  });

  it("maps unknown 4xx to INVALID_REQUEST", () => {
    expect(httpStatusToErrorCode(422)).toBe(TransportErrorCode.INVALID_REQUEST);
  });

  it("maps unknown 5xx to INTERNAL", () => {
    expect(httpStatusToErrorCode(501)).toBe(TransportErrorCode.INTERNAL);
  });
});

describe("channel ↔ route mapping", () => {
  it("channelToRoute: single segment domain", () => {
    expect(channelToRoute("sessions:list")).toBe("/api/sessions/list");
  });

  it("channelToRoute: multi-segment domain", () => {
    expect(channelToRoute("ide:ai:completion")).toBe("/api/ide/ai/completion");
    expect(channelToRoute("ide:lsp:diagnostics")).toBe("/api/ide/lsp/diagnostics");
  });

  it("routeToChannel: single segment", () => {
    expect(routeToChannel("/api/sessions/list")).toBe("sessions:list");
  });

  it("routeToChannel: multi-segment", () => {
    expect(routeToChannel("/api/ide/ai/completion")).toBe("ide:ai:completion");
  });

  it("channelToRoute and routeToChannel are inverse (bidirectional)", () => {
    const channels = [
      "sessions:list",
      "ide:ai:completion",
      "ide:files:read",
      "ide:lsp:diagnostics",
      "ide:composer:execute",
      "ide:indexing:search",
    ];
    for (const ch of channels) {
      const route = channelToRoute(ch);
      const back = routeToChannel(route);
      expect(back).toBe(ch);
    }
  });

  it("channelToRoute rejects invalid action with underscore", () => {
    expect(() => channelToRoute("ide:ai:comple_tion")).toThrow();
  });

  it("channelToRoute rejects invalid action with uppercase", () => {
    expect(() => channelToRoute("ide:Ai")).toThrow();
  });

  it("routeToChannel rejects invalid route", () => {
    expect(() => routeToChannel("/wrong/prefix")).toThrow();
  });
});

describe("channelToWsRoute", () => {
  it("maps channel to WS route", () => {
    expect(channelToWsRoute("ide:lsp:diagnostics")).toBe(
      "/ws/ide/lsp/diagnostics",
    );
  });
});

describe("buildChannel", () => {
  it("builds channel from domain and action", () => {
    expect(buildChannel("ide:ai", "completion")).toBe("ide:ai:completion");
    expect(buildChannel("sessions", "list")).toBe("sessions:list");
  });

  it("rejects invalid action", () => {
    expect(() => buildChannel("ide", "Ai:Completion")).toThrow();
  });
});

describe("buildStreamChannel", () => {
  it("appends __stream__ suffix", () => {
    expect(buildStreamChannel("chat:send")).toBe("chat:send:__stream__");
    expect(buildStreamChannel("ide:composer:execute")).toBe(
      "ide:composer:execute:__stream__",
    );
  });
});
