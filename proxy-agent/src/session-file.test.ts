import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeSessionFile, sessionFilePath, writeSessionFile } from "./session-file.js";

test("custom deployment stores and removes its own session file", async () => {
  const root = await mkdtemp(join(tmpdir(), "studio-proxy-session-"));
  const first = join(root, "first");
  const second = join(root, "second");
  const info = { address: "127.0.0.1:1234", token: "test", pid: 123, startedAt: "now" };
  try {
    await writeSessionFile(info, first);
    await writeSessionFile({ ...info, pid: 456 }, second);
    assert.equal(JSON.parse(await readFile(sessionFilePath(first), "utf8")).pid, 123);
    await removeSessionFile(first);
    await assert.rejects(readFile(sessionFilePath(first), "utf8"), { code: "ENOENT" });
    assert.equal(JSON.parse(await readFile(sessionFilePath(second), "utf8")).pid, 456);
  } finally { await rm(root, { recursive: true, force: true }); }
});
