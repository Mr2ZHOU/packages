import { test, describe } from "node:test";
import { strict as assert } from "node:assert";
import { tmpdir } from "node:os";
import { unixShellExecutor, killAllUnixShellProcesses } from "./shell.js";

describe("Unix shell executor cleanup", () => {
  test("defaults cwd to tmpdir when omitted", async () => {
    const result = await unixShellExecutor.run("pwd", 5_000, 0);
    assert.equal(result.success, true);
    assert.equal(result.output.trim(), tmpdir());
  });

  test("killAllUnixShellProcesses terminates active shell children cleanly", async () => {
    const started = Date.now();
    const pending = unixShellExecutor.run("sleep 30", 30_000, 0);
    await new Promise((r) => setTimeout(r, 80));
    await killAllUnixShellProcesses(2_000);
    const result = await pending;
    assert.equal(result.success, false);
    assert.ok(Date.now() - started < 5_000, "should terminate promptly");
  });
});
