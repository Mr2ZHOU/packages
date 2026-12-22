export type ConfigSection = "roles" | "skills" | "models" | "secrets" | "approval";

/** Invalidation only: configuration values and credentials never enter events. */
export interface ConfigChangeEvent {
  readonly section: ConfigSection;
}

export const CONFIG_CHANGED_CHANNEL = "settings:changed";

export class ConfigChangeNotifier {
  private readonly listeners = new Set<(event: ConfigChangeEvent) => void | Promise<void>>();

  subscribe(listener: (event: ConfigChangeEvent) => void | Promise<void>): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async publish(section: ConfigSection): Promise<void> {
    const event: ConfigChangeEvent = Object.freeze({ section });
    for (const listener of [...this.listeners]) {
      try {
        await listener(event);
      } catch (error) {
        // A committed write must not be reported as failed by an observer.
        console.error("[config] change subscriber failed:", error);
      }
    }
  }
}
