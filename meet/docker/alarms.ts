import type { RecordingId } from "./recording-id.js";
import type { FileStateStore } from "./state.js";

/** Time for the docker recorder, injected so tests run on a fake clock. */
export interface Clock {
  now(): number;
  /** Calls `fn` after `ms`; the returned function cancels it. */
  after(ms: number, fn: () => void): () => void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
};

/** One timer per recording, like the one alarm of a Durable Object: setting it again replaces it. */
export class AlarmTimers {
  private readonly cancels = new Map<RecordingId, () => void>();

  constructor(
    private readonly clock: Clock,
    private readonly fire: (id: RecordingId) => void,
  ) {}

  set(id: RecordingId, at: number): void {
    this.cancel(id);
    const cancel = this.clock.after(Math.max(at - this.clock.now(), 0), () => {
      this.cancels.delete(id);
      this.fire(id);
    });
    this.cancels.set(id, cancel);
  }

  cancel(id: RecordingId): void {
    this.cancels.get(id)?.();
    this.cancels.delete(id);
  }
}

/** After a restart, every stored alarm is set again; one already due fires at once. */
export function armStoredAlarms(store: FileStateStore, timers: AlarmTimers): void {
  for (const { id, stored } of store.all()) {
    if (stored.alarmAt !== undefined) timers.set(id, stored.alarmAt);
  }
}
