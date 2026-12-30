import type { Context } from "hono";

export function clientIp(c: Context, onRender = process.env.RENDER === "true"): string | null {
  if (onRender) {
    const edge = c.req.header("cf-connecting-ip")?.trim();
    if (edge) return edge;
  }
  const hops = (c.req.header("x-forwarded-for") ?? "")
    .split(",")
    .map((hop) => hop.trim())
    .filter(Boolean);
  return hops[hops.length - 1] ?? null;
}

const MAX_KEYS = 10_000;

export class WindowLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #hits = new Map<string, { count: number; resetAt: number }>();

  constructor(limit: number, windowMs: number) {
    this.#limit = limit;
    this.#windowMs = windowMs;
  }

  hit(key: string, now: number): boolean {
    const entry = this.#hits.get(key);
    if (!entry || entry.resetAt <= now) {
      if (this.#hits.size >= MAX_KEYS) this.#evict(now);
      this.#hits.set(key, { count: 1, resetAt: now + this.#windowMs });
      return this.#limit >= 1;
    }
    entry.count++;
    return entry.count <= this.#limit;
  }

  full(key: string, now: number): boolean {
    const entry = this.#hits.get(key);
    return entry !== undefined && entry.resetAt > now && entry.count >= this.#limit;
  }

  get size(): number {
    return this.#hits.size;
  }

  #evict(now: number): void {
    for (const [key, entry] of this.#hits) if (entry.resetAt <= now) this.#hits.delete(key);
    for (const key of this.#hits.keys()) {
      if (this.#hits.size < MAX_KEYS) break;
      this.#hits.delete(key);
    }
  }
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export type Budget =
  | "session"
  | "practice"
  | "turn"
  | "early"
  | "speech"
  | "upload"
  | "here"
  | "other";

export function budgetFor(path: string): Budget {
  if (path === "/api/sessions") return "session";
  if (path === "/api/practice") return "practice";
  if (path === "/api/speech") return "speech";
  if (path.startsWith("/api/uploads/")) return "upload";
  if (/^\/api\/s\/[\w-]{22}\/here$/.test(path)) return "here";
  if (path.endsWith("/early")) return "early";
  if (path === "/api/practice/turn" || path.endsWith("/turn")) return "turn";
  return "other";
}

export class RequestLimits {
  readonly #perClient: Record<Budget, WindowLimiter> = {
    session: new WindowLimiter(20, 10 * MINUTE),
    practice: new WindowLimiter(60, 10 * MINUTE),
    turn: new WindowLimiter(60, MINUTE),
    early: new WindowLimiter(240, MINUTE),
    speech: new WindowLimiter(600, MINUTE),
    upload: new WindowLimiter(300, MINUTE),
    // Each call checks in 30 times a minute, so this holds 40 calls behind one address.
    here: new WindowLimiter(1200, MINUTE),
    other: new WindowLimiter(120, MINUTE),
  };
  readonly #unknownClient = new WindowLimiter(600, MINUTE);
  readonly #practiceDay: WindowLimiter;
  readonly #headStartDay: WindowLimiter;
  readonly #wrongCodes = new WindowLimiter(15, 10 * MINUTE);
  readonly #wrongAdmin = new WindowLimiter(50, 10 * MINUTE);

  constructor(practiceTurnsPerDay = 5000) {
    this.#practiceDay = new WindowLimiter(practiceTurnsPerDay, DAY);
    this.#headStartDay = new WindowLimiter(2 * practiceTurnsPerDay, DAY);
  }

  allow(ip: string | null, path: string, now: number): boolean {
    const budget = budgetFor(path);
    if (ip === null) return this.#unknownClient.hit(budget, now);
    const call = /^\/api\/s\/([\w-]{22})\/turn$/.exec(path)?.[1];
    return this.#perClient[budget].hit(call ? `${ip} ${call}` : ip, now);
  }

  allowPracticeTurn(now: number): boolean {
    return this.#practiceDay.hit("all", now);
  }

  allowPracticeHeadStart(now: number): boolean {
    return !this.#practiceDay.full("all", now) && this.#headStartDay.hit("all", now);
  }

  codeLocked(ip: string | null, now: number): boolean {
    return ip !== null && this.#wrongCodes.full(ip, now);
  }

  adminLocked(ip: string | null, now: number): boolean {
    return this.codeLocked(ip, now) || this.#wrongAdmin.full("all", now);
  }

  wrongCode(ip: string | null, now: number): void {
    if (ip !== null) this.#wrongCodes.hit(ip, now);
  }

  wrongAdminCode(ip: string | null, now: number): void {
    this.wrongCode(ip, now);
    this.#wrongAdmin.hit("all", now);
  }
}
