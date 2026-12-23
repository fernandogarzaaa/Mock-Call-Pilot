import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Storage } from "../types/index.ts";
import { ConfigError, PreconditionFailed } from "../types/index.ts";
import type { InterviewDefinition } from "./definition.ts";
import { definitionRevision, parseDefinition } from "./definition.ts";

/**
 * Stored client definitions: the phase 2 home for real client workspaces (D17, D19).
 * A generated definition lands in storage as a draft under definitions/<id>.json with
 * its candidate access code hashed, the material it was generated from, and a status.
 * Only an explicit admin activation makes its candidate link work. Repo definitions
 * (the demo) merge underneath: a stored definition with the same id wins, so a client
 * can take over an id without a deploy. Client data lives here and in sessions, never
 * in the public repo.
 */

export type DefinitionStatus = "draft" | "active";

export interface StoredDefinition {
  definition: InterviewDefinition;
  status: DefinitionStatus;
  /** SHA-256 hex of the candidate access code. The code itself is shown once, at ingest. */
  accessCodeHash: string;
  /** Client material the definition was generated from. Admin-only, for review. */
  sourceMaterial: string;
  createdAt: string;
  updatedAt: string;
}

/** A stored record that failed validation, surfaced on the dashboard instead of hidden. */
export interface DraftReview {
  problems: string[];
  openQuestions: string[];
  refusedScript?: unknown;
}

export interface BrokenDefinition {
  id: string;
  problems: string[];
}

