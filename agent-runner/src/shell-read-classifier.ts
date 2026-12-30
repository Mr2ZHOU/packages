/**
 * Strict fail-closed read-only shell command classifier & canonicalizer.
 *
 * Used by OpenAiRunner to distinguish pure inspection shell commands
 * (e.g. `git show <sha>:<path> | sed -n '48,68p'`, `git grep ...`) from
 * potentially mutating commands, and to strip dead no-op prefixes such as
 * `<cmd> > /dev/null && ` before hashing deduplication / ledger keys.
 */

export interface ShellCommandClassification {
  readonly isReadOnly: boolean;
  readonly canonicalCommand: string;
  readonly primaryTarget?: string;
  readonly strippedNoopPrefixes: number;
  readonly rejectReason?: string;
}

type TokenKind = "word" | "op";

interface ShellToken {
  readonly kind: TokenKind;
  readonly raw: string;
  /** Unquoted value for words (operators keep raw). */
  readonly value: string;
}

const SAFE_ENV_PREFIX_RE = /^(?:LC_ALL|LANG|LC_MESSAGES|PAGER|GIT_PAGER|NO_COLOR|CLICOLOR|TERM)=[^\s]*$/;

const GIT_READONLY_SUBCOMMANDS = new Set<string>([
  "show",
  "diff",
  "diff-tree",
  "log",
  "grep",
  "status",
  "rev-parse",
  "cat-file",
  "ls-tree",
  "ls-files",
  "for-each-ref",
  "merge-base",
  "rev-list",
  "name-rev",
  "describe",
  "shortlog",
  "blame",
]);

const GIT_SAFE_GLOBAL_VALUE_FLAGS = new Set<string>([
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
]);

const GIT_SAFE_GLOBAL_BOOL_FLAGS = new Set<string>([
  "--no-pager",
  "-P",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
]);

const SIMPLE_READONLY_COMMANDS = new Set<string>([
  "head",
  "tail",
  "cat",
  "nl",
  "wc",
  "cut",
  "tr",
  "rev",
  "tac",
  "fold",
  "fmt",
  "column",
  "expand",
  "unexpand",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "stat",
  "file",
  "ls",
  "pwd",
  "echo",
  "printf",
  "true",
  "false",
  ":",
  "jq",
]);

const GREP_COMMANDS = new Set<string>(["rg", "grep", "egrep", "fgrep"]);

const FIND_FORBIDDEN_FLAGS = new Set<string>([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fls",
  "-fprint",
  "-fprint0",
  "-fprintf",
]);

interface TokenizeResult {
  readonly ok: boolean;
  readonly tokens: ShellToken[];
  readonly rejectReason?: string;
}

/**
 * Quote-aware POSIX shell tokenizer that fails closed on command substitution,
 * process substitution, heredocs, subshells, backgrounding, or unterminated quotes.
 */
