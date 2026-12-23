import type { InterviewDefinition } from "../interviewer/definition.ts";
import { GenerationUnavailable, type IngestInput } from "../interviewer/generate.ts";
import type { DefinitionStore, StoredDefinition } from "../interviewer/store.ts";
import type { AskAi } from "../scriptcall/ai.ts";
import { stillNeeded } from "../scriptcall/script.ts";
import { type SelfCheck, selfCheck } from "../scriptcall/selfcheck.ts";
import { definitionFromScript, readScript } from "../scriptcall/setup.ts";
import type { Storage } from "../types/index.ts";

const STALE_AFTER_MS = 15 * 60_000;
const checkKey = (id: string) => `definitions/${id}/self-check.json`;

export interface PreparedScript {
  definition: InterviewDefinition;
  answer: unknown;
}

export class ScriptSetup {
  readonly #ai: AskAi;
  readonly #storage: Storage;
  readonly #store: DefinitionStore;
  readonly #edited: (record: StoredDefinition) => void;
  readonly #now: () => Date;

  constructor(
    ai: AskAi,
    storage: Storage,
    store: DefinitionStore,
    edited: (record: StoredDefinition) => void,
    now: () => Date,
  ) {
    this.#ai = ai;
    this.#storage = storage;
    this.#store = store;
    this.#edited = edited;
    this.#now = now;
  }

  async prepare(input: IngestInput): Promise<PreparedScript> {
    let answer: unknown;
    try {
      answer = await readScript(this.#ai, input);
    } catch {
      throw new GenerationUnavailable("The AI could not read the script just now. Try again.");
    }
    return { definition: definitionFromScript(input, answer), answer };
  }

  async startCheck(
    input: IngestInput,
    prepared: PreparedScript,
  ): Promise<{ finished: Promise<void> }> {
    const { definition, answer } = prepared;
    if (!definition.script || stillNeeded(definition.script).length > 0) {
      return { finished: Promise.resolve() };
    }
    await this.#save(input.id, {
      status: "running",
      at: this.#now().toISOString(),
      ready: false,
      rounds: [],
    });
    return { finished: this.#check(input, answer) };
  }

  async status(id: string): Promise<SelfCheck | null> {
    const check = (await this.#storage.getJson<SelfCheck>(checkKey(id)))?.value ?? null;
    if (check?.status !== "running") return check;
    const age = this.#now().getTime() - Date.parse(check.at);
    return age < STALE_AFTER_MS
      ? check
      : { ...check, status: "failed", error: "It was interrupted before it finished." };
  }

  async #check(input: IngestInput, answer: unknown): Promise<void> {
    try {
      const { definition, check } = await selfCheck(this.#ai, input, answer, this.#now);
      const current = (await this.#store.get(input.id))?.definition;
      if (current?.script?.text !== input.material) return;
      if (check.rounds.some((round) => round.changed.length > 0)) {
        const saved = await this.#store.replace(definition);
        if (saved) this.#edited(saved);
      }
      await this.#save(input.id, check);
    } catch (error) {
      console.warn(
        JSON.stringify({ event: "self_check_failed", id: input.id, detail: String(error) }),
      );
      await this.#save(input.id, {
        status: "failed",
        at: this.#now().toISOString(),
        ready: false,
        rounds: [],
        error: "The practice callers could not finish. The setup itself is unchanged.",
      }).catch(() => undefined);
    }
  }

  async #save(id: string, check: SelfCheck): Promise<void> {
    const current = await this.#storage.getJson<SelfCheck>(checkKey(id));
    await this.#storage.putJson(checkKey(id), check, current?.generation ?? "0");
  }
}
