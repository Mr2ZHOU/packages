import { spawn } from "node:child_process";
import { writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
async function execute(command, args, timeoutMs, idleTimeoutMs, cwd, stdin) {
    return new Promise((resolve) => {
        const started = Date.now();
        let output = "";
        let error = "";
        let settled = false;
        let lastOutput = started;
        let idleTimer;
        const child = spawn(command, args, { cwd, detached: true, stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
        const finish = (timedOut = false, idleTimedOut = false) => {
            if (settled)
                return;
            settled = true;
            if (idleTimer)
                clearTimeout(idleTimer);
            resolve({ success: !timedOut && !idleTimedOut && child.exitCode === 0, output: (output + (error ? `\n[stderr]\n${error}` : "")).trim() || "(no output)", exitCode: child.exitCode, signal: null, timedOut, idleTimedOut, progressFooter: `[unix] ${Date.now() - started}ms` });
        };
        const kill = (idle) => { try {
            if (child.pid)
                process.kill(-child.pid, "SIGTERM");
        }
        catch {
            child.kill("SIGTERM");
        } setTimeout(() => { if (!settled)
            finish(!idle, idle); }, 200); };
        const armIdle = () => { if (idleTimeoutMs > 0) {
            if (idleTimer)
                clearTimeout(idleTimer);
            idleTimer = setTimeout(() => kill(true), idleTimeoutMs);
        } };
        child.stdout?.on("data", (chunk) => { output += chunk.toString(); lastOutput = Date.now(); armIdle(); });
        child.stderr?.on("data", (chunk) => { error += chunk.toString(); lastOutput = Date.now(); armIdle(); });
        child.on("error", (err) => { if (!settled) {
            settled = true;
            resolve({ success: false, output: err.message, exitCode: null, signal: null, timedOut: false, idleTimedOut: false, spawnError: err.message, progressFooter: `[unix] ${Date.now() - started}ms` });
        } });
        child.on("close", (code) => { if (!settled)
            finish(); });
        if (stdin !== undefined && child.stdin) {
            child.stdin.on("error", () => { });
            child.stdin.end(stdin);
        }
        armIdle();
        setTimeout(() => { if (!settled)
            kill(false); }, timeoutMs);
    });
}
export const unixShellExecutor = {
    kind: "bash",
    run: (command, timeoutMs, idleTimeoutMs, cwd, stdin) => execute("/bin/bash", ["-c", command], timeoutMs, idleTimeoutMs, cwd, stdin),
    runScript: async (script, timeoutMs, idleTimeoutMs, cwd, stdin) => {
        const path = join(tmpdir(), `agent-unix-${randomUUID()}.sh`);
        await writeFile(path, script, "utf8");
        try {
            return await execute("/bin/bash", [path], timeoutMs, idleTimeoutMs, cwd, stdin);
        }
        finally {
            await unlink(path).catch(() => { });
        }
    },
};
//# sourceMappingURL=shell.js.map