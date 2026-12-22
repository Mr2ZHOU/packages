import type { Tool } from "@zero/agent-types";

/**
 * In-memory todo list, scoped per chat turn. Mirrors Claude Code's TodoWrite:
 * the agent maintains a structured plan and updates statuses as it works.
 *
 * The list is intentionally process-local and ephemeral — it is meant to give
 * the model (and the UI) a live view of the current plan, not to persist tasks.
 */

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface TodoItem {
  id: string;
  content: string;
  status: TodoStatus;
}

const VALID_STATUSES: TodoStatus[] = ["pending", "in_progress", "completed", "cancelled"];

export class TodoStore {
  private current: TodoItem[] = [];
  private listener: ((todos: TodoItem[]) => void) | null = null;
  reset(): void { this.current = []; }
  get(): TodoItem[] { return this.current.map((t) => ({ ...t })); }
  setListener(cb: ((todos: TodoItem[]) => void) | null): void { this.listener = cb; }
  replace(todos: TodoItem[]): void { this.current = todos.map((t) => ({ ...t })); this.listener?.(this.get()); }
}
const legacyStore = new TodoStore();
export function resetTodos(): void { legacyStore.reset(); }
export function getTodos(): TodoItem[] { return legacyStore.get(); }
export function setTodosChangeListener(cb: ((todos: TodoItem[]) => void) | null): void { legacyStore.setListener(cb); }

function normalizeTodos(raw: unknown): { todos: TodoItem[] } | { error: string } {
  if (!Array.isArray(raw)) {
    return { error: "todos must be an array" };
  }
  const result: TodoItem[] = [];

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i] as Record<string, unknown> | null;
    if (!item || typeof item !== "object") {
      return { error: `todos[${i}] must be an object` };
    }
    const content = item.content;
    if (typeof content !== "string" || !content.trim()) {
      return { error: `todos[${i}].content is required and must be a non-empty string` };
    }
    const status = (item.status as string) || "pending";
    if (!VALID_STATUSES.includes(status as TodoStatus)) {
      return { error: `todos[${i}].status must be one of: ${VALID_STATUSES.join(", ")}` };
    }
    const id = typeof item.id === "string" && item.id.trim() ? item.id : String(i + 1);
    result.push({ id, content: content.trim(), status: status as TodoStatus });
  }

  return { todos: result };
}

export function createTodoTools(store: TodoStore = legacyStore): Tool[] {
  const todoWrite: Tool = {
    definition: {
      name: "todo_write",
      description:
        "Create and manage a structured task list for the current work. " +
        "Use this for complex multi-step tasks (3+ steps) to track progress and stay organized. " +
        "Pass the FULL list every time — it replaces the previous list. " +
        "Mark active item(s) as 'in_progress' while working on them (multiple items may be 'in_progress' when running steps in parallel), and mark items 'completed' " +
        "immediately after finishing. Skip this tool for trivial single-step tasks.",
      input_schema: {
        type: "object",
        properties: {
          todos: {
            type: "array",
            description: "The complete, updated todo list (replaces the previous one)",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "Stable identifier for the item (optional)" },
                content: { type: "string", description: "What needs to be done" },
                status: {
                  type: "string",
                  enum: VALID_STATUSES,
                  description: "Current status of the item",
                },
              },
              required: ["content", "status"],
            },
          },
        },
        required: ["todos"],
      },
    },
    execute: async (params) => {
      const normalized = normalizeTodos(params.todos);
      if ("error" in normalized) {
        return { success: false, data: null, error: normalized.error };
      }
      store.replace(normalized.todos);
      const currentTodos = store.get();

      const counts = currentTodos.reduce(
        (acc, t) => {
          acc[t.status]++;
          return acc;
        },
        { pending: 0, in_progress: 0, completed: 0, cancelled: 0 } as Record<TodoStatus, number>,
      );

      return {
        success: true,
        data: {
          todos: currentTodos,
          summary: `${currentTodos.length} task(s): ${counts.completed} done, ${counts.in_progress} in progress, ${counts.pending} pending`,
        },
      };
    },
  };

  return [todoWrite];
}