const recordSchema = z.strictObject({
  definition: z.unknown(),
  status: z.enum(["draft", "active"]),
  accessCodeHash: z.string().regex(/^(?:[0-9a-f]{64}|[0-9a-f]{32}:[0-9a-f]{128})$/),
  sourceMaterial: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const keyFor = (id: string) => `definitions/${id}.json`;
const reviewKeyFor = (id: string) => `definitions/${id}/review.json`;
const ID_FROM_KEY = /^definitions\/([a-z0-9]+(?:-[a-z0-9]+)*)\.json$/;

export function hashAccessCode(code: string): string {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(code, salt, 64).toString("hex")}`;
}

/** Constant-time check of a candidate code against its stored hash. */
export function accessCodeMatchesHash(hash: string, given: unknown): boolean {
  if (typeof given !== "string" || given === "") return false;
  if (hash.includes(":")) {
    const [salt, digest] = hash.split(":");
    const expected = Buffer.from(digest ?? "", "hex");
    const actual = scryptSync(given, salt ?? "", 64);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }
  const expected = Buffer.from(hash, "hex");
  const actual = createHash("sha256").update(given).digest();
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export class DefinitionStore {
  readonly #storage: Storage;
  readonly #now: () => Date;

  constructor(storage: Storage, now: () => Date = () => new Date()) {
    this.#storage = storage;
    this.#now = now;
  }

  async list(): Promise<{ records: StoredDefinition[]; broken: BrokenDefinition[] }> {
    const keys = await this.#storage.list("definitions/");
    const records: StoredDefinition[] = [];
    const broken: BrokenDefinition[] = [];
    for (const key of keys) {
      const id = ID_FROM_KEY.exec(key)?.[1];
      if (id === undefined) continue;
      const loaded = await this.#storage.getJson<unknown>(key);
      if (!loaded) continue;
      const parsed = this.#parse(id, loaded.value);
      if ("problems" in parsed) broken.push(parsed);
      else records.push(parsed);
    }
    records.sort((a, b) => a.definition.id.localeCompare(b.definition.id));
    return { records, broken };
  }

  async get(id: string): Promise<StoredDefinition | null> {
    if (!ID_FROM_KEY.test(keyFor(id))) return null;
    const loaded = await this.#storage.getJson<unknown>(keyFor(id));
    if (!loaded) return null;
    const parsed = this.#parse(id, loaded.value);
    return "problems" in parsed ? null : parsed;
  }

  /** Saves a generated definition as a draft. Refuses to overwrite an existing id. */
  async saveDraft(
    definition: InterviewDefinition,
    accessCode: string,
    sourceMaterial: string,
  ): Promise<StoredDefinition> {
    const at = this.#now().toISOString();
    const record: StoredDefinition = {
      definition,
      status: "draft",
      accessCodeHash: hashAccessCode(accessCode),
      sourceMaterial,
      createdAt: at,
      updatedAt: at,
    };
    try {
      await this.#storage.putJson(keyFor(definition.id), record, "0");
    } catch (error) {
      if (error instanceof PreconditionFailed) {
        throw new ConfigError([`${definition.id}: a definition with this id already exists`]);
      }
      throw error;
    }
    return record;
  }

  /** The human gate: only an activated definition answers candidate links. */
  async setStatus(id: string, status: DefinitionStatus): Promise<StoredDefinition | null> {
    return this.#change(id, (record) => ({ ...record, status }));
  }

  async replace(
    definition: InterviewDefinition,
    accessCode?: string,
  ): Promise<StoredDefinition | null> {
    const newCode = accessCode ? { accessCodeHash: hashAccessCode(accessCode) } : {};
    let changed = false;
    const replaced = await this.#change(definition.id, async (record) => {
      changed = definitionRevision(record.definition) !== definitionRevision(definition);
      const at = this.#now().toISOString().replace(/[:.]/g, "-");
      await this.#storage.putJson(`definitions/${definition.id}/before-${at}.json`, record, "0");
      return { ...record, definition, ...newCode };
    });
    if (replaced && changed) await this.#fixed(definition.id);
    return replaced;
  }

  async saveReview(id: string, review: DraftReview): Promise<void> {
    await this.#storage.putJson(reviewKeyFor(id), review, "0");
  }

  async review(id: string): Promise<DraftReview | null> {
    return (await this.#storage.getJson<DraftReview>(reviewKeyFor(id)))?.value ?? null;
  }

  async #fixed(id: string): Promise<void> {
    const loaded = await this.#storage.getJson<DraftReview>(reviewKeyFor(id));
    if (!loaded || (loaded.value.problems.length === 0 && !loaded.value.refusedScript)) return;
    const { openQuestions } = loaded.value;
    await this.#storage.putJson(
      reviewKeyFor(id),
      { problems: [], openQuestions },
      loaded.generation,
    );
  }

  async #change(
    id: string,
    change: (record: StoredDefinition) => StoredDefinition | Promise<StoredDefinition>,
  ): Promise<StoredDefinition | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const loaded = await this.#storage.getJson<unknown>(keyFor(id));
      if (!loaded) return null;
      const parsed = this.#parse(id, loaded.value);
      if ("problems" in parsed) return null;
      const record: StoredDefinition = {
        ...(await change(parsed)),
        updatedAt: this.#now().toISOString(),
      };
      try {
        await this.#storage.putJson(keyFor(id), record, loaded.generation);
        return record;
      } catch (error) {
        if (!(error instanceof PreconditionFailed)) throw error;
      }
    }
    return null;
  }

  #parse(id: string, raw: unknown): StoredDefinition | BrokenDefinition {
    const record = recordSchema.safeParse(raw);
    if (!record.success) {
      return {
        id,
        problems: record.error.issues.map(
          (issue) => `${id}: stored record ${issue.path.join(".") || "(root)"} ${issue.message}`,
        ),
      };
    }
    try {
      const raw = record.data.definition;
      const withoutId =
        typeof raw === "object" && raw !== null && !Array.isArray(raw)
          ? Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "id"))
          : raw;
      const definition = parseDefinition(id, withoutId);
      return { ...record.data, definition };
    } catch (error) {
      if (error instanceof ConfigError) return { id, problems: error.problems };
      throw error;
    }
  }
}

export interface ResolvedDefinition {
  definition: InterviewDefinition;
  /** Present for stored definitions. Absent means the shared ACCESS_CODE gates the link. */
  accessCodeHash?: string;
}

const REGISTRY_TTL_MS = 30_000;
const REGISTRY_STALE_MS = 5 * 60_000;

/**
 * Repo definitions merged with activated stored definitions, cached briefly so a call
 * turn does not list storage every time. Writes through the admin routes invalidate.
 */
export class DefinitionRegistry {
  readonly #repo: Map<string, InterviewDefinition>;
  readonly #store: DefinitionStore | null;
  readonly #now: () => number;
  readonly #opened = new Set<string>();
  #cache: { at: number; active: Map<string, ResolvedDefinition> } | null = null;
  #loading: Promise<Map<string, ResolvedDefinition>> | null = null;
  #edits = 0;

  constructor(
    repo: Map<string, InterviewDefinition>,
    store: DefinitionStore | null,
    now: () => number = Date.now,
  ) {
    this.#repo = repo;
    this.#store = store;
    this.#now = now;
  }

  edited(record: StoredDefinition): void {
    this.#edits += 1;
    if (!this.#cache) return;
    const { id } = record.definition;
    const active = new Map(this.#cache.active);
    const shipped = this.#repo.get(id);
    if (record.status === "active") active.set(id, resolve(record));
    else if (shipped) active.set(id, { definition: shipped });
    else active.delete(id);
    this.#cache = { ...this.#cache, active };
  }

  async active(): Promise<Map<string, ResolvedDefinition>> {
    const cache = this.#cache;
    if (!cache) return this.#refresh();
    const age = this.#now() - cache.at;
    if (age < REGISTRY_TTL_MS) return cache.active;
    const fresh = this.#refresh().catch((error: unknown) => {
      console.warn(JSON.stringify({ event: "definitions_stale", detail: String(error) }));
      return cache.active;
    });
    return age < REGISTRY_STALE_MS ? cache.active : fresh;
  }

  #refresh(): Promise<Map<string, ResolvedDefinition>> {
    this.#loading ??= this.#load().finally(() => {
      this.#loading = null;
    });
    return this.#loading;
  }

  async #load(): Promise<Map<string, ResolvedDefinition>> {
    for (;;) {
      const edits = this.#edits;
      const active = await this.#read();
      if (edits !== this.#edits) continue;
      this.#cache = { at: this.#now(), active };
      return active;
    }
  }

  async #read(): Promise<Map<string, ResolvedDefinition>> {
    const active = new Map<string, ResolvedDefinition>();
    for (const definition of this.#repo.values()) active.set(definition.id, { definition });
    if (this.#store) {
      const { records } = await this.#store.list();
      for (const record of records) {
        if (record.status !== "active") continue;
        active.set(record.definition.id, resolve(record));
      }
    }
    return active;
  }

  async get(id: string): Promise<ResolvedDefinition | null> {
    return (await this.active()).get(id) ?? null;
  }

  /** True when the code opens any active stored definition. Speech uses this: the page
   *  sends the link's code, and any live client code may speak approved lines. */
  codeOpens(hash: string, given: unknown): boolean {
    if (typeof given !== "string" || given === "" || given.length > 200) return false;
    if (this.#opened.has(openedKey(hash, given))) return true;
    if (!accessCodeMatchesHash(hash, given)) return false;
    if (this.#opened.size >= 1000) this.#opened.clear();
    this.#opened.add(openedKey(hash, given));
    return true;
  }

  async codeOpensAny(given: unknown): Promise<boolean> {
    if (typeof given !== "string") return false;
    const hashes = [...(await this.active()).values()].flatMap((resolved) =>
      resolved.accessCodeHash ? [resolved.accessCodeHash] : [],
    );
    return (
      hashes.some((hash) => this.#opened.has(openedKey(hash, given))) ||
      hashes.some((hash) => this.codeOpens(hash, given))
    );
  }
}

function resolve(record: StoredDefinition): ResolvedDefinition {
  return { definition: record.definition, accessCodeHash: record.accessCodeHash };
}

function openedKey(hash: string, given: string): string {
  return createHash("sha256").update(`${hash}\n${given}`).digest("hex");
}
