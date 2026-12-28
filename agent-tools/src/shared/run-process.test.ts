import test from "node:test";
import assert from "node:assert/strict";
import { runManagedProcess } from "./run-process.js";

test("runManagedProcess stops, kills child, and caps captured output on maxOutputBytes overflow without throwing RangeError", async () => {
  const cap = 64 * 1024;
  // Spawn a runaway child writing continuous 16 KiB chunks in an infinite loop.
  const started = Date.now();
  const result = await runManagedProcess(
    process.execPath,
    ["-e", "const b = 'X'.repeat(16384); setInterval(() => { try { process.stdout.write(b); } catch { process.exit(0); } }, 1);"],
    {
      timeoutMs: 15_000,
      idleTimeoutMs: 5_000,
      maxOutputBytes: cap,
      killGraceMs: 200,
    },
  );
  const elapsed = Date.now() - started;

  assert.equal(result.success, false);
  assert.equal(result.overflowed, true);
  assert.equal(result.timedOut, false);
  assert.equal(result.idleTimedOut, false);
  assert.ok(Buffer.byteLength(result.stdout, "utf8") <= cap, `stdout must be capped to <= ${cap} bytes, got ${Buffer.byteLength(result.stdout, "utf8")}`);
  assert.ok(elapsed < 5_000, `overflow should terminate immediately, took ${elapsed}ms`);
});

test("runManagedProcess returns complete stdout/stderr for normal commands within cap", async () => {
  const result = await runManagedProcess(
    process.execPath,
    ["-e", "process.stdout.write('hello\\n'); process.stderr.write('warn\\n');"],
    {
      timeoutMs: 5_000,
      maxOutputBytes: 64 * 1024,
    },
  );
  assert.equal(result.success, true);
  assert.equal(result.overflowed, false);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "hello\n");
  assert.equal(result.stderr, "warn\n");
});
