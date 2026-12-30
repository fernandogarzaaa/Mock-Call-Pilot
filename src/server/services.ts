import {
  appendAuditDurable,
  claimFinal,
  enqueueScoringDurable,
  pruneRetention,
  recoverScoringDurable,
  requeueScoringDurable,
  runScoringDurable,
} from "../harness/durable.ts";
import { callFacts } from "../interviewer/callFacts.ts";
import { definitionRevision, type InterviewDefinition } from "../interviewer/definition.ts";
import { repliesOnly } from "../interviewer/interject.ts";
import { mustRedo, needsPerson, usesUpFinal } from "../interviewer/rules.ts";
import type { ScoreCard, Scorer } from "../interviewer/score.ts";
import { attachEvidenceTimestamps } from "../interviewer/score.ts";
import type { DefinitionRegistry } from "../interviewer/store.ts";
import { PreconditionFailed, type SessionState, type Storage } from "../types/index.ts";

export const stateKey = (id: string) => `sessions/${id}/state.json`;
export const scoreCardKey = (id: string) => `sessions/${id}/scorecard.json`;
const snapshotKey = (id: string) => `sessions/${id}/definition.json`;

export const PILOT_SCOPE = "pilot";
export const scopeOf = (state: SessionState) => state.interview?.definitionId ?? PILOT_SCOPE;

const SNAPSHOT_CACHE = 500;

export class SessionDefinitions {
  readonly #storage: Storage;
  readonly #registry: DefinitionRegistry;
  readonly #cache = new Map<string, InterviewDefinition>();

  constructor(storage: Storage, registry: DefinitionRegistry) {
    this.#storage = storage;
    this.#registry = registry;
  }

  async pin(id: string, def: InterviewDefinition): Promise<void> {
    await this.#storage.putJson(snapshotKey(id), def, "0");
    this.#remember(id, def);
  }

  async for(state: SessionState): Promise<InterviewDefinition | null> {
    if (!state.interview) return null;
    const cached = this.#cache.get(state.id);
    if (cached) return cached;
    const pinned = await this.#storage.getJson<InterviewDefinition>(snapshotKey(state.id));
    const def =
      pinned?.value ?? (await this.#registry.get(state.interview.definitionId))?.definition ?? null;
    if (def) this.#remember(state.id, def);
    return def;
  }

  #remember(id: string, def: InterviewDefinition): void {
    if (this.#cache.size >= SNAPSHOT_CACHE) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
    this.#cache.set(id, def);
  }
}

export function shouldScore(state: SessionState): boolean {
  return (
    state.interview !== undefined &&
    state.endedAt !== undefined &&
    state.harnessComplete !== false &&
    !state.duplicateFinal &&
    !mustRedo(state) &&
    !needsPerson(state)
  );
}

export class ScoringWorker {
  readonly #storage: Storage;
  readonly #definitions: SessionDefinitions;
  readonly #scorer: Scorer;
  readonly #now: () => number;
  readonly #running = new Map<string, Promise<string>>();
  readonly #settled = new Set<string>();

  constructor(
    storage: Storage,
    definitions: SessionDefinitions,
    scorer: Scorer,
    now: () => number = Date.now,
  ) {
    this.#storage = storage;
    this.#definitions = definitions;
    this.#scorer = scorer;
    this.#now = now;
  }

