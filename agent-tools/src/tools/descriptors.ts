import type { ToolDescriptor } from "../provider.js";
import { shellDescription } from "./shell.js";

/**
 * Static tool descriptors for all builtin tools.
 *
 * These are pre-declared so that `BuiltinProvider.list()` can return
 * tool metadata WITHOUT instantiating any Tool instance. This avoids:
 *  - Wasteful CPU work on every list() call
 *  - Failures when a tool's constructor depends on services not yet
 *    initialized (e.g. browser_read needs a BrowserService)
 *
 * The descriptions MUST match the `definition.description` of each
 * constructed tool. Smoke test 4.10 verifies this invariant.
 */

// --- file.ts ---
export const FILE_TOOL_DESCRIPTORS: ToolDescriptor[] = [
  {
    name: "file_read",
    description:
      "Read a file by absolute path - prefer this over shell_exec cat/type/Get-Content. " +
      "Returns text content with chunk metadata (totalLines, hasMore, nextOffset) for paginated reads; " +
      "use offset + limit for streaming large files. " +
      "Auto-detects file encoding (UTF-8 / GBK / Latin1); pass encoding param to override. " +
      "Works on Windows (git bash paths), WSL, and Linux.",
    provider: "builtin",
  },
  {
    name: "file_write",
    description:
      "Write content to a file. Creates the file and parent directories if they don't exist. " +
      "Overwrites existing content.",
    provider: "builtin",
  },
  {
    name: "file_edit",
    description:
      "Edit a file by replacing an exact string match with new content. " +
      "By default the old_string must uniquely match a section of the file. " +
      "Set replace_all=true to replace every occurrence (e.g. for renaming a symbol). " +
      "Set create_if_missing=true with empty old_string to create a new file. " +
      "Use for surgical edits without rewriting the entire file.",
    provider: "builtin",
  },
  {
    name: "list_directory",
    description:
      "List directory entries - prefer this over shell_exec ls/dir/Get-ChildItem for exploration. " +
      "Returns name, type (file/directory/symlink), size, modifiedTime (ISO 8601), isSymlink, and permissions. " +
      "Works on Windows, WSL, and Linux.",
    provider: "builtin",
  },
  {
    name: "make_directory",
    description:
      "Create a directory (and all parent directories if needed). " +
      "Uses native Node.js fs.mkdir with recursive=true. " +
      "Idempotent: succeeds silently if the directory already exists. " +
      "Prefer this over shell_exec mkdir -p.",
    provider: "builtin",
  },
  {
    name: "file_diff",
    description:
      "Compute a unified diff between the current file content and proposed new content. " +
      "Returns additions, deletions, and the diff text. " +
      "Use this to preview changes before writing via file_write or file_edit. " +
      "Pass the full new content; the tool reads the existing file and computes the diff.",
    provider: "builtin",
  },
];

// --- search.ts ---
export const SEARCH_TOOL_DESCRIPTORS: ToolDescriptor[] = [
  {
    name: "grep",
    description:
      "Search file contents with regex ? prefer this over shell_exec grep/findstr/rg for exploration. " +
      "Uses ripgrep when available (else built-in walker). Returns path + line number. " +
      "Optional glob filter (e.g. '*.ts').",
    provider: "builtin",
  },
  {
    name: "glob",
    description:
      "Find files by name pattern ? prefer this over shell_exec find/dir /s for exploration. " +
      "Uses ripgrep when available (else built-in walker). Examples: '**/*.ts', 'src/**/*.tsx'.",
    provider: "builtin",
  },
];

// --- shell.ts ---
export const SHELL_TOOL_DESCRIPTORS: ToolDescriptor[] = [
  {
    name: "shell_exec",
    description: shellDescription(),
    provider: "builtin",
  },
];

// --- web.ts ---
export const WEB_SEARCH_TOOL_DESCRIPTORS: ToolDescriptor[] = [
  {
    name: "web_search",
    description:
      "Search the web using open-source engines (Google / DuckDuckGo / Bing HTML by default; optional self-hosted SearXNG or Google Custom Search API). Returns titles, URLs, and snippets. No third-party API key required unless using Google CSE.",
    provider: "builtin",
  },
];

// --- github.ts ---
export const GITHUB_SEARCH_TOOL_DESCRIPTORS: ToolDescriptor[] = [
  {
    name: "github_search",
    description:
      "Search GitHub repositories by keyword. Returns name, URL, description, stars, and topics.",
    provider: "builtin",
  },
];

