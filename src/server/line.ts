export const LINE_GAP_MS = 5000;
const CALLS_KEPT = 2000;

interface Watched {
  seenAt: number;
  /** The longest silence since the last answer we took. */
  quietMs: number;
  /** An answer we could not take since then: it stalled on its way in, or our side failed. */
  stuck: boolean;
  open: Set<{ at: number }>;
}

/**
 * What the server itself notices about each call's line. The call page checks in every two
 * seconds, so a silence here means nothing got through, whatever the browser says later.
 * Kept in memory: after a restart a call is unknown until it is heard again.
 */
export class LineWatch {
  readonly #calls = new Map<string, Watched>();

  knows(id: string): boolean {
    return this.#calls.has(id);
  }

  heard(id: string, now: number): Watched {
    const known = this.#calls.get(id);
    const call = known ?? { seenAt: now, quietMs: 0, stuck: false, open: new Set() };
    call.quietMs = Math.max(call.quietMs, now - call.seenAt);
    call.seenAt = now;
    this.#calls.delete(id);
    this.#calls.set(id, call);
    if (this.#calls.size > CALLS_KEPT) {
      const [oldest] = this.#calls.keys();
      if (oldest !== undefined) this.#calls.delete(oldest);
    }
    return call;
  }

  /** Follows one answer in. Call the result with the response's status once it is out. */
  incoming(id: string, now: number): (status: number, now: number) => void {
    const call = this.heard(id, now);
    const answer = { at: now };
    call.open.add(answer);
    return (status, doneAt) => {
      call.open.delete(answer);
      if (status >= 500 || (status === 422 && doneAt - answer.at >= LINE_GAP_MS)) call.stuck = true;
    };
  }

  answered(id: string): void {
    const call = this.#calls.get(id);
    if (call) Object.assign(call, { quietMs: 0, stuck: false });
  }

  dropped(id: string, now: number): { seen: boolean; quietMs: number } {
    if (!this.knows(id)) return { seen: false, quietMs: 0 };
    const { quietMs, stuck, open } = this.heard(id, now);
    const waiting = [...open].some(({ at }) => now - at >= LINE_GAP_MS);
    return { seen: quietMs >= LINE_GAP_MS || stuck || waiting, quietMs };
  }
}
