import { getShellType } from "../platform.js";

let explorationPrefixes = ["dir", "ls", "ll", "la", "find", "Get-ChildItem", "gci", "tree"];
let processPrefixes = [
  "npm", "npx", "pnpm", "yarn", "bun", "node", "git", "gh",
  "tsc", "tsx", "python", "pip", "uv", "curl", "wget",
];

let EXPLORATION_PREFIX = new RegExp(`^(${explorationPrefixes.join("|")})\\b`, "i");
let PROCESS_PREFIX = new RegExp(`^(${processPrefixes.join("|")})\\b`, "i");

/**
 * Unix: cat/head/tail/less/more/nl/od/xxd/strings
 * Windows/PS: type/Get-Content/gc/Get-Item/gi/Select-String/sls/Get-ChildItem/gci
 * : jq/yq/bat
 */
export const READ_PREFIX = [
  "cat", "head", "tail", "less", "more", "nl", "od", "xxd", "strings",
  "type", "Get-Content", "gc", "Get-Item", "gi",
  "Select-String", "sls", "Get-ChildItem", "gci",
  "jq", "yq", "bat",
];

const READ_PREFIX_SET = new Set(READ_PREFIX);

/** cat/type/Get-Content  */
export function isReadCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  //  FOO=bar cat file
  const cleaned = trimmed.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, "");
  const firstToken = cleaned.split(/\s+/)[0];
  return READ_PREFIX_SET.has(firstToken);
}

/** Customize shell routing prefix lists. Recompiles regexes on update. */
export function setShellRoutingPrefixes(opts: {
  exploration?: string[];
  process?: string[];
}): void {
  if (opts.exploration) {
    explorationPrefixes = opts.exploration;
    EXPLORATION_PREFIX = new RegExp(`^(${explorationPrefixes.join("|")})\\b`, "i");
  }
  if (opts.process) {
    processPrefixes = [...new Set([...processPrefixes, ...opts.process])];
    PROCESS_PREFIX = new RegExp(`^(${processPrefixes.join("|")})\\b`, "i");
  }
}

/** Dialect tokens that commonly break shell parse */
const DIALECT_TOKENS = /(2>nul|2>&1|%USERPROFILE%|%APPDATA%|%LOCALAPPDATA%|%CD%)/i;

/**
 * Platform-agnostic description for shell_exec.
 * Detects current shell kind and gives appropriate syntax hint.
 * On Git Bash: standard bash syntax, model writes bash commands natively.
 */
export function shellDescription(): string {
  const shellType = getShellType();
  const shellHint = shellType === "powershell"
    ? " Current shell: PowerShell - use PowerShell syntax (e.g. Set-Location instead of 'cd /d', ';' instead of '&&'). Note: PowerShell does NOT treat \\\" as an escape inside double quotes; for python -c / node -e with nested quotes, pass the code via 'stdin' (e.g. command='python -', stdin='...') or use 'script' with single-quoted here-string @'...'@."
    : shellType === "cmd"
      ? " Current shell: CMD."
      : " Current shell: bash.";
  return (
    "Run process commands (npm/git/builds) - not for listing/searching files. " +
    "For filesystem exploration prefer list_directory, glob, grep, file_read, " +
    " " +
    "For opencli, pass --json when available. Non-allowlisted commands need user approval. " +
    "Use 'script' (instead of 'command') for complex multi-line scripts, heredoc, or content with nested quotes to bypass shell escaping issues. " +
    "Use 'stdin' to pipe data into the command (e.g. feed JSON to jq)." +
    shellHint
  );
}

export function isExplorationShapedCommand(command: string): boolean {
  const c = command.trim();
  if (!c) return false;
  if (PROCESS_PREFIX.test(c)) return false;
  if (EXPLORATION_PREFIX.test(c)) return true;
  if (DIALECT_TOKENS.test(c) && /\b(dir|ls|find|Get-ChildItem)\b/i.test(c)) return true;
  return false;
}

/**
 * Detect shell dialect parse errors (platform-agnostic patterns).
 */
export function looksLikeShellDialectError(
  output: string,
  detail: string,
): boolean {
  const blob = `${output}\n${detail}`;
  if (/ParserError|InvalidEndOfLine|UnexpectedToken|/i.test(blob)) {
    return true;
  }
  if (/\|\||2>nul|%USERPROFILE%/i.test(blob)) {
    return true;
  }
  return false;
}

/**
 * Platform-agnostic hint when exploration/dialect failure occurs.
 */
export function explorationFailureHint(): string {
  return (
    "Hint: use native tools for filesystem exploration " +
    "(list_directory / glob / grep) " +
    "instead of shell_exec."
  );
}

/**
 * Decide whether to attach the exploration hint to a failed shell_exec result.
 */
export function shouldAttachExplorationHint(
  command: string,
  output: string,
  detail: string,
): boolean {
  if (PROCESS_PREFIX.test(command.trim())) return false;
  if (!isExplorationShapedCommand(command) && !DIALECT_TOKENS.test(command)) {
    return false;
  }
  if (isExplorationShapedCommand(command) && looksLikeShellDialectError(output, detail)) {
    return true;
  }
  if (DIALECT_TOKENS.test(command) && looksLikeShellDialectError(output, detail)) {
    return true;
  }
  if (
    isExplorationShapedCommand(command) &&
    (DIALECT_TOKENS.test(command) || /\|\|/.test(command))
  ) {
    return true;
  }
  return false;
}