// --- todo.ts ---
export const TODO_TOOL_DESCRIPTORS: ToolDescriptor[] = [
  {
    name: "todo_write",
    description:
      "Create and manage a structured task list for the current work. " +
      "Use this for complex multi-step tasks (3+ steps) to track progress and stay organized. " +
      "Pass the FULL list every time — it replaces the previous list. " +
      "Mark exactly one item as 'in_progress' while working on it, and mark items 'completed' " +
      "immediately after finishing. Skip this tool for trivial single-step tasks.",
    provider: "builtin",
  },
];

// --- ask-user (SDK built-in, always available) ---
export const ASK_USER_QUESTION_TOOL_DESCRIPTORS: ToolDescriptor[] = [
  {
    name: "AskUserQuestion",
    description:
      "Use this tool only when you are blocked on a decision that is genuinely the user's to make: one you cannot resolve from the request, the code, or sensible defaults. " +
      "Users will always be able to select \"Other\" to provide custom text input. " +
      "Use multiSelect: true to allow multiple answers to be selected for a question. " +
      "If you recommend a specific option, make that the first option in the list and add \"(Recommended)\" at the end of the label. " +
      "Reserve this for decisions where the user's answer changes what you do next - not for choices with a conventional default or facts you can verify in the codebase yourself. " +
      "In those cases pick the obvious option, mention it in your response, and proceed.",
    provider: "builtin",
  },
];

// --- reference.ts ---
export const READ_REFERENCE_TOOL_DESCRIPTORS: ToolDescriptor[] = [
  {
    name: "read_reference",
    description:
      "读取一个 skill 引用的文档全文。仅当某个 skill 列了 references 时才适用。" +
      "参数：skill=skill 名，path=skill 目录下的相对路径（来自 references 列表）。",
    provider: "builtin",
  },
];

// --- browser-read.ts ---
export const BROWSER_READ_TOOL_DESCRIPTORS: ToolDescriptor[] = [
  {
    name: "browser_read",
    description:
      "Read main text of a page. On Zero Desktop: omit url (or pass the current URL) to live-read the open tab without reloading - default tab is the visible  when open, else a hidden agent tab. If url differs from the current page, returns navigate_required (use browser_run_batch with op=navigate first). On Web uses fetch fallback. Result codes: load_failed/empty_page = site unreachable or no readable text (NOT a login wall); login_requires_desktop / interactive login = true login wall; login_incomplete = user finished login UI but page still blocked.",
    provider: "builtin",
  },
];

// --- browser-automation.ts ---
export const BROWSER_AUTOMATION_TOOL_DESCRIPTORS: ToolDescriptor[] = [
  {
    name: "browser_tabs",
    description:
      "List / open / close Desktop browser tabs. kind=agent creates a hidden automation tab; id `user` is the visible  when open. get without tabId returns the default tab (user if open, else agent).",
    provider: "builtin",
  },
  {
    name: "browser_screenshot",
    description:
      "Capture a PNG screenshot of a Desktop browser tab (base64). Desktop only. No approval required.",
    provider: "builtin",
  },
];

// --- browser-batch.ts ---
export const BROWSER_BATCH_TOOL_DESCRIPTORS: ToolDescriptor[] = [
  {
    name: "browser_run_batch",
    description:
      "Run an ordered batch of Desktop browser mutations (navigate/act/eval/wait) after a single user approval. For form fills/clicks/checkboxes, use op=act with click/type selectors (not eval) so the user sees readable step labels like which option will be selected. Prefer this over many browser_act/browser_eval calls. Default tab is the visible  when open, else a hidden agent tab. Max 20 steps. Does not type into password fields.",
    provider: "builtin",
  },
];

/**
 * All builtin tool descriptors in registration order.
 * Conditionally-registered tools (read_reference, browser_*) are
 * NOT included here; BuiltinProvider adds them based on options.
 */
export const BUILTIN_CORE_DESCRIPTORS: ToolDescriptor[] = [
  ...FILE_TOOL_DESCRIPTORS,
  ...SEARCH_TOOL_DESCRIPTORS,
  ...SHELL_TOOL_DESCRIPTORS,
  ...WEB_SEARCH_TOOL_DESCRIPTORS,
  ...GITHUB_SEARCH_TOOL_DESCRIPTORS,
  ...TODO_TOOL_DESCRIPTORS,
];