function tokenizeShell(input: string): TokenizeResult {
  const tokens: ShellToken[] = [];
  const n = input.length;
  let i = 0;

  while (i < n) {
    // Skip horizontal whitespace
    const ch = input[i]!;
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }

    // Unquoted newline acts as `;` chain separator
    if (ch === "\n") {
      tokens.push({ kind: "op", raw: ";", value: ";" });
      i++;
      continue;
    }

    // Comment starts only at token boundary
    if (ch === "#") {
      while (i < n && input[i] !== "\n") i++;
      continue;
    }

    // Unsafe unquoted grouping / subshell / process substitution
    if (ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      return { ok: false, tokens, rejectReason: "subshell_or_grouping" };
    }

    if (ch === "`") {
      return { ok: false, tokens, rejectReason: "command_substitution" };
    }

    // Multi-char operators
    const two = input.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      tokens.push({ kind: "op", raw: two, value: two });
      i += 2;
      continue;
    }
    if (two === "<(" || two === ">(") {
      return { ok: false, tokens, rejectReason: "process_substitution" };
    }
    if (two === "<<" || two === "<>") {
      return { ok: false, tokens, rejectReason: "heredoc_or_rw_redirect" };
    }
    if (two === ">>" || two === ">|") {
      tokens.push({ kind: "op", raw: two, value: two });
      i += 2;
      continue;
    }
    if (two === "&>") {
      if (input[i + 2] === ">") {
        tokens.push({ kind: "op", raw: "&>>", value: "&>>" });
        i += 3;
      } else {
        tokens.push({ kind: "op", raw: "&>", value: "&>" });
        i += 2;
      }
      continue;
    }
    if (two === ">&") {
      tokens.push({ kind: "op", raw: ">&", value: ">&" });
      i += 2;
      continue;
    }

    // Single-char operators
    if (ch === "|" || ch === ";" || ch === ">" || ch === "<") {
      tokens.push({ kind: "op", raw: ch, value: ch });
      i++;
      continue;
    }
    if (ch === "&") {
      return { ok: false, tokens, rejectReason: "background_execution" };
    }

    // Word token (may contain quotes and fd-redirect prefixes like `2>/dev/null` or `2>&1`)
    // Check standalone fd-redirect prefix before a redirect operator: e.g. `1>`, `2>`, `2>>`, `2>&1`
    if ((ch === "0" || ch === "1" || ch === "2") && (input[i + 1] === ">" || input[i + 1] === "<")) {
      const fd = ch;
      if (input.slice(i + 1, i + 3) === ">>" || input.slice(i + 1, i + 3) === ">|" || input.slice(i + 1, i + 3) === ">&") {
        const op = fd + input.slice(i + 1, i + 3);
        tokens.push({ kind: "op", raw: op, value: op });
        i += 3;
        continue;
      }
      if (input.slice(i + 1, i + 3) === "<<" || input.slice(i + 1, i + 3) === "<>") {
        return { ok: false, tokens, rejectReason: "heredoc_or_rw_redirect" };
      }
      const op = fd + input[i + 1]!;
      tokens.push({ kind: "op", raw: op, value: op });
      i += 2;
      continue;
    }

    let raw = "";
    let value = "";
    while (i < n) {
      const c = input[i]!;
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "|" || c === ";" || c === "&" || c === ">" || c === "<" || c === "(" || c === ")") {
        break;
      }
      if (c === "'") {
        raw += c;
        i++;
        let closed = false;
        while (i < n) {
          const sc = input[i]!;
          raw += sc;
          i++;
          if (sc === "'") {
            closed = true;
            break;
          }
          value += sc;
        }
        if (!closed) {
          return { ok: false, tokens, rejectReason: "unterminated_single_quote" };
        }
        continue;
      }
      if (c === '"') {
        raw += c;
        i++;
        let closed = false;
        while (i < n) {
          const dc = input[i]!;
          if (dc === "`") {
            return { ok: false, tokens, rejectReason: "command_substitution" };
          }
          if (dc === "$" && input[i + 1] === "(") {
            return { ok: false, tokens, rejectReason: "command_substitution" };
          }
          if (dc === "\\" && i + 1 < n) {
            const next = input[i + 1]!;
            raw += dc + next;
            value += next;
            i += 2;
            continue;
          }
          raw += dc;
          i++;
          if (dc === '"') {
            closed = true;
            break;
          }
          value += dc;
        }
        if (!closed) {
          return { ok: false, tokens, rejectReason: "unterminated_double_quote" };
        }
        continue;
      }
      if (c === "`") {
        return { ok: false, tokens, rejectReason: "command_substitution" };
      }
      if (c === "$" && input[i + 1] === "(") {
        return { ok: false, tokens, rejectReason: "command_substitution" };
      }
      if (c === "\\" && i + 1 < n) {
        const next = input[i + 1]!;
        raw += c + next;
        value += next;
        i += 2;
        continue;
      }
      raw += c;
      value += c;
      i++;
    }
    if (raw.length > 0) {
      tokens.push({ kind: "word", raw, value });
    }
  }

  return { ok: true, tokens };
}

interface ParsedStage {
  readonly words: ShellToken[];
  readonly canonicalWords: ShellToken[];
  readonly stdoutToDevNull: boolean;
  readonly hasUnsafeRedirect: boolean;
  readonly unsafeRedirectReason?: string;
}

interface ParsedChainSegment {
  readonly connectorBefore: "&&" | "||" | ";" | null;
  readonly stages: ParsedStage[];
}

