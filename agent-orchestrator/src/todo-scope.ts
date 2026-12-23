import type { RunnerTodoItem } from "@zero/agent-types";

/**
 * Per-execution / per-worker isolated todo store.
 *
 * Replaces process-global `currentTodos` state so concurrent Swarm workers and
 * parallel delegated sub-agents never cross-contaminate each other's todo lists.
 */
export class ScopedTodoStore {
  private readonly scopes = new Map<string, RunnerTodoItem[]>();

  /** Return a defensive snapshot of todos for the given execution scope. */
  get(scopeId: string): RunnerTodoItem[] {
    const items = this.scopes.get(scopeId);
    return items ? items.map((item) => ({ ...item })) : [];
  }

  /** Replace the todo list for the given execution scope. */
  set(scopeId: string, items: readonly RunnerTodoItem[]): void {
    this.scopes.set(
      scopeId,
      items.map((item) => ({ ...item })),
    );
  }

  /** Remove todo state for a completed/disposed execution scope. */
  clear(scopeId: string): void {
    this.scopes.delete(scopeId);
  }

  /** Clear all tracked scopes. */
  clearAll(): void {
    this.scopes.clear();
  }

  /** Check whether a scope currently has tracked todos. */
  has(scopeId: string): boolean {
    return this.scopes.has(scopeId);
  }

  /** Create a bound `getPendingTodos` accessor for a single agentRunId / workerId. */
  forAgent(scopeId: string): () => RunnerTodoItem[] {
    return () => this.get(scopeId);
  }

  /**
   * Accessor compatible with `RunRoleParams.getPendingTodosForAgent` and
   * `OrchestrationCtx.getPendingTodosForAgent`.
   */
  readonly getPendingTodosForAgent = (agentRunId: string): RunnerTodoItem[] => {
    return this.get(agentRunId);
  };
}
