const KEPT_MS = 60 * 60_000;
const MAX_KEPT = 200;

interface Kept<T> {
  value: T;
  generation: string;
  at: number;
}

export class RecentCalls<T> {
  readonly #kept = new Map<string, Kept<T>>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  keep(id: string, value: T, generation: string): void {
    this.#kept.delete(id);
    this.#kept.set(id, { value, generation, at: this.#now() });
    for (const [key, { at }] of this.#kept) {
      if (this.#kept.size <= MAX_KEPT && this.#now() - at <= KEPT_MS) break;
      this.#kept.delete(key);
    }
  }

  get(id: string): Kept<T> | undefined {
    const kept = this.#kept.get(id);
    return kept && this.#now() - kept.at <= KEPT_MS ? kept : undefined;
  }

  drop(id: string): void {
    this.#kept.delete(id);
  }
}