function parseStageTokens(stageTokens: readonly ShellToken[]): ParsedStage {
  const words: ShellToken[] = [];
  const canonicalWords: ShellToken[] = [];
  let stdoutToDevNull = false;
  let hasUnsafeRedirect = false;
  let unsafeRedirectReason: string | undefined;

  for (let i = 0; i < stageTokens.length; i++) {
    const tok = stageTokens[i]!;
    if (tok.kind === "word") {
      words.push(tok);
      canonicalWords.push(tok);
      continue;
    }

    // Redirect operators inside a stage
    const op = tok.raw;
    if (op === "2>&" || op === ">&") {
      const target = stageTokens[i + 1];
      if (op === "2>&" && target?.kind === "word" && target.value === "1") {
        // `2>&1` is read-only; keep in canonical form only if needed, or strip as harmless
        i++;
        continue;
      }
      hasUnsafeRedirect = true;
      unsafeRedirectReason = "output_redirect";
      break;
    }

    if (op === ">" || op === "1>" || op === "2>" || op === "&>") {
      const target = stageTokens[i + 1];
      if (target?.kind === "word" && target.value === "/dev/null") {
        if (op === ">" || op === "1>" || op === "&>") {
          stdoutToDevNull = true;
        }
        // `2>/dev/null` is stripped from canonicalWords; stdout `/dev/null` is tracked via flag
        i++;
        continue;
      }
      hasUnsafeRedirect = true;
      unsafeRedirectReason = "output_redirect";
      break;
    }

    if (op === "<" || op === "0<") {
      const target = stageTokens[i + 1];
      if (target?.kind === "word" && target.value === "/dev/null") {
        i++;
        continue;
      }
      hasUnsafeRedirect = true;
      unsafeRedirectReason = "input_redirect";
      break;
    }

    // Any append `>>`, clobber `>|`, `&>>`, etc. fails closed
    hasUnsafeRedirect = true;
    unsafeRedirectReason = "output_redirect";
    break;
  }

  return { words, canonicalWords, stdoutToDevNull, hasUnsafeRedirect, unsafeRedirectReason };
}

function splitChainAndPipelines(tokens: readonly ShellToken[]): { ok: boolean; segments: ParsedChainSegment[]; rejectReason?: string } {
  const segments: ParsedChainSegment[] = [];
  let connectorBefore: "&&" | "||" | ";" | null = null;
  let currentSegmentTokens: ShellToken[] = [];

  const flushSegment = (): { ok: boolean; rejectReason?: string } => {
    if (currentSegmentTokens.length === 0) {
      // Allow trailing semicolon (e.g. `git status;`)
      if (connectorBefore === ";") return { ok: true };
      return { ok: false, rejectReason: "empty_chain_segment" };
    }
    const stages: ParsedStage[] = [];
    let currentStage: ShellToken[] = [];
    for (const tok of currentSegmentTokens) {
      if (tok.kind === "op" && tok.raw === "|") {
        if (currentStage.length === 0) {
          return { ok: false, rejectReason: "empty_pipeline_stage" };
        }
        stages.push(parseStageTokens(currentStage));
        currentStage = [];
      } else {
        currentStage.push(tok);
      }
    }
    if (currentStage.length === 0) {
      return { ok: false, rejectReason: "empty_pipeline_stage" };
    }
    stages.push(parseStageTokens(currentStage));
    segments.push({ connectorBefore, stages });
    currentSegmentTokens = [];
    return { ok: true };
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === "op" && (tok.raw === "&&" || tok.raw === "||" || tok.raw === ";")) {
      if (currentSegmentTokens.length === 0 && tok.raw === ";") {
        continue;
      }
      const res = flushSegment();
      if (!res.ok) return { ok: false, segments, rejectReason: res.rejectReason };
      connectorBefore = tok.raw;
    } else {
      currentSegmentTokens.push(tok);
    }
  }

  if (currentSegmentTokens.length > 0) {
    const res = flushSegment();
    if (!res.ok) return { ok: false, segments, rejectReason: res.rejectReason };
  } else if (connectorBefore === "&&" || connectorBefore === "||") {
    return { ok: false, segments, rejectReason: "dangling_chain_operator" };
  }

  if (segments.length === 0) {
    return { ok: false, segments, rejectReason: "empty_command" };
  }
  return { ok: true, segments };
}