  async submit(id: string): Promise<{ finished: Promise<string> }> {
    await enqueueScoringDurable(this.#storage, id, true, this.#now());
    return { finished: this.process(id) };
  }

  async again(id: string): Promise<{ finished: Promise<string> }> {
    await requeueScoringDurable(this.#storage, id, this.#now());
    return { finished: this.process(id) };
  }

  process(id: string): Promise<string> {
    const active = this.#running.get(id);
    if (active) return active;
    const run = runScoringDurable(this.#storage, id, () => this.#score(id), this.#now)
      .catch((error: unknown) => {
        console.warn(
          JSON.stringify({ event: "scoring_failed", session: id, detail: String(error) }),
        );
        return "failed";
      })
      .finally(() => this.#running.delete(id));
    this.#running.set(id, run);
    return run;
  }

  async adopt(): Promise<string[]> {
    const keys = new Set([
      ...(await this.#storage.list("sessions/")),
      ...(await this.#storage.list("reliability/scoring/")),
    ]);
    const adopted: string[] = [];
    for (const key of keys) {
      const id = /^sessions\/([^/]+)\/transcript\.json$/.exec(key)?.[1];
      if (!id || keys.has(scoreCardKey(id)) || keys.has(`reliability/scoring/${id}.json`)) continue;
      const state = (await this.#storage.getJson<SessionState>(stateKey(id)))?.value;
      if (!state || !shouldScore(state)) continue;
      await enqueueScoringDurable(this.#storage, id, true, 0);
      adopted.push(id);
    }
    return adopted;
  }

  async sweep(force = false): Promise<string[]> {
    const due = await recoverScoringDurable(this.#storage, this.#now(), force, this.#settled);
    for (const id of due) await this.process(id);
    return due;
  }

  async #score(id: string): Promise<void> {
    const state = (await this.#storage.getJson<SessionState>(stateKey(id)))?.value;
    if (!state) return;
    const def = await this.#definitions.for(state);
    if (!def) throw new Error("definition_missing");
    const existing = (await this.#storage.getJson<ScoreCard>(scoreCardKey(id)))?.value;
    if (existing?.status === "scored" && existing.definitionRevision === definitionRevision(def)) {
      return;
    }
    const card = attachEvidenceTimestamps(
      await this.#scorer.score(
        def,
        repliesOnly(
          def,
          state.turns.filter((turn) => !turn.silent),
        ),
        callFacts(def, state.interview),
      ),
      (state.manifest ?? []).map((entry) =>
        entry.speaker === "candidate"
          ? { ...entry, text: state.turns[entry.turnIndex]?.candidateText ?? entry.text }
          : entry,
      ),
    );
    const { model } = this.#scorer;
    await this.#save(id, {
      ...card,
      definitionRevision: definitionRevision(def),
      ...(model ? { scoredBy: model } : {}),
    });
    if (card.retryable) throw new Error(card.unavailableReason ?? "scoring_unavailable");
  }

  async #save(id: string, card: ScoreCard): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const current = await this.#storage.getJson<ScoreCard>(scoreCardKey(id));
      const { humanOverride, overrideHistory, status } = current?.value ?? {};
      if (status === "scored" && card.status !== "scored") return;
      const next = {
        ...card,
        ...(humanOverride ? { humanOverride } : {}),
        ...(overrideHistory ? { overrideHistory } : {}),
      };
      try {
        await this.#storage.putJson(scoreCardKey(id), next, current?.generation ?? "0");
        return;
      } catch (error) {
        if (!(error instanceof PreconditionFailed)) throw error;
      }
    }
    throw new Error("scorecard_conflict");
  }
}

export interface MaintenanceReport {
  at: string;
  scored: number;
  deleted: number;
  claimed: number;
}

export class Maintenance {
  readonly #storage: Storage;
  readonly #worker: ScoringWorker;
  readonly #days: number;
  readonly #now: () => number;
  #pass: Promise<MaintenanceReport> | null = null;
  last: MaintenanceReport | null = null;
  lastError: string | null = null;

  constructor(storage: Storage, worker: ScoringWorker, days: number, now: () => number = Date.now) {
    this.#storage = storage;
    this.#worker = worker;
    this.#days = days;
    this.#now = now;
  }

  run(): Promise<MaintenanceReport> {
    this.#pass ??= this.#work().finally(() => {
      this.#pass = null;
    });
    return this.#pass;
  }

  async #work(): Promise<MaintenanceReport> {
    try {
      const deleted = await pruneRetention(this.#storage, this.#now(), this.#days);
      const claimed = await this.#claimPastFinals();
      await this.#worker.adopt();
      const scored = await this.#worker.sweep();
      if (deleted.length > 0) {
        await appendAuditDurable(
          this.#storage,
          {
            actor: "schedule",
            action: "retention_prune",
            sessionId: "",
            tenantId: "",
            detail: `${deleted.length} objects over ${this.#days} days`,
          },
          this.#now(),
        );
      }
      this.last = {
        at: new Date(this.#now()).toISOString(),
        scored: scored.length,
        deleted: deleted.length,
        claimed,
      };
      this.lastError = null;
      return this.last;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  async #claimPastFinals(): Promise<number> {
    const marker = await this.#storage.getJson("reliability/finals-backfilled.json");
    if (marker) return 0;
    let claimed = 0;
    for (const key of await this.#storage.list("sessions/")) {
      if (!key.endsWith("/state.json")) continue;
      const state = (await this.#storage.getJson<SessionState>(key))?.value;
      if (!state?.endedAt || !state.interview || !usesUpFinal(state)) continue;
      const at = Date.parse(state.endedAt);
      if (await claimFinal(this.#storage, scopeOf(state), state.name, state.id, at)) claimed++;
    }
    await this.#storage
      .putJson("reliability/finals-backfilled.json", { at: this.#now() }, "0")
      .catch(() => undefined);
    return claimed;
  }
}

export function startMaintenance(
  maintenance: Maintenance,
  worker: ScoringWorker,
  everyMs = 6 * 3_600_000,
  sweepMs = 120_000,
): () => void {
  const quietly = (work: () => Promise<unknown>, event: string) => {
    work().catch((error: unknown) => {
      console.warn(JSON.stringify({ event, detail: String(error) }));
    });
  };
  const full = () => quietly(() => maintenance.run(), "maintenance_failed");
  full();
  const daily = setInterval(full, everyMs);
  const often = setInterval(() => quietly(() => worker.sweep(), "scoring_sweep_failed"), sweepMs);
  daily.unref();
  often.unref();
  return () => {
    clearInterval(daily);
    clearInterval(often);
  };
}
