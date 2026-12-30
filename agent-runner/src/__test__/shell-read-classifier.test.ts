import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyAndCanonicalizeShellCommand,
  extractShellCommandTarget,
} from "../shell-read-classifier.js";

test("classifies pure read-only git and text inspection pipelines as read-only", () => {
  const cases = [
    "git show 35d7ce3140:server/src/util/redis/redis_local/crosscloud_hook.go | sed -n '48,68p'",
    "git grep -n \"ObserveRedis\" 35d7ce3140 -- server/src/ | head -n 50",
    "git diff --stat a45d32e9 35d7ce3140",
    "git log --oneline a45d32e9..35d7ce3140",
    "git status --short",
    "git rev-parse HEAD",
    "git branch --list --all",
    "git tag -l 'v*'",
    "LC_ALL=C git grep -n 'NewRedisLocal' 35d7ce3140 || true",
    "find server/src -name '*.go' -maxdepth 3 | sort | head -n 30",
    "rg -n 'InstallCrossCloudHook' server/src/ | wc -l",
    "cat server/src/foo.go | nl -ba | sed -n '10,40p'",
    "git grep '$(literal)' 35d7ce3140",
  ];
  for (const cmd of cases) {
    const res = classifyAndCanonicalizeShellCommand(cmd);
    assert.equal(res.isReadOnly, true, `expected read-only for: ${cmd} (rejectReason=${res.rejectReason})`);
  }
});

test("strips dead /dev/null && and ; prefixes and normalizes whitespace to identical canonicalCommand", () => {
  const bare = "git show 35d7ce3140:server/src/util/redis/redis_local/crosscloud_hook.go | sed -n '48,68p'";
  const poisoned =
    "git show 35d7ce3140:server/src/util/redis/redis_local/crosscloud_hook.go | sed -n '220,235p' > /dev/null && " +
    "git show 35d7ce3140:server/src/util/redis/redis_local/crosscloud_hook.go | sed -n '48,68p'";
  const messy =
    "  true ;  git show 35d7ce3140:a.go 1>/dev/null &&   git   show   35d7ce3140:server/src/util/redis/redis_local/crosscloud_hook.go  |  sed  -n  '48,68p'   2>/dev/null  ";

  const c1 = classifyAndCanonicalizeShellCommand(bare);
  const c2 = classifyAndCanonicalizeShellCommand(poisoned);
  const c3 = classifyAndCanonicalizeShellCommand(messy);

  assert.equal(c1.isReadOnly, true);
  assert.equal(c2.isReadOnly, true);
  assert.equal(c3.isReadOnly, true);
  assert.equal(c1.strippedNoopPrefixes, 0);
  assert.equal(c2.strippedNoopPrefixes, 1);
  assert.equal(c3.strippedNoopPrefixes, 2);
  assert.equal(c2.canonicalCommand, c1.canonicalCommand);
  assert.equal(c3.canonicalCommand, c1.canonicalCommand);
  assert.equal(c1.primaryTarget, "35d7ce3140:server/src/util/redis/redis_local/crosscloud_hook.go");
  assert.equal(c2.primaryTarget, c1.primaryTarget);
  assert.equal(
    extractShellCommandTarget(c1.canonicalCommand),
    "35d7ce3140:server/src/util/redis/redis_local/crosscloud_hook.go",
  );
});

test("standalone /dev/null command preserves > /dev/null in canonicalCommand so it does not collide with real reads", () => {
  const devNull = classifyAndCanonicalizeShellCommand("git show HEAD:a.go > /dev/null");
  const realRead = classifyAndCanonicalizeShellCommand("git show HEAD:a.go");
  assert.equal(devNull.isReadOnly, true);
  assert.equal(devNull.strippedNoopPrefixes, 0);
  assert.equal(devNull.canonicalCommand, "git show HEAD:a.go > /dev/null");
  assert.equal(realRead.canonicalCommand, "git show HEAD:a.go");
  assert.notEqual(devNull.canonicalCommand, realRead.canonicalCommand);
});

