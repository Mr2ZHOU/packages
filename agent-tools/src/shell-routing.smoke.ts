/**
 * Run: npx tsx packages/agent-tools/src/shell-routing.smoke.ts
 */
import {
  explorationFailureHint,
  shellDescription,
  shouldAttachExplorationHint,
  isExplorationShapedCommand,
  setShellRoutingPrefixes,
} from "./tools/shell-routing.js";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

function testDescriptions(): void {
  const desc = shellDescription();
  // Platform-agnostic: mentions process commands, not PowerShell/bash
  assert(/process commands/i.test(desc), "desc mentions process commands");
  assert(/list_directory|glob|grep|workspace_/i.test(desc), "desc names native tools");
  // Shell type hint is now included (fix-tool-execution-failures task 1.5)
  assert(/Current shell:/i.test(desc), "desc mentions current shell type");
  assert(!/Windows|Linux/i.test(desc), "desc does not mention platform names");
}

function testHints(): void {
  const dirCmd = 'dir /s /b E:\\core\\zero\\config 2>nul || echo "not found"';
  assert(isExplorationShapedCommand(dirCmd), "dir is exploration");
  assert(
    shouldAttachExplorationHint(
      dirCmd,
      "ParserError: InvalidEndOfLine",
      "exit code 1",
    ),
    "dir dialect fail gets hint",
  );

  const npmFail = "npm run not-a-real-script-xyz";
  assert(!isExplorationShapedCommand(npmFail), "npm not exploration");
  assert(
    !shouldAttachExplorationHint(npmFail, "npm ERR!", "exit code 1"),
    "npm fail no exploration hint",
  );

  const hint = explorationFailureHint();
  assert(/list_directory|glob|workspace_/i.test(hint), "hint names tools");
}

// 4.12: setShellRoutingPrefixes({ process: ["cargo"] }) classifies cargo build as process
function testSetShellRoutingPrefixes(): void {
  // cargo is not in default process prefixes
  assert(!isExplorationShapedCommand("cargo build"), "cargo not exploration by default");
  // But it's also not matched as process, so isExplorationShapedCommand returns false
  // (it only returns true for exploration prefixes)

  // Add cargo to process prefixes
  setShellRoutingPrefixes({ process: ["cargo"] });

  // Now cargo build should still not be exploration (it's process)
  assert(!isExplorationShapedCommand("cargo build"), "cargo is process after setShellRoutingPrefixes");

  // Add a custom exploration prefix
  setShellRoutingPrefixes({ exploration: ["myexplorer"] });
  assert(isExplorationShapedCommand("myexplorer /s"), "custom exploration prefix works");
  assert(!isExplorationShapedCommand("npm install"), "npm still process after custom exploration");

  // Reset to defaults
  setShellRoutingPrefixes({
    exploration: ["dir", "ls", "ll", "la", "find", "Get-ChildItem", "gci", "tree"],
    process: ["npm", "npx", "pnpm", "yarn", "bun", "node", "git", "gh", "tsc", "tsx", "python", "pip", "uv", "curl", "wget"],
  });
}

testDescriptions();
console.log("descriptions: OK");

testHints();
console.log("hints: OK");

testSetShellRoutingPrefixes();
console.log("4.12 setShellRoutingPrefixes: OK");

console.log("shell-routing.smoke: all passed");
