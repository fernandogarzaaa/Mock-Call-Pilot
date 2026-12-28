export const HEAD_STARTS_PER_TURN = 5;
const KEPT_MS = 60_000;
const MAX_HELD = 500;

interface Held<T> {
  turn: string;
  at: number;
  work: Promise<T | null>;
}

export class HeadStarts<T> {
  readonly #held = new Map<string, Held<T>>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  begin(turn: string, id: string, work: () => Promise<T>): boolean {
    this.#forget();
    const key = `${turn} ${id}`;
    const sameTurn = [...this.#held.values()].filter((held) => held.turn === turn).length;
    if (this.#held.has(key) || sameTurn >= HEAD_STARTS_PER_TURN || this.#held.size >= MAX_HELD) {
      return false;
    }
    this.#held.set(key, { turn, at: this.#now(), work: work().catch(() => null) });
    return true;
  }

  async take(turn: string, id: unknown): Promise<{ made: T; aheadMs: number } | null> {
    if (typeof id !== "string") return null;
    const held = this.#held.get(`${turn} ${id}`);
    if (!held) return null;
    const aheadMs = this.#now() - held.at;
    const made = await held.work;
    return made === null ? null : { made, aheadMs };
  }

  #forget(): void {
    const now = this.#now();
    for (const [key, held] of this.#held) if (now - held.at > KEPT_MS) this.#held.delete(key);
  }
}