function validateGitStage(args: readonly string[]): { ok: boolean; rejectReason?: string } {
  let idx = 1;
  while (idx < args.length) {
    const arg = args[idx]!;
    if (!arg.startsWith("-")) break;
    if (GIT_SAFE_GLOBAL_BOOL_FLAGS.has(arg)) {
      idx++;
      continue;
    }
    if (GIT_SAFE_GLOBAL_VALUE_FLAGS.has(arg)) {
      idx += 2;
      continue;
    }
    if (arg.startsWith("--git-dir=") || arg.startsWith("--work-tree=") || arg.startsWith("--namespace=")) {
      idx++;
      continue;
    }
    // Reject `-c` (can override fsmonitor/sshCommand/textconv/diff.external) and unknown global flags
    return { ok: false, rejectReason: `git_disallowed_global_flag:${arg}` };
  }

  const sub = args[idx];
  if (!sub) return { ok: false, rejectReason: "git_missing_subcommand" };
  const rest = args.slice(idx + 1);

  if (GIT_READONLY_SUBCOMMANDS.has(sub)) {
    for (const a of rest) {
      if (a === "--ext-diff" || a === "--output" || a.startsWith("--output=")) {
        return { ok: false, rejectReason: `git_disallowed_flag:${a}` };
      }
      if (sub === "diff" && (a === "-o" || a.startsWith("-o="))) {
        return { ok: false, rejectReason: "git_diff_output_flag" };
      }
    }
    return { ok: true };
  }

  if (sub === "branch") {
    const forbidden = /^(-[dDmMcCf]|--delete|--move|--copy|--force|--set-upstream-to|--unset-upstream|--edit-description|--create-reflog)/;
    let hasListOrQueryFlag = rest.length === 0;
    let hasPositional = false;
    for (let j = 0; j < rest.length; j++) {
      const a = rest[j]!;
      if (forbidden.test(a)) return { ok: false, rejectReason: `git_branch_mutating:${a}` };
      if (a === "-l" || a === "--list" || a === "-a" || a === "--all" || a === "-r" || a === "--remotes" || a === "--show-current" || a === "--contains" || a === "--no-contains" || a === "--merged" || a === "--no-merged" || a === "--points-at" || a === "-v" || a === "-vv" || a === "--verbose") {
        hasListOrQueryFlag = true;
        if (a === "--contains" || a === "--no-contains" || a === "--merged" || a === "--no-merged" || a === "--points-at") {
          j++; // skip ref argument
        }
        continue;
      }
      if (!a.startsWith("-")) hasPositional = true;
    }
    if (hasPositional && !hasListOrQueryFlag) {
      return { ok: false, rejectReason: "git_branch_create" };
    }
    return { ok: true };
  }

  if (sub === "tag") {
    const allowedQuery = rest.length === 0 || rest.some(a => a === "-l" || a === "--list" || a === "--contains" || a === "--merged" || a === "--no-merged" || a === "--points-at");
    const forbidden = rest.some(a => /^(-[dasfuv]|--delete|--annotate|--sign|--force|--verify)/.test(a));
    if (forbidden || !allowedQuery) return { ok: false, rejectReason: "git_tag_mutating" };
    return { ok: true };
  }

  if (sub === "remote") {
    if (rest.length === 0) return { ok: true };
    const first = rest[0]!;
    if (first === "-v" || first === "--verbose" || first === "show" || first === "get-url") return { ok: true };
    return { ok: false, rejectReason: `git_remote_mutating:${first}` };
  }

  if (sub === "config") {
    const isReadFlag = rest.some(a => a === "--get" || a === "--get-all" || a === "--list" || a === "-l");
    const hasMutate = rest.some(a => /^(--unset|--unset-all|--add|--replace-all|--remove-section|--rename-section|--edit|-e)/.test(a));
    if (isReadFlag && !hasMutate) return { ok: true };
    return { ok: false, rejectReason: "git_config_mutating" };
  }

  return { ok: false, rejectReason: `git_subcommand_not_readonly:${sub}` };
}

/**
 * Strictly parse a single sed script to ensure it only contains read-only
 * address/regex print/quit/delete statements or `s<d>...<d>...<d><flags>`
 * substitutions with read-only flags `[gipI0-9]*` (rejecting `w`/`W`/`e`/`r`/`R`
 * regardless of delimiter choice).
 */
