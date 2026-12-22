import type { Tool, FileReadGate, FileEditGate, SandboxGate } from "@zero/agent-types";
import type { ToolProvider, ToolDescriptor, ToolFactoryCtx } from "../provider.js";
import { createFileTools } from "../tools/file.js";
import { createShellTool } from "../tools/shell.js";
import { createSearchTools } from "../tools/search.js";
import { createTodoTools } from "../tools/todo.js";
import { createGitHubSearchTool } from "../tools/github.js";
import { createWebSearchTool, type CreateWebSearchToolOptions } from "../tools/web.js";
import { createReadReferenceTool, type SkillReader } from "../tools/reference.js";
import {
  createBrowserReadToolFactory,
} from "../tools/browser-read.js";
import {
  createBrowserTabsTool,
  createBrowserScreenshotTool,
} from "../tools/browser-automation.js";
import { createBrowserRunBatchToolFactory } from "../tools/browser-batch.js";
import {
  BUILTIN_CORE_DESCRIPTORS,
  ASK_USER_QUESTION_TOOL_DESCRIPTORS,
  READ_REFERENCE_TOOL_DESCRIPTORS,
  BROWSER_READ_TOOL_DESCRIPTORS,
  BROWSER_AUTOMATION_TOOL_DESCRIPTORS,
  BROWSER_BATCH_TOOL_DESCRIPTORS,
} from "../tools/descriptors.js";
import { logEntry } from "../shared/event-sink.js";
import type { BrowserService } from "../browser/types.js";
import type { RemoteShellResolver } from "../remote/types.js";

/**
 * BuiltinProvider — 
 *
 * file_* / list_directory / make_directory / file_diff / shell_exec / grep / glob /
 * todo_write / github_search / web_search / read_reference
 *
 * Zero vault_* / comfyui_* / task_*  src/ 
 *  provider 
 *
 * :
 * -  (ctx) => Tool) factory 
 * - `list()`  ()
 * - `build(name, ctx)`  name 
 * -  (github token / searxng url / skill reader) BuiltinProviderOptions
 *   process.env /  config
 */
export interface BuiltinProviderOptions {
  /** github_search  token */
  githubToken?: string;
  /** web_search SearXNG DuckDuckGo HTML */
  webSearch?: CreateWebSearchToolOptions;
  /** read_reference  skill  */
  skillReader?: SkillReader;
  /** browser_read Desktop bridge  Web fetch  */
  browserRead?: { service?: BrowserService; resolveService?: () => BrowserService };
  /**
   * 远程 shell 执行能力（可选）。
   * 注入后 shell_exec 的 input_schema 会动态追加 `environment` 字段；
   * 未注入时 schema 与行为与改造前完全一致（向后兼容红线）。
   */
  remote?: RemoteShellResolver;
}

export class BuiltinProvider implements ToolProvider {
  readonly id = "builtin";

  private factory: Record<string, (ctx: ToolFactoryCtx) => Tool> = {};
  private descriptors: ToolDescriptor[] = [];

  constructor(private opts: BuiltinProviderOptions = {}) {
    this.registerAll();
  }

  list(): ToolDescriptor[] {
    return [...this.descriptors];
  }

  build(name: string, ctx: ToolFactoryCtx): Tool | null {
    const f = this.factory[name];
    if (!f) return null;
    try {
      return f(ctx);
    } catch (e) {
      logEntry("warn", "BuiltinProvider", `failed to build '${name}': ${e}`);
      return null;
    }
  }

  hasTool(name: string): boolean {
    return name in this.factory;
  }

  private registerAll(): void {
    // Collect static descriptors (core tools always present)
    this.descriptors.push(...BUILTIN_CORE_DESCRIPTORS);
    // AskUserQuestion is always listed (SDK built-in, handled by runner)
    this.descriptors.push(...ASK_USER_QUESTION_TOOL_DESCRIPTORS);
    const pickFile = (name: string) => (ctx: ToolFactoryCtx): Tool => {
      const t = createFileTools({
        fileReadGate: ctx.fileReadGate as FileReadGate | undefined,
        fileEditGate: ctx.fileEditGate as FileEditGate | undefined,
        remote: this.opts.remote,
        sandbox: ctx.sandbox as SandboxGate | undefined,
      }).find((x) => x.definition.name === name);
      if (!t) throw new Error(`file tool ${name} not found`);
      return t;
    };
    this.factory["file_read"] = pickFile("file_read");
    this.factory["file_write"] = pickFile("file_write");
    this.factory["file_edit"] = pickFile("file_edit");
    this.factory["list_directory"] = pickFile("list_directory");
    this.factory["make_directory"] = pickFile("make_directory");
    this.factory["file_diff"] = pickFile("file_diff");

    const pickSearch = (name: string) => (ctx: ToolFactoryCtx): Tool => {
      const t = createSearchTools({ remote: this.opts.remote, sandbox: ctx.sandbox as SandboxGate | undefined }).find((x) => x.definition.name === name);
      if (!t) throw new Error(`search tool ${name} not found`);
      return t;
    };
    this.factory["grep"] = pickSearch("grep");
    this.factory["glob"] = pickSearch("glob");

    const pickTodo = (name: string) => (): Tool => {
      const t = createTodoTools().find((x) => x.definition.name === name);
      if (!t) throw new Error(`todo tool ${name} not found`);
      return t;
    };
    this.factory["todo_write"] = pickTodo("todo_write");

    this.factory["github_search"] = () =>
      createGitHubSearchTool(this.opts.githubToken || undefined);
    if (this.opts.webSearch) {
      const webOpts = this.opts.webSearch;
      this.factory["web_search"] = () => createWebSearchTool(webOpts);
    } else {
      this.factory["web_search"] = () => createWebSearchTool({});
    }
    this.factory["shell_exec"] = (ctx) =>
      createShellTool({ ...(ctx as Record<string, unknown>), remote: this.opts.remote });

    if (this.opts.skillReader) {
      this.descriptors.push(...READ_REFERENCE_TOOL_DESCRIPTORS);
      const reader = this.opts.skillReader;
      this.factory["read_reference"] = () => createReadReferenceTool(reader);
    }

    if (this.opts.browserRead?.service || this.opts.browserRead?.resolveService) {
      this.descriptors.push(...BROWSER_READ_TOOL_DESCRIPTORS);
      this.descriptors.push(...BROWSER_AUTOMATION_TOOL_DESCRIPTORS);
      this.descriptors.push(...BROWSER_BATCH_TOOL_DESCRIPTORS);
      const resolveSvc = () =>
        this.opts.browserRead!.resolveService?.() ?? this.opts.browserRead!.service!;

      this.factory["browser_read"] = (ctx) => {
        const build = createBrowserReadToolFactory(resolveSvc());
        return build({
          canBrowserLogin: ctx.canBrowserLogin !== false,
          toolUseId: typeof ctx.toolUseId === "string" ? ctx.toolUseId : undefined,
        });
      };
      this.factory["browser_tabs"] = () => createBrowserTabsTool(resolveSvc);
      this.factory["browser_screenshot"] = () => createBrowserScreenshotTool(resolveSvc);
      this.factory["browser_run_batch"] = createBrowserRunBatchToolFactory(resolveSvc);
    }
  }
}