test("sed alternate delimiters and uniq/tree file-writing forms fail closed while safe forms pass", () => {
  // Unsafe sed with alternate delimiters (#, |, @) for w / e / r
  const unsafeCases = [
    "sed -n 's#a#b#w /tmp/x' file.go",
    "sed -n 's|a|b|e' file.go",
    "sed -n 's@foo@bar@W /tmp/y' file.go",
    "sed -n '1r /etc/passwd' file.go",
    "uniq in.txt out.txt",
    "uniq -c in.txt out.txt",
    "tree -o out.txt",
    "tree -L 2 -o out.txt",
    "tree --output=out.txt",
    "tree -ao out.txt",
  ];
  for (const cmd of unsafeCases) {
    const res = classifyAndCanonicalizeShellCommand(cmd);
    assert.equal(res.isReadOnly, false, `must fail closed for: ${cmd}`);
  }

  // Safe read-only variants still pass
  const safeCases = [
    "sed -n 's#foo#bar#gp' file.go",
    "sed -n '/func Observe/,/^}/p' file.go",
    "git log --oneline | sort | uniq -c",
    "uniq -c file.txt",
    "tree -L 2 server/src",
  ];
  for (const cmd of safeCases) {
    const res = classifyAndCanonicalizeShellCommand(cmd);
    assert.equal(res.isReadOnly, true, `expected read-only for: ${cmd} (rejectReason=${res.rejectReason})`);
  }
});

test("fails closed on mutating redirects, command substitution, write commands, and unknown commands", () => {
  const unsafe = [
    "git fetch origin a45d32e9 35d7ce3140",
    "git checkout 35d7ce3140",
    "git reset --hard HEAD",
    "git commit -m 'x'",
    "git branch new-branch",
    "git branch -D old-branch",
    "git tag v1.0.0",
    "git diff --output=/tmp/diff.patch",
    "git -c core.sshCommand=evil log",
    "git show HEAD:a.go > /tmp/a.go",
    "git show HEAD:a.go >> /tmp/a.go",
    "git show HEAD:a.go >| /tmp/a.go",
    "git show HEAD:a.go 2>/tmp/err.log",
    "git show HEAD:a.go | tee /tmp/a.go",
    "sed -i 's/a/b/' x.go",
    "sed -ni '1,5p' x.go",
    "sed -n '1,5w /tmp/leak.go' x.go",
    "sed -n '1e id' x.go",
    "sort -o /tmp/sorted.txt x.go",
    "rg --pre=evil pattern src/",
    "find . -name '*.go' -delete",
    "find . -exec rm {} ;",
    "git show $(cat /etc/passwd)",
    'git show "$(id)"',
    "git show `id`",
    "cat <(git show HEAD:a.go)",
    "cat <<EOF\nhello\nEOF",
    "(git show HEAD:a.go)",
    "git log &",
    "git show HEAD:a.go | xargs rm",
    "python3 scripts/review_range.py 756606",
    "go test ./...",
    "rm -rf /tmp/foo",
    "awk '{print > \"/tmp/x\"}' a.go",
    "",
    "git show 'unterminated",
  ];
  for (const cmd of unsafe) {
    const res = classifyAndCanonicalizeShellCommand(cmd);
    assert.equal(res.isReadOnly, false, `must fail closed for: ${cmd}`);
    assert.ok(res.rejectReason, `expected rejectReason for: ${cmd}`);
  }
});

test("mixed dead prefix followed by mutating command still fails closed while counting strippedNoopPrefixes", () => {
  const res = classifyAndCanonicalizeShellCommand("git show HEAD:a.go > /dev/null && rm -f /tmp/x");
  assert.equal(res.isReadOnly, false);
  assert.equal(res.strippedNoopPrefixes, 1);
  assert.equal(res.canonicalCommand, "rm -f /tmp/x");
});