function isReadOnlySedScript(script: string): boolean {
  const s = script.trim();
  if (!s) return false;
  let i = 0;
  const n = s.length;

  const skipSpaces = (): void => {
    while (i < n && (s[i] === " " || s[i] === "\t" || s[i] === "\r" || s[i] === "\n")) i++;
  };

  const scanDelimited = (delim: string): boolean => {
    while (i < n) {
      const ch = s[i]!;
      if (ch === "\\" && i + 1 < n) {
        i += 2;
        continue;
      }
      if (ch === delim) {
        i++;
        return true;
      }
      i++;
    }
    return false;
  };

  const parseAddress = (): boolean => {
    skipSpaces();
    if (i >= n) return false;
    const ch = s[i]!;
    if (ch === "$") {
      i++;
      return true;
    }
    if (ch >= "0" && ch <= "9") {
      while (i < n && s[i]! >= "0" && s[i]! <= "9") i++;
      if (s[i] === "~") {
        i++;
        if (i >= n || s[i]! < "0" || s[i]! > "9") return false;
        while (i < n && s[i]! >= "0" && s[i]! <= "9") i++;
      }
      return true;
    }
    if (ch === "+") {
      i++;
      if (i >= n || s[i]! < "0" || s[i]! > "9") return false;
      while (i < n && s[i]! >= "0" && s[i]! <= "9") i++;
      return true;
    }
    if (ch === "/") {
      i++;
      if (!scanDelimited("/")) return false;
      if (i < n && (s[i] === "I" || s[i] === "i")) i++;
      return true;
    }
    if (ch === "\\" && i + 1 < n && s[i + 1] !== "\n") {
      const delim = s[i + 1]!;
      i += 2;
      if (!scanDelimited(delim)) return false;
      if (i < n && (s[i] === "I" || s[i] === "i")) i++;
      return true;
    }
    return false;
  };

  let statementCount = 0;
  while (i < n) {
    skipSpaces();
    if (i >= n) break;
    if (s[i] === ";") {
      i++;
      continue;
    }

    // Optional address or address1,address2 range
    if (parseAddress()) {
      skipSpaces();
      if (i < n && s[i] === ",") {
        i++;
        if (!parseAddress()) return false;
      }
    }
    skipSpaces();
    if (i < n && s[i] === "!") {
      i++;
      skipSpaces();
    }
    if (i >= n) return false;

    const cmd = s[i]!;
    if (cmd === "p" || cmd === "P" || cmd === "q" || cmd === "Q" || cmd === "d" || cmd === "D" || cmd === "=" || cmd === "n" || cmd === "N" || cmd === "l") {
      i++;
      statementCount++;
      skipSpaces();
      // Optional exit code digits on q/Q (e.g. `21q`) are handled before q; after cmd only `;` or end allowed
      if (i < n && s[i] !== ";") return false;
      continue;
    }

    if (cmd === "s") {
      i++;
      if (i >= n) return false;
      const delim = s[i]!;
      if (delim === "\\" || delim === "\n" || /[a-zA-Z0-9\s]/.test(delim)) return false;
      i++;
      if (!scanDelimited(delim)) return false;
      if (!scanDelimited(delim)) return false;
      // Parse substitution flags strictly up to `;` or end
      const flagStart = i;
      while (i < n && s[i] !== ";") i++;
      const flags = s.slice(flagStart, i).trim();
      if (!/^[gipI0-9]*$/.test(flags)) return false;
      statementCount++;
      continue;
    }

    // Any other sed command (`w`, `W`, `e`, `r`, `R`, `{`, etc.) fails closed
    return false;
  }

  return statementCount > 0;
}

function validateSedStage(args: readonly string[]): { ok: boolean; rejectReason?: string } {
  const scripts: string[] = [];
  let hasQuiet = false;
  let expectingScript = false;

  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (expectingScript) {
      scripts.push(a);
      expectingScript = false;
      continue;
    }
    if (a === "--") break;
    if (a === "--in-place" || a.startsWith("--in-place=")) {
      return { ok: false, rejectReason: "sed_mutating_flag" };
    }
    if (a === "-f" || a === "--file" || a.startsWith("--file=")) {
      return { ok: false, rejectReason: "sed_script_file_not_allowed" };
    }
    if (a === "-e" || a === "--expression") {
      expectingScript = true;
      continue;
    }
    if (a.startsWith("--expression=")) {
      scripts.push(a.slice("--expression=".length));
      continue;
    }
    if (a === "--quiet" || a === "--silent") {
      hasQuiet = true;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      // Check bundled short flags (e.g. `-ni`, `-i`, `-nE`)
      const body = a.slice(1);
      if (body.includes("i") || body.includes("f")) {
        return { ok: false, rejectReason: "sed_mutating_flag" };
      }
      if (body.includes("n")) hasQuiet = true;
      if (body.includes("e")) {
        const ePos = body.indexOf("e");
        if (ePos === body.length - 1) expectingScript = true;
        else scripts.push(body.slice(ePos + 1));
      }
      continue;
    }
    // First non-flag arg is the sed script when no `-e` was given
    if (scripts.length === 0) {
      scripts.push(a);
    }
  }

  if (!hasQuiet) {
    return { ok: false, rejectReason: "sed_requires_readonly_n_flag" };
  }
  if (scripts.length === 0) {
    return { ok: false, rejectReason: "sed_empty_script" };
  }
  for (const script of scripts) {
    if (!isReadOnlySedScript(script)) {
      return { ok: false, rejectReason: "sed_mutating_script" };
    }
  }
  return { ok: true };
}

