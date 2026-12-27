import type { BoardEvent } from "@repo/contracts";
import { trackSlow } from "./integrations/loopMonitor.ts";

type Listener = (event: BoardEvent) => void;

/** In-process pub/sub for board changes. Services publish after commit; SSE and pollers subscribe. */
export class EventBus {
  private readonly listeners = new Set<Listener>();
  private readonly endings = new Set<() => void>();
  /** The board isn't running any more, or runs anew with a bus of its own: whoever listens here should connect again. */
  ended = false;

  /** Ends every stream that follows this board. */
  end(): void {
    this.ended = true;
    for (const ending of this.endings) ending();
  }

  onEnd(ending: () => void): () => void {
    this.endings.add(ending);
    return () => this.endings.delete(ending);
  }

  publish(event: BoardEvent): void {
    // What follows a change runs here and now, in the middle of whatever made it.
    trackSlow(`what follows ${event.type}`, () => {
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch (error) {
          console.error("[bus] listener failed", error);
        }
      }
    });
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get size(): number {
    return this.listeners.size;
  }
}
