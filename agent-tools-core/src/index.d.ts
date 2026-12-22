import type { Tool, ToolResult } from "@zero/agent-types";
export type { Tool, ToolDefinition, ToolResult } from "@zero/agent-types";
export interface ToolFactoryCtx {
    [key: string]: unknown;
}
export interface ToolDescriptor {
    name: string;
    description: string;
    provider: string;
    paramsSchema?: unknown;
    source?: string;
}
export type ShellKind = "bash" | "powershell";
export interface ExecResult {
    success: boolean;
    output: string;
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    idleTimedOut: boolean;
    spawnError?: string;
    progressFooter: string;
}
export interface ShellExecutor {
    readonly kind: ShellKind;
    run(command: string, timeoutMs: number, idleTimeoutMs: number, cwd?: string, stdin?: string): Promise<ExecResult>;
    runScript(script: string, timeoutMs: number, idleTimeoutMs: number, cwd?: string, stdin?: string): Promise<ExecResult>;
}
export interface FileOps {
    readFile(path: string, options?: ReadFileOptions): Promise<ReadFileResult>;
    writeFile(path: string, content: string): Promise<WriteFileResult>;
    editFile(path: string, options: EditFileOptions): Promise<EditFileResult>;
    listDir(path: string, maxDepth?: number): Promise<ListDirResult>;
}
export interface ReadFileOptions {
    offset?: number;
    limit?: number;
    encoding?: string;
}
export interface ReadFileResult {
    content: string;
    size: number;
    lines: number;
    encoding: string;
    truncated: boolean;
}
export interface WriteFileResult {
    path: string;
    bytes: number;
}
export interface EditFileOptions {
    oldString: string;
    newString: string;
    replaceAll?: boolean;
    createIfMissing?: boolean;
}
export interface EditFileResult {
    path: string;
    replacements: number;
    created?: boolean;
}
export interface ListDirResult {
    path: string;
    entries: Array<{
        name: string;
        type: string;
        size?: number;
        modifiedTime?: string;
        isSymlink?: boolean;
        permissions?: string;
    }>;
}
export interface SearchOps {
    grep(params: GrepParams): Promise<GrepResult>;
    glob(params: GlobParams): Promise<GlobResult>;
}
export interface GrepParams {
    pattern: string;
    path?: string;
    glob?: string;
    caseInsensitive?: boolean;
    context?: number;
    literal?: boolean;
    offset?: number;
}
export interface GrepResult {
    matches: string[];
    total: number;
    offset: number;
    hasMore: boolean;
    truncated: boolean;
    engine: "local" | "remote";
}
export interface GlobParams {
    pattern: string;
    path?: string;
    offset?: number;
}
export interface GlobResult {
    files: string[];
    total: number;
    offset: number;
    hasMore: boolean;
    truncated: boolean;
    engine: "local" | "remote";
}
export interface ExecutionEnvironment {
    readonly id: string;
    readonly platform: "windows" | "unix";
    readonly kind: "local" | "proxy" | "ssh";
    readonly shell: ShellExecutor;
    readonly file: FileOps;
    readonly search: SearchOps;
}
export interface ToolProvider {
    readonly id: string;
    list(): ToolDescriptor[];
    build(name: string, context: ToolFactoryCtx): Tool | null;
}
export declare class ProviderRegistry {
    private readonly providers;
    register(provider: ToolProvider): this;
    build(name: string, context: ToolFactoryCtx): Tool | null;
    listAll(): ToolDescriptor[];
}
export type { ToolResult as CoreToolResult };
//# sourceMappingURL=index.d.ts.map