function validateUniqStage(args: readonly string[]): { ok: boolean; rejectReason?: string } {
  const valueFlags = new Set(["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"]);
  let positionalCount = 0;
  let afterDoubleDash = false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (afterDoubleDash) {
      positionalCount++;
      continue;
    }
    if (a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (valueFlags.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      continue;
    }
    positionalCount++;
  }
  if (positionalCount > 1) {
    return { ok: false, rejectReason: "uniq_output_file_arg" };
  }
  return { ok: true };
}

function validateTreeStage(args: readonly string[]): { ok: boolean; rejectReason?: string } {
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a === "-o" || a === "--output" || a.startsWith("--output=")) {
      return { ok: false, rejectReason: "tree_output_flag" };
    }
    if (a.startsWith("-") && !a.startsWith("--") && a.length > 1 && a.slice(1).includes("o")) {
      return { ok: false, rejectReason: "tree_output_flag" };
    }
  }
  return { ok: true };
}

function validateReadOnlyStage(stage: ParsedStage): { ok: boolean; rejectReason?: string } {
  if (stage.hasUnsafeRedirect) {
    return { ok: false, rejectReason: stage.unsafeRedirectReason ?? "output_redirect" };
  }
  if (stage.words.length === 0) {
    return { ok: false, rejectReason: "empty_stage" };
  }

  // Strip safe read-only leading env assignments (e.g. LC_ALL=C)
  let cmdIdx = 0;
  while (cmdIdx < stage.words.length && stage.words[cmdIdx]!.value.includes("=") && !stage.words[cmdIdx]!.value.startsWith("-")) {
    if (!SAFE_ENV_PREFIX_RE.test(stage.words[cmdIdx]!.value)) {
      return { ok: false, rejectReason: `disallowed_env_assignment:${stage.words[cmdIdx]!.value}` };
    }
    cmdIdx++;
  }
  if (cmdIdx >= stage.words.length) {
    return { ok: false, rejectReason: "env_only_stage" };
  }

  const argv = stage.words.slice(cmdIdx).map(w => w.value);
  const cmd = argv[0]!;

  if (cmd === "git") return validateGitStage(argv);
  if (cmd === "sed") return validateSedStage(argv);
  if (cmd === "uniq") return validateUniqStage(argv);
  if (cmd === "tree") return validateTreeStage(argv);

  if (SIMPLE_READONLY_COMMANDS.has(cmd)) {
    return { ok: true };
  }

  if (cmd === "sort") {
    for (const a of argv.slice(1)) {
      if (a === "-o" || a.startsWith("-o") || a === "--output" || a.startsWith("--output=")) {
        return { ok: false, rejectReason: "sort_output_flag" };
      }
    }
    return { ok: true };
  }

  if (GREP_COMMANDS.has(cmd)) {
    for (const a of argv.slice(1)) {
      if (a === "--pre" || a.startsWith("--pre=")) {
        return { ok: false, rejectReason: "rg_pre_exec_flag" };
      }
    }
    return { ok: true };
  }

  if (cmd === "find") {
    for (const a of argv.slice(1)) {
      if (FIND_FORBIDDEN_FLAGS.has(a)) {
        return { ok: false, rejectReason: `find_mutating_flag:${a}` };
      }
    }
    return { ok: true };
  }

  return { ok: false, rejectReason: `command_not_whitelisted:${cmd}` };
}

function isDeadNoopSegment(seg: ParsedChainSegment, stageValidationOk: boolean): boolean {
  if (!stageValidationOk) return false;
  const lastStage = seg.stages[seg.stages.length - 1];
  if (!lastStage) return false;
  if (lastStage.stdoutToDevNull) return true;
  if (seg.stages.length === 1 && lastStage.words.length === 1) {
    const cmd = lastStage.words[0]!.value;
    if (cmd === "true" || cmd === ":") return true;
  }
  return false;
}

function renderSegmentCanonical(seg: ParsedChainSegment): string {
  return seg.stages
    .map(stage => {
      const body = stage.canonicalWords.map(t => t.raw).join(" ");
      if (!body) return "";
      return stage.stdoutToDevNull ? `${body} > /dev/null` : body;
    })
    .filter(Boolean)
    .join(" | ");
}

function extractTargetFromStage(stage: ParsedStage): string | undefined {
  let cmdIdx = 0;
  while (cmdIdx < stage.words.length && stage.words[cmdIdx]!.value.includes("=") && !stage.words[cmdIdx]!.value.startsWith("-")) {
    cmdIdx++;
  }
  const argv = stage.words.slice(cmdIdx).map(w => w.value);
  const cmd = argv[0];
  if (!cmd) return undefined;

  if (cmd === "git") {
    let idx = 1;
    while (idx < argv.length && argv[idx]!.startsWith("-")) {
      if (GIT_SAFE_GLOBAL_VALUE_FLAGS.has(argv[idx]!)) idx += 2;
      else idx++;
    }
    const sub = argv[idx];
    const rest = argv.slice(idx + 1);
    if (!sub) return undefined;
    if (sub === "show" || sub === "cat-file") {
      // Find `<ref>:<path>` argument
      for (const a of rest) {
        if (!a.startsWith("-") && a.includes(":")) return a;
      }
      const pos = rest.find(a => !a.startsWith("-"));
      return pos ? `git-show:${pos}` : "git-show";
    }
    if (sub === "grep") {
      const ddIdx = rest.indexOf("--");
      const beforeDd = ddIdx >= 0 ? rest.slice(0, ddIdx) : rest;
      const afterDd = ddIdx >= 0 ? rest.slice(ddIdx + 1) : [];
      let pattern: string | undefined;
      for (let i = 0; i < beforeDd.length; i++) {
        const a = beforeDd[i]!;
        if (a === "-e" && beforeDd[i + 1]) {
          pattern = beforeDd[i + 1];
          break;
        }
        if (a.startsWith("-")) {
          if (a === "-C" || a === "-A" || a === "-B" || a === "-m" || a === "--max-count" || a === "--threads") i++;
          continue;
        }
        pattern = a;
        break;
      }
      const pathHint = afterDd[0];
      if (pattern && pathHint) return `git-grep:${pattern}@${pathHint}`;
      if (pattern) return `git-grep:${pattern}`;
      return "git-grep";
    }
    if (sub === "diff" || sub === "log" || sub === "blame") {
      const ddIdx = rest.indexOf("--");
      const pathArg = ddIdx >= 0 ? rest[ddIdx + 1] : rest.find(a => !a.startsWith("-") && a.includes("/"));
      return pathArg ? `git-${sub}:${pathArg}` : `git-${sub}`;
    }
    return `git-${sub}`;
  }

  if (cmd === "cat" || cmd === "head" || cmd === "tail" || cmd === "nl" || cmd === "stat" || cmd === "file" || cmd === "wc") {
    const paths: string[] = [];
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === "--") {
        paths.push(...argv.slice(i + 1));
        break;
      }
      if (a === "-n" || a === "-c" || a === "-b") {
        i++;
        continue;
      }
      if (a.startsWith("-")) continue;
      paths.push(a);
    }
    if (paths.length > 0) return paths[0];
    return undefined;
  }

  if (cmd === "sed") {
    // Skip flags & script; return file path argument if present
    let sawScript = false;
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === "-e" || a === "--expression") {
        sawScript = true;
        i++;
        continue;
      }
      if (a.startsWith("-")) continue;
      if (!sawScript) {
        sawScript = true;
        continue;
      }
      return a;
    }
    return undefined;
  }

  if (GREP_COMMANDS.has(cmd)) {
    const positional: string[] = [];
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === "-e" || a === "--regexp") {
        if (argv[i + 1]) positional.push(argv[i + 1]!);
        i++;
        continue;
      }
      if (a === "-g" || a === "--glob" || a === "-t" || a === "--type" || a === "-C" || a === "-A" || a === "-B" || a === "-m") {
        i++;
        continue;
      }
      if (a.startsWith("-")) continue;
      positional.push(a);
    }
    if (positional.length >= 2) return `${cmd}:${positional[0]}@${positional[1]}`;
    if (positional.length === 1) return `${cmd}:${positional[0]}`;
    return cmd;
  }

  return undefined;
}

