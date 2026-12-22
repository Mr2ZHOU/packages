import { unixShellExecutor } from "./shell.js";
export { unixShellExecutor } from "./shell.js";
export function createUnixEnvironment(options) {
    return { id: options.id, platform: "unix", kind: options.kind ?? "local", shell: options.shell ?? unixShellExecutor, file: options.file, search: options.search };
}
export function createRemoteUnixEnvironment(options) {
    return createUnixEnvironment({ ...options, kind: "ssh" });
}
export function normalizeUnixPath(path) {
    return path.replace(/\\/g, "/");
}
//# sourceMappingURL=index.js.map