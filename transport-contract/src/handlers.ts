/** Transport-independent routing contracts. Identity is supplied by the trusted adapter. */
export interface RequestContext {
  readonly requestId: string;
  readonly clientId: string;
  readonly windowId?: string;
  readonly signal: AbortSignal;
}
export type InvokeHandlerFn = (params: unknown, context?: RequestContext) => Promise<unknown>;
export type StreamHandlerFn = (params: unknown, signal: AbortSignal, context?: RequestContext) => AsyncIterable<unknown>;
export interface DomainHandlers {
  readonly domain: string;
  readonly invokes?: Record<string, InvokeHandlerFn>;
  readonly streams?: Record<string, StreamHandlerFn>;
}
export interface ServerRegistrar {
  registerInvokeHandler(domain: string, action: string, handler: InvokeHandlerFn): void;
  registerStreamHandler(domain: string, action: string, handler: StreamHandlerFn): void;
}