export function extractShellCommandTarget(canonicalCommand: string): string | undefined {
  const tokenized = tokenizeShell(canonicalCommand);
  if (!tokenized.ok) return undefined;
  const split = splitChainAndPipelines(tokenized.tokens);
  if (!split.ok || split.segments.length === 0) return undefined;
  // Inspect the last meaningful segment's first stage (source of data in pipeline)
  const lastSeg = split.segments[split.segments.length - 1]!;
  for (const stage of lastSeg.stages) {
    const target = extractTargetFromStage(stage);
    if (target) return target;
  }
  return undefined;
}

function normalizeWhitespaceFallback(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/**
 * Classify a shell command as strictly read-only (fail-closed) and canonicalize
 * it by stripping dead `/dev/null` no-op prefixes, trailing `2>/dev/null`, and
 * normalizing whitespace.
 */
export function classifyAndCanonicalizeShellCommand(raw: string): ShellCommandClassification {
  if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) {
    return {
      isReadOnly: false,
      canonicalCommand: typeof raw === "string" ? raw.trim() : "",
      strippedNoopPrefixes: 0,
      rejectReason: "empty_or_invalid",
    };
  }

  const tokenized = tokenizeShell(raw);
  if (!tokenized.ok) {
    return {
      isReadOnly: false,
      canonicalCommand: normalizeWhitespaceFallback(raw),
      strippedNoopPrefixes: 0,
      rejectReason: tokenized.rejectReason ?? "tokenize_failed",
    };
  }

  const split = splitChainAndPipelines(tokenized.tokens);
  if (!split.ok) {
    return {
      isReadOnly: false,
      canonicalCommand: normalizeWhitespaceFallback(raw),
      strippedNoopPrefixes: 0,
      rejectReason: split.rejectReason ?? "parse_failed",
    };
  }

  const segmentResults = split.segments.map(seg => {
    for (const stage of seg.stages) {
      const check = validateReadOnlyStage(stage);
      if (!check.ok) return check;
    }
    return { ok: true as const };
  });

  // Strip leading dead no-op segments chained via `&&` or `;` while at least one segment remains.
  let startIdx = 0;
  let strippedNoopPrefixes = 0;
  while (startIdx < split.segments.length - 1) {
    const seg = split.segments[startIdx]!;
    const nextSeg = split.segments[startIdx + 1]!;
    const nextIsAndOrSeq = nextSeg.connectorBefore === "&&" || nextSeg.connectorBefore === ";";
    if (nextIsAndOrSeq && isDeadNoopSegment(seg, segmentResults[startIdx]!.ok)) {
      strippedNoopPrefixes++;
      startIdx++;
    } else {
      break;
    }
  }

  const keptSegments = split.segments.slice(startIdx);
  const canonicalParts: string[] = [];
  for (let i = 0; i < keptSegments.length; i++) {
    const seg = keptSegments[i]!;
    const text = renderSegmentCanonical(seg);
    if (!text) continue;
    if (canonicalParts.length > 0 && seg.connectorBefore) {
      canonicalParts.push(seg.connectorBefore);
    }
    canonicalParts.push(text);
  }
  const canonicalCommand = canonicalParts.join(" ").trim() || normalizeWhitespaceFallback(raw);

  // Entire original command must be read-only (fail-closed: a mutating prefix or suffix fails the whole command)
  const firstFailure = segmentResults.find(r => !r.ok);
  if (firstFailure && !firstFailure.ok) {
    return {
      isReadOnly: false,
      canonicalCommand,
      strippedNoopPrefixes,
      rejectReason: firstFailure.rejectReason,
    };
  }

  // Extract primary file/ref target from the final kept segment
  let primaryTarget: string | undefined;
  const targetSeg = keptSegments[keptSegments.length - 1];
  if (targetSeg) {
    for (const stage of targetSeg.stages) {
      const t = extractTargetFromStage(stage);
      if (t) {
        primaryTarget = t;
        break;
      }
    }
  }

  return {
    isReadOnly: true,
    canonicalCommand,
    ...(primaryTarget ? { primaryTarget } : {}),
    strippedNoopPrefixes,
  };
}
