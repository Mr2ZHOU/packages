import type { ExecutionEnvironment, FileOps, SearchOps, ShellExecutor } from "@zero/agent-tools-core";
export { unixShellExecutor } from "./shell.js";
export interface UnixEnvironmentOptions {
    id: string;
    kind?: "local" | "proxy" | "ssh";
    shell?: ShellExecutor;
    file: FileOps;
    search: SearchOps;
}
export declare function createUnixEnvironment(options: UnixEnvironmentOptions): ExecutionEnvironment;
export declare function createRemoteUnixEnvironment(options: Omit<UnixEnvironmentOptions, "kind">): ExecutionEnvironment;
export declare function normalizeUnixPath(path: string): string;
//# sourceMappingURL=index.d.ts.map