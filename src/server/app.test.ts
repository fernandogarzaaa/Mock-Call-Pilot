import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakePicker } from "../picker/fake.ts";
import { FIXTURE_START, fixtureScript } from "../script/fixture.ts";
import { FsStorage } from "../storage/fs.ts";
import { FakeTranscriber } from "../stt/fake.ts";
import { FakeSynthesizer } from "../tts/fake.ts";
import type {
  LinePicker,
  PickInput,
  PickResult,
  ResolvedConfig,
  ScriptConfig,
  SessionState,
  Storage,
  Synthesizer,
  Transcriber,
  Transcript,
} from "../types/index.ts";
import {
  PickerError,
  PreconditionFailed,
  SynthesizeError,
  TranscribeError,
} from "../types/index.ts";
import { buildApp } from "./app.ts";
import { DEMO_BANNER } from "./views.ts";

const CODE = "open-sesame";
const ADMIN = "admin-secret";
const MINUTE = 60_000;
const MEGABYTE = 1024 * 1024;
const WALK = ["who is this", "tell me more", "we run trucks", "sounds fine", "see the invite"];
const WALK_REPLIES = [
  "FIXTURE d1.okay",
  "FIXTURE d2.next",
  "FIXTURE fc.count: FixtureCo runs 12 trucks",
  "FIXTURE d3.agree",
  "FIXTURE d4.seeinvite",
];

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A Storage that is not an FsStorage, so it has no verify/read for /files. */
function delegate(fs: FsStorage, overrides: Partial<Storage> = {}): Storage {
  return {
    put: (key, bytes, mime) => fs.put(key, bytes, mime),
    getJson: <T>(key: string) => fs.getJson<T>(key),
    putJson: (key, value, generation) => fs.putJson(key, value, generation),
    readUrl: (key, ttl) => fs.readUrl(key, ttl),
    list: (prefix) => fs.list(prefix),
    ...overrides,
  };
}

/** Loses the next `failures` writes to state.json, as if another instance had written first. */
function flakyStorage(fs: FsStorage, flaky: { failures: number }): Storage {
  return delegate(fs, {
    putJson: async (key, value, generation) => {
      if (key.endsWith("state.json") && flaky.failures > 0) {
        flaky.failures--;
        throw new PreconditionFailed("injected");
      }
      return fs.putJson(key, value, generation);
    },
  });
}

interface Options {
  script?: ScriptConfig;
  picker?: LinePicker;
  transcriber?: Transcriber;
  synthesizer?: Synthesizer;
  config?: Partial<ResolvedConfig>;
  wrapStorage?: (fs: FsStorage) => Storage;
}

async function harness(options: Options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "mock-call-server-"));
  dirs.push(dir);
  const clock = { ms: FIXTURE_START };
  const script = options.script ?? fixtureScript;
  const config: ResolvedConfig = {
    mode: "demo",
    script,
    maxCallMinutes: 30,
    maxCallMinutesIsDemo: false,
    noticeText: "NOTICE text",
    clientDetails: "CLIENT details",
    taskInstructions: "TASK instructions",
    accessCode: CODE,
    ...options.config,
  };
  const fs = new FsStorage(dir, "test-secret", () => clock.ms);
  const storage = options.wrapStorage ? options.wrapStorage(fs) : fs;
  const app = buildApp({
    config,
    storage,
    transcriber: options.transcriber ?? new FakeTranscriber(),
    synthesizer: options.synthesizer ?? new FakeSynthesizer(),
    picker: options.picker ?? new FakePicker(script),
    speechSecret: "test-speech-secret",
    now: () => new Date(clock.ms),
    adminCode: ADMIN,
  });
  return { app, storage, clock };
}
type Harness = Awaited<ReturnType<typeof harness>>;

interface TurnBody {
  text: string;
  ended: boolean;
  endReason?: string;
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

function createSession(h: Harness, body: unknown): Response | Promise<Response> {
  return h.app.request("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function start(h: Harness, name = "Ada Candidate"): Promise<string> {
  const res = await createSession(h, { code: CODE, name });
  expect(res.status).toBe(201);
  return (await json<{ id: string }>(res)).id;
}

function turnForm(text: string, index: number, clientMs = 1000): FormData {
  const form = new FormData();
  form.append("audio", new Blob([text], { type: "audio/webm" }), "turn.webm");
  form.append("mime", "audio/webm");
  form.append("turnIndex", String(index));
  form.append("clientMs", String(clientMs));
  return form;
}

function postTurn(
  h: Harness,
  id: string,
  text: string,
  index: number,
): Response | Promise<Response> {
  return h.app.request(`/api/s/${id}/turn`, { method: "POST", body: turnForm(text, index) });
}

function endForm(reason: string, audio: string, mime: string): FormData {
  const form = new FormData();
  form.append("audio", new Blob([audio], { type: mime }), "call.bin");
  form.append("mime", mime);
  form.append("reason", reason);
  return form;
}

function postEnd(
  h: Harness,
  id: string,
  reason = "candidate_ended",
  audio = "AUDIO-ONE",
  mime = "audio/webm",
  headers: Record<string, string> = {},
): Response | Promise<Response> {
  return h.app.request(`/api/s/${id}/end`, {
    method: "POST",
    body: endForm(reason, audio, mime),
    headers,
  });
}

async function getState(h: Harness, id: string): Promise<SessionState> {
  const loaded = await h.storage.getJson<SessionState>(`sessions/${id}/state.json`);
  if (!loaded) throw new Error(`no state for ${id}`);
  return loaded.value;
}

async function getTranscript(h: Harness, id: string): Promise<Transcript> {
  return json<Transcript>(await h.app.request(`/r/${id}/transcript.json`));
}

async function pageText(h: Harness, path: string): Promise<string> {
  return (await h.app.request(path)).text();
}

/** The page as staff see it. Without a sign-in the page is the client's: recording and words. */
async function staffText(h: Harness, path: string): Promise<string> {
  const login = await h.app.request("/admin/login", {
    method: "POST",
    body: new URLSearchParams({ adminCode: ADMIN }),
  });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  return (await h.app.request(path, { headers: { cookie } })).text();
}

async function walkToBooked(h: Harness, id: string): Promise<TurnBody[]> {
  const bodies: TurnBody[] = [];
  for (const [index, text] of WALK.entries()) {
    bodies.push(await json<TurnBody>(await postTurn(h, id, text, index)));
  }
  return bodies;
}

async function audioText(h: Harness, id: string): Promise<string> {
  const redirect = await h.app.request(`/r/${id}/audio`);
  expect(redirect.status).toBe(302);
  const file = await h.app.request(redirect.headers.get("location") ?? "");
  expect(file.status).toBe(200);
  return file.text();
}

class CountingPicker implements LinePicker {
  calls = 0;
  readonly #inner: LinePicker;

  constructor(inner: LinePicker) {
    this.#inner = inner;
  }

  async pick(input: PickInput): Promise<PickResult> {
    this.calls++;
    return this.#inner.pick(input);
  }
}

/** Holds every pick until `parties` calls are waiting, so concurrent requests truly overlap. */
function gatedPicker(inner: LinePicker, parties: number): LinePicker {
  let arrived = 0;
  let release: () => void = () => undefined;
  const open = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    async pick(input) {
      arrived++;
      if (arrived >= parties) release();
      await open;
      return inner.pick(input);
    },
  };
}

function sequencePicker(ids: string[]): LinePicker {
  let next = 0;
  return {
    async pick() {
      const lineId = ids[next] ?? "d4.seeinvite";
      next++;
      return { lineId };
    },
  };
}

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) | 0;
    return (state >>> 0) / 4294967296;
  };
}

describe("a full call", () => {
  it("runs to booked and the recording page shows every turn", async () => {
    const h = await harness();
    const id = await start(h);
    const bodies = await walkToBooked(h, id);

    expect(bodies.map((body) => body.text)).toEqual(WALK_REPLIES);
    expect(bodies[0]).toEqual({ text: "FIXTURE d1.okay", ended: false });
    expect(bodies[4]).toEqual({ text: "FIXTURE d4.seeinvite", ended: true, endReason: "booked" });

    const end = await postEnd(h, id);
    expect(end.status).toBe(200);
    expect(await json<{ url: string }>(end)).toEqual({ url: `http://localhost/r/${id}` });

    const page = await h.app.request(`/r/${id}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    for (const text of [...WALK, ...WALK_REPLIES]) expect(html).toContain(text);
    expect(html).toContain("Ada Candidate");
    expect(html).not.toContain("booked");
    expect(await staffText(h, `/r/${id}`)).toContain("booked");
    expect(html).toContain(`<audio controls src="/r/${id}/audio">`);
    expect(html).not.toContain("<form");

    const transcript = await getTranscript(h, id);
    expect(transcript).toMatchObject({ id, name: "Ada Candidate", endReason: "booked" });
    expect(transcript.startedAt).toBe(new Date(FIXTURE_START).toISOString());
    expect(transcript.endedAt).toBe(new Date(FIXTURE_START).toISOString());
    expect(transcript.turns.map((turn) => turn.candidateText)).toEqual(WALK);
  });

  it("keeps the booked reason when the page also reports candidate_ended", async () => {
    const h = await harness();
    const id = await start(h);
    await walkToBooked(h, id);
    await postEnd(h, id, "candidate_ended");
    expect((await getTranscript(h, id)).endReason).toBe("booked");
  });
});

describe("starting a session", () => {
  it("answers 403 to a wrong or missing access code", async () => {
    const h = await harness();
    expect((await h.app.request("/call?code=wrong")).status).toBe(403);
    expect((await h.app.request("/call")).status).toBe(403);
    expect((await createSession(h, { code: "wrong", name: "Ada" })).status).toBe(403);
    expect((await createSession(h, { name: "Ada" })).status).toBe(403);
    expect((await createSession(h, { code: 5, name: "Ada" })).status).toBe(403);
    expect((await h.app.request(`/call?code=${CODE}`)).status).toBe(200);
  });

  it("answers 403 when the body is not JSON", async () => {
    const h = await harness();
    const res = await h.app.request("/api/sessions", { method: "POST", body: "not json" });
    expect(res.status).toBe(403);
  });

  it("accepts names of 1 to 80 characters after trimming and rejects the rest", async () => {
    const h = await harness();
    const rejected = ["", "   ", "x".repeat(81), `  ${"x".repeat(81)}`, 7, null];
    for (const name of rejected) {
      expect((await createSession(h, { code: CODE, name })).status).toBe(422);
    }
    expect((await createSession(h, { code: CODE, name: "x" })).status).toBe(201);
    expect((await createSession(h, { code: CODE, name: "x".repeat(80) })).status).toBe(201);

    const res = await createSession(h, { code: CODE, name: "  Ada  " });
    const created = await json<{ id: string; maxCallMinutes: number }>(res);
    expect(created.maxCallMinutes).toBe(30);
    expect((await getState(h, created.id)).name).toBe("Ada");
  });

  it("creates an unguessable 22-character id and a fresh state", async () => {
    const h = await harness();
    const id = await start(h);
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await getState(h, id)).toEqual({
      id,
      name: "Ada Candidate",
      stage: "d1_attention",
      usedObjections: [],
      turns: [],
      startedAt: new Date(FIXTURE_START).toISOString(),
    });
  });
});

describe("the opening greeting", () => {
  it("opens a final call with the prospect's Hello before the candidate speaks", async () => {
    const { readFileSync } = await import("node:fs");
    const seed = JSON.parse(
      readFileSync(new URL("../../config/script.json", import.meta.url), "utf8"),
    ) as ScriptConfig;
    const h = await harness({ script: seed });
    const res = await createSession(h, { code: CODE, name: "Ada" });
    expect(res.status).toBe(201);
    const created = await json<{ id: string; openingText: string | null }>(res);
    expect(created.openingText).toBe("Hello?");
    const state = await getState(h, created.id);
    expect(state.turns).toEqual([
      {
        index: 0,
        clientMs: 0,
        candidateText: "",
        prospect: { lineId: "d1.hello", text: "Hello?" },
      },
    ]);
    // The candidate's first turn is index 1, not 0: turn 0 is the opening.
    const first = await json<TurnBody>(await postTurn(h, created.id, "Hi, is this John?", 1));
    expect(first.text).toBe("Yeah, speaking. Who's calling?");
    expect(first.ended).toBe(false);
  });

  it("opens a practice call with the prospect's Hello in the state", async () => {
    const { readFileSync } = await import("node:fs");
    const seed = JSON.parse(
      readFileSync(new URL("../../config/script.json", import.meta.url), "utf8"),
    ) as ScriptConfig;
    const h = await harness({ script: seed });
    const res = await h.app.request("/api/practice", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: CODE }),
    });
    expect(res.status).toBe(201);
    const body = await json<{
      state: { turns: { index: number; prospect: { lineId: string; text: string } }[] };
      openingText: string | null;
    }>(res);
    expect(body.openingText).toBe("Hello?");
    expect(body.state.turns).toEqual([
      {
        index: 0,
        clientMs: 0,
        candidateText: "",
        prospect: { lineId: "d1.hello", text: "Hello?" },
      },
    ]);
  });
});

describe("the call page", () => {
  it("embeds a config block with exactly the listed keys and no caller replies", async () => {
    const h = await harness();
    const html = await pageText(h, `/call?code=${CODE}`);
    const match = /<script type="application\/json" id="cfg">(.*?)<\/script>/s.exec(html);
    expect(JSON.parse(match?.[1] ?? "null")).toEqual({
      mode: "demo",
      kind: "mock-call",
      interviewerName: "FixtureFirst",
      clientDetails: "CLIENT details",
      taskInstructions: "TASK instructions",
      noticeText: "NOTICE text",
      maxCallMinutes: 30,
      maxCallMinutesIsDemo: false,
      voiceHarness: false,
    });
    expect(html).toContain('<main id="app"></main>');
    expect(html).toContain('<script type="module" src="/static/call.js"></script>');
    expect(html).toContain('href="/static/call.css"');
    for (const objection of fixtureScript.objections) {
      expect(html).not.toContain(objection.callerReply);
    }
  });

  it("cannot be broken out of by a hostile config text", async () => {
    const hostile = "</script><img src=x onerror=alert(1)>";
    const h = await harness({ config: { taskInstructions: hostile } });
    const html = await pageText(h, `/call?code=${CODE}`);
    expect(html).not.toContain("</script><img");
    const match = /<script type="application\/json" id="cfg">(.*?)<\/script>/s.exec(html);
    expect(JSON.parse(match?.[1] ?? "null").taskInstructions).toBe(hostile);
  });

  it("serves the static files and 404s on a missing one", async () => {
    const h = await harness();
    expect((await h.app.request("/static/call.js")).status).toBe(200);
    expect((await h.app.request("/static/call.css")).status).toBe(200);
    expect((await h.app.request("/static/missing-file.js")).status).toBe(404);
  });

  it("answers /healthz", async () => {
    const h = await harness();
    const res = await h.app.request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });
});

describe("the demo banner", () => {
  it("is on every page in demo mode and on none in live mode", async () => {
    for (const mode of ["demo", "live"] as const) {
      const h = await harness({ config: { mode } });
      const finished = await start(h);
      await postEnd(h, finished);
      const open = await start(h);
      const pages = [
        `/call?code=${CODE}`,
        "/call?code=wrong",
        `/r/${finished}`,
        `/r/${open}`,
        "/r/short",
        "/nothing-here",
      ];
      for (const path of pages) {
        const html = await pageText(h, path);
        expect(html.includes(DEMO_BANNER), `${mode} ${path}`).toBe(mode === "demo");
      }
    }
  });
});

describe("turns", () => {
  it("answers 409 ended for a new turn after the call ended", async () => {
    const h = await harness();
    const id = await start(h);
    await walkToBooked(h, id);
    const res = await postTurn(h, id, "hello again", 5);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "ended" });
  });

  it("answers 409 gap when the index skips ahead, then takes the right index", async () => {
    const h = await harness();
    const id = await start(h);
    const gap = await postTurn(h, id, "hello", 1);
    expect(gap.status).toBe(409);
    expect(await gap.json()).toEqual({ error: "gap" });
    expect((await postTurn(h, id, "hello", 0)).status).toBe(200);
  });

  it("answers 404 for an unknown session and 422 for a malformed turn", async () => {
    const h = await harness();
    expect((await postTurn(h, "A".repeat(22), "hello", 0)).status).toBe(404);

    const id = await start(h);
    const send = (mutate: (form: FormData) => void) => {
      const form = turnForm("hello", 0);
      mutate(form);
      return h.app.request(`/api/s/${id}/turn`, { method: "POST", body: form });
    };
    expect((await send((f) => f.delete("audio"))).status).toBe(422);
    expect((await send((f) => f.set("audio", "not a file"))).status).toBe(422);
    expect((await send((f) => f.delete("turnIndex"))).status).toBe(422);
    expect((await send((f) => f.set("turnIndex", "-1"))).status).toBe(422);
    expect((await send((f) => f.set("turnIndex", "1.5"))).status).toBe(422);
    expect((await send((f) => f.delete("clientMs"))).status).toBe(422);
    expect((await send((f) => f.set("clientMs", "soon"))).status).toBe(422);
    expect((await send(() => undefined)).status).toBe(200);
  });

  it("returns the stored result for a replayed index without picking again", async () => {
    const picker = new CountingPicker(new FakePicker(fixtureScript));
    const h = await harness({ picker });
    const id = await start(h);
    const first = await json<TurnBody>(await postTurn(h, id, "who is this", 0));
    const again = await json<TurnBody>(await postTurn(h, id, "other words entirely", 0));
    expect(again).toEqual(first);
    expect(picker.calls).toBe(1);
    const state = await getState(h, id);
    expect(state.turns).toHaveLength(1);
    expect(state.turns[0]?.candidateText).toBe("who is this");
  });

  it("replays the turn that ended the call, with its end reason", async () => {
    const picker = new CountingPicker(new FakePicker(fixtureScript));
    const h = await harness({ picker });
    const id = await start(h);
    await walkToBooked(h, id);
    const replay = await postTurn(h, id, "see the invite", 4);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({
      text: "FIXTURE d4.seeinvite",
      ended: true,
      endReason: "booked",
    });
    const earlier = await json<TurnBody>(await postTurn(h, id, "who is this", 0));
    expect(earlier).toEqual({ text: "FIXTURE d1.okay", ended: false });
    expect(picker.calls).toBe(5);
  });

  it("stores one turn and answers two concurrent identical turns alike", async () => {
    const picker = gatedPicker(new FakePicker(fixtureScript), 2);
    const h = await harness({ picker });
    const id = await start(h);
    const [a, b] = await Promise.all([
      postTurn(h, id, "who is this", 0),
      postTurn(h, id, "who is this", 0),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const bodyA = await json<TurnBody>(a);
    expect(bodyA).toEqual({ text: "FIXTURE d1.okay", ended: false });
    expect(await json<TurnBody>(b)).toEqual(bodyA);
    expect((await getState(h, id)).turns).toHaveLength(1);
  });

  it("lets one of two different turns racing for an index win and replays it", async () => {
    const picker = gatedPicker(new FakePicker(fixtureScript), 2);
    const h = await harness({ picker });
    const id = await start(h);
    const [a, b] = await Promise.all([
      postTurn(h, id, "first words", 0),
      postTurn(h, id, "second words", 0),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await json<TurnBody>(a)).toEqual(await json<TurnBody>(b));
    const turns = (await getState(h, id)).turns;
    expect(turns).toHaveLength(1);
    expect(["first words", "second words"]).toContain(turns[0]?.candidateText);
  });

  it("answers 409 conflict when the write is lost and no turn was stored", async () => {
    const flaky = { failures: 0 };
    const h = await harness({ wrapStorage: (fs) => flakyStorage(fs, flaky) });
    const id = await start(h);
    flaky.failures = 1;
    const res = await postTurn(h, id, "hello", 0);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "conflict" });
    expect((await getState(h, id)).turns).toHaveLength(0);
    expect((await postTurn(h, id, "hello", 0)).status).toBe(200);
  });

  it("answers 500 and keeps the details to itself when storage breaks", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const brokenReads = (fs: FsStorage): Storage => {
      return delegate(fs, {
        getJson: async () => {
          throw new Error("disk on fire");
        },
      });
    };
    const h = await harness({ wrapStorage: brokenReads });
    const id = await start(h);
    const res = await postTurn(h, id, "hello", 0);
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal" });
  });

  it("records a transcription failure as a fallback turn and keeps the call going", async () => {
    const transcriber: Transcriber = {
      async transcribe() {
        throw new TranscribeError("stt_timeout");
      },
    };
    const h = await harness({ transcriber });
    const id = await start(h);
    const body = await json<TurnBody>(await postTurn(h, id, "hello", 0));
    expect(body).toEqual({ text: "FIXTURE fallback", ended: false });
    const state = await getState(h, id);
    expect(state.stage).toBe("d1_attention");
    expect(state.turns[0]).toMatchObject({ candidateText: "", fallbackCause: "stt_timeout" });

    await postEnd(h, id);
    const html = await staffText(h, `/r/${id}`);
    expect(html).toContain('data-cause="stt_timeout"');
    expect(html).toContain("[not understood: stt_timeout]");
  });

  it("treats other transcriber failures as stt_error and blank speech as empty", async () => {
    const broken: Transcriber = {
      async transcribe() {
        throw new Error("vendor exploded");
      },
    };
    const h = await harness({ transcriber: broken });
    const id = await start(h);
    await postTurn(h, id, "hello", 0);
    expect((await getState(h, id)).turns[0]?.fallbackCause).toBe("stt_error");

    const blank = await harness();
    const blankId = await start(blank);
    const body = await json<TurnBody>(await postTurn(blank, blankId, "   ", 0));
    expect(body.text).toBe("FIXTURE fallback");
    expect((await getState(blank, blankId)).turns[0]?.fallbackCause).toBe("empty");
  });

  it("marks a picker failure on the page without calling the words not understood", async () => {
    const failing: LinePicker = {
      async pick() {
        throw new PickerError("picker_timeout");
      },
    };
    const h = await harness({ picker: failing });
    const id = await start(h);
    await postTurn(h, id, "can you hear me", 0);
    await postEnd(h, id);
    const html = await staffText(h, `/r/${id}`);
    expect(html).toContain('data-cause="picker_timeout"');
    expect(html).toContain("can you hear me");
    expect(html).not.toContain("not understood");
  });

  it("rejects a turn body over 2 MB with 413 and takes one of 1 MB", async () => {
    const h = await harness();
    const id = await start(h);
    const tooBig = await h.app.request(`/api/s/${id}/turn`, {
      method: "POST",
      body: turnForm("hello", 0),
      headers: { "content-length": String(2 * MEGABYTE + 1) },
    });
    expect(tooBig.status).toBe(413);
    expect(await tooBig.json()).toEqual({ error: "too_large" });

    const form = turnForm("hello", 0);
    form.set("audio", new Blob([new Uint8Array(MEGABYTE)], { type: "audio/webm" }), "turn.webm");
    const fits = await h.app.request(`/api/s/${id}/turn`, { method: "POST", body: form });
    expect(fits.status).toBe(200);
  });
});

describe("the time limit", () => {
  it("ends the call through /turn without a vendor call or a new turn", async () => {
    let transcribed = 0;
    const transcriber: Transcriber = {
      async transcribe(audio, mime) {
        transcribed++;
        return new FakeTranscriber().transcribe(audio, mime);
      },
    };
    const h = await harness({ transcriber, config: { maxCallMinutes: 1 } });
    const id = await start(h);
    h.clock.ms += MINUTE + 1;

    const res = await postTurn(h, id, "hello", 0);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "", ended: true, endReason: "limit_reached" });
    expect(transcribed).toBe(0);
    const state = await getState(h, id);
    expect(state.endReason).toBe("limit_reached");
    expect(state.turns).toHaveLength(0);

    expect((await postTurn(h, id, "hello", 0)).status).toBe(409);
    await postEnd(h, id);
    expect((await getTranscript(h, id)).endReason).toBe("limit_reached");
  });

  it("lets a turn through at exactly the limit", async () => {
    const h = await harness({ config: { maxCallMinutes: 1 } });
    const id = await start(h);
    h.clock.ms += MINUTE;
    const body = await json<TurnBody>(await postTurn(h, id, "hello", 0));
    expect(body).toEqual({ text: "FIXTURE d1.okay", ended: false });
  });

  it("decides limit_reached itself on /end whatever the page claims", async () => {
    const h = await harness({ config: { maxCallMinutes: 1 } });
    const id = await start(h);
    await postTurn(h, id, "hello", 0);
    h.clock.ms += MINUTE + 1;
    await postEnd(h, id, "candidate_ended");
    const transcript = await getTranscript(h, id);
    expect(transcript.endReason).toBe("limit_reached");
    expect(transcript.turns).toHaveLength(1);
    expect(transcript.endedAt).toBe(new Date(h.clock.ms).toISOString());
  });
});

describe("ending the call", () => {
  it("accepts candidate_ended and limit_reached from the page", async () => {
    for (const reason of ["candidate_ended", "limit_reached"]) {
      const h = await harness();
      const id = await start(h);
      expect((await postEnd(h, id, reason)).status).toBe(200);
      expect((await getTranscript(h, id)).endReason).toBe(reason);
      expect((await getState(h, id)).endReason).toBe(reason);
    }
  });

  it("refuses to let the page set booked or prospect_ended", async () => {
    const h = await harness();
    const id = await start(h);
    for (const reason of ["booked", "prospect_ended", "", "nonsense"]) {
      const res = await postEnd(h, id, reason);
      expect(res.status).toBe(422);
    }
    expect((await getState(h, id)).audio).toBeUndefined();
    expect(await pageText(h, `/r/${id}`)).toContain("Call in progress");
    expect((await postEnd(h, id, "candidate_ended")).status).toBe(200);
  });

  it("returns the same URL for a repeated /end and leaves the audio alone", async () => {
    const h = await harness();
    const id = await start(h);
    const firstRes = await postEnd(h, id, "candidate_ended", "AUDIO-ONE");
    const first = await json<{ url: string }>(firstRes);
    const again = await postEnd(h, id, "candidate_ended", "AUDIO-TWO", "audio/mp4");
    expect(again.status).toBe(200);
    expect(await json<{ url: string }>(again)).toEqual(first);
    expect(await audioText(h, id)).toBe("AUDIO-ONE");
    const redirect = await h.app.request(`/r/${id}/audio`);
    expect(redirect.headers.get("location")).toContain("/audio.webm?");
  });

  it("retries /end once after a lost write and gives up after a second one", async () => {
    const flaky = { failures: 0 };
    const h = await harness({ wrapStorage: (fs) => flakyStorage(fs, flaky) });
    const id = await start(h);

    flaky.failures = 2;
    const lost = await postEnd(h, id);
    expect(lost.status).toBe(409);
    expect(await lost.json()).toEqual({ error: "conflict" });
    expect((await getState(h, id)).audio).toBeUndefined();

    flaky.failures = 1;
    const won = await postEnd(h, id);
    expect(won.status).toBe(200);
    expect((await getState(h, id)).audio?.key).toBe(`sessions/${id}/audio.webm`);
    expect((await getTranscript(h, id)).endReason).toBe("candidate_ended");
  });

  it("names the audio file after the recorded MIME type", async () => {
    const cases = [
      ["audio/mp4", "audio.mp4"],
      ["audio/webm;codecs=opus", "audio.webm"],
      ["audio/ogg;codecs=opus", "audio.ogg"],
      ["AUDIO/WEBM", "audio.webm"],
    ];
    for (const [mime, file] of cases) {
      const h = await harness();
      const id = await start(h);
      expect((await postEnd(h, id, "candidate_ended", "bytes", mime)).status).toBe(200);
      const redirect = await h.app.request(`/r/${id}/audio`);
      expect(redirect.headers.get("location")).toContain(`/files/sessions/${id}/${file}?`);
      const stored = await h.app.request(redirect.headers.get("location") ?? "");
      expect(stored.headers.get("content-type")).toBe(mime.split(";")[0]?.toLowerCase());
    }
  });

  it("answers 422 for an unsupported MIME type or a missing audio part", async () => {
    const h = await harness();
    const id = await start(h);
    expect((await postEnd(h, id, "candidate_ended", "bytes", "audio/mpeg")).status).toBe(422);
    expect((await postEnd(h, id, "candidate_ended", "bytes", "")).status).toBe(422);
    expect((await postEnd(h, id, "candidate_ended", "bytes", "constructor")).status).toBe(422);
    const noAudio = new FormData();
    noAudio.append("mime", "audio/webm");
    noAudio.append("reason", "candidate_ended");
    const res = await h.app.request(`/api/s/${id}/end`, { method: "POST", body: noAudio });
    expect(res.status).toBe(422);
    expect((await getState(h, id)).audio).toBeUndefined();
  });

  it("rejects an /end body over 25 MB with 413", async () => {
    const h = await harness();
    const id = await start(h);
    const res = await postEnd(h, id, "candidate_ended", "bytes", "audio/webm", {
      "content-length": String(25 * MEGABYTE + 1),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "too_large" });
  });

  it("builds the link from X-Forwarded-Proto when it is http or https", async () => {
    const cases: [string | undefined, string][] = [
      ["https", "https"],
      ["https, http", "https"],
      ["http", "http"],
      ["ftp", "http"],
      [undefined, "http"],
    ];
    for (const [forwarded, scheme] of cases) {
      const h = await harness();
      const id = await start(h);
      const headers: Record<string, string> = {};
      if (forwarded !== undefined) headers["x-forwarded-proto"] = forwarded;
      const res = await postEnd(h, id, "candidate_ended", "bytes", "audio/webm", headers);
      expect(await json<{ url: string }>(res)).toEqual({ url: `${scheme}://localhost/r/${id}` });
    }
  });
});

describe("the recording page", () => {
  it("says the call is in progress before /end and hides audio and transcript", async () => {
    const h = await harness();
    const id = await start(h);
    await postTurn(h, id, "who is this", 0);
    const page = await h.app.request(`/r/${id}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Call in progress");
    expect(html).not.toContain("<audio");
    expect(html).not.toContain("who is this");
    expect((await h.app.request(`/r/${id}/audio`)).status).toBe(404);
    expect((await h.app.request(`/r/${id}/transcript.json`)).status).toBe(404);
  });

  it("redirects /audio to a fresh URL that lasts one hour", async () => {
    const h = await harness();
    const id = await start(h);
    await postEnd(h, id);
    const res = await h.app.request(`/r/${id}/audio`);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "", "http://localhost");
    expect(location.pathname).toBe(`/files/sessions/${id}/audio.webm`);
    const expected = Math.ceil(FIXTURE_START / 1000) + 3600;
    expect(location.searchParams.get("exp")).toBe(String(expected));

    h.clock.ms += 10 * MINUTE;
    const later = await h.app.request(`/r/${id}/audio`);
    const laterUrl = new URL(later.headers.get("location") ?? "", "http://localhost");
    expect(laterUrl.searchParams.get("exp")).toBe(String(expected + 600));
    const file = await h.app.request(laterUrl.pathname + laterUrl.search);
    expect(await file.text()).toBe("AUDIO-ONE");
  });

  it("carries a script that retries the audio once after an expired URL", async () => {
    const h = await harness();
    const id = await start(h);
    await postEnd(h, id);
    const html = await pageText(h, `/r/${id}`);
    expect(html).toContain('audio.addEventListener("error"');
    expect(html).toContain("audio.dataset.retried");
  });

  it("shows the approved reply on the page and never during the call", async () => {
    const script: ScriptConfig = {
      ...fixtureScript,
      objections: [
        ...fixtureScript.objections,
        {
          id: "obj.sendinfo",
          prospectLine: "TEST sendinfo PROSPECT-LINE",
          callerReply: "TEST sendinfo CALLER-REPLY",
          allowedStages: ["d2_lawsuit"],
          approved: true,
        },
      ],
    };
    const h = await harness({ script, picker: sequencePicker(["d1.okay", "obj.sendinfo"]) });
    const id = await start(h);
    const first = await postTurn(h, id, "who is this", 0);
    const second = await postTurn(h, id, "let me explain", 1);
    const shown = [await first.text(), await second.text()];
    expect(shown[1]).toContain("TEST sendinfo PROSPECT-LINE");
    for (const text of shown) expect(text).not.toContain("CALLER-REPLY");
    expect((await getState(h, id)).stage).toBe("d2_lawsuit");
    expect(await pageText(h, `/call?code=${CODE}`)).not.toContain("CALLER-REPLY");

    await postEnd(h, id);
    const html = await staffText(h, `/r/${id}`);
    expect(html).toContain("Approved reply (for reviewer)");
    expect(html).toContain("TEST sendinfo CALLER-REPLY");

    const plain = await harness();
    const plainId = await start(plain);
    await postTurn(plain, plainId, "who is this", 0);
    await postEnd(plain, plainId);
    expect(await pageText(plain, `/r/${plainId}`)).not.toContain("Approved reply");
  });

  it("escapes the candidate's name and words", async () => {
    const h = await harness();
    const id = await start(h, "<script>alert(1)</script>");
    await postTurn(h, id, "<b>bold</b>", 0);
    await postEnd(h, id);
    const html = await pageText(h, `/r/${id}`);
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<b>bold</b>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;b&gt;bold&lt;/b&gt;");
  });
});

describe("ids and routes", () => {
  it("answers 404, not a storage error, when a real id is prefixed with a path", async () => {
    const h = await harness();
    const id = await start(h);
    for (const prefix of ["../", "x/../", "sessions/../"]) {
      const encoded = encodeURIComponent(`${prefix}${id}`);
      for (const path of [`/r/${encoded}`, `/r/${encoded}/audio`]) {
        expect((await h.app.request(path)).status, path).toBe(404);
      }
    }
  });

  it("answers 404 for an id that is not 22 URL-safe characters", async () => {
    const h = await harness();
    const bad = [
      "short",
      "a".repeat(21),
      "a".repeat(23),
      `${"a".repeat(21)}!`,
      `${"a".repeat(21)}.`,
    ];
    for (const id of bad) {
      for (const path of [`/r/${id}`, `/r/${id}/audio`, `/r/${id}/transcript.json`]) {
        expect((await h.app.request(path)).status, path).toBe(404);
      }
      const turn = await postTurn(h, id, "x", 0);
      expect(turn.status).toBe(404);
      expect(await turn.json()).toEqual({ error: "not_found" });
      expect((await postEnd(h, id)).status).toBe(404);
    }
  });

  it("answers 404 for a well-formed id that was never started", async () => {
    const h = await harness();
    const id = "B".repeat(22);
    for (const path of [`/r/${id}`, `/r/${id}/audio`, `/r/${id}/transcript.json`]) {
      expect((await h.app.request(path)).status, path).toBe(404);
    }
    expect((await postEnd(h, id)).status).toBe(404);
  });
});

describe("serving files from fs storage", () => {
  async function ended() {
    const h = await harness();
    const id = await start(h);
    await postEnd(h, id, "candidate_ended", "0123456789");
    const redirect = await h.app.request(`/r/${id}/audio`);
    const location = new URL(redirect.headers.get("location") ?? "", "http://localhost");
    return { h, location, path: location.pathname + location.search };
  }

  it("serves a signed URL and refuses a tampered or expired one", async () => {
    const { h, location, path } = await ended();
    const exp = location.searchParams.get("exp") ?? "";
    const sig = location.searchParams.get("sig") ?? "";
    const good = await h.app.request(path);
    expect(good.status).toBe(200);
    expect(await good.text()).toBe("0123456789");

    const tampered = `${location.pathname}?exp=${exp}&sig=${sig.slice(1)}x`;
    expect((await h.app.request(tampered)).status).toBe(403);
    expect((await h.app.request(`${location.pathname}?exp=${exp}`)).status).toBe(403);
    expect((await h.app.request(location.pathname)).status).toBe(403);

    h.clock.ms += 3601 * 1000;
    expect((await h.app.request(path)).status).toBe(403);
  });

  it("answers byte ranges so the player can seek", async () => {
    const { h, path } = await ended();
    const range = async (value: string) => h.app.request(path, { headers: { range: value } });

    const middle = await range("bytes=2-5");
    expect(middle.status).toBe(206);
    expect(middle.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await middle.text()).toBe("2345");

    const open = await range("bytes=7-");
    expect(open.headers.get("content-range")).toBe("bytes 7-9/10");
    expect(await open.text()).toBe("789");

    const suffix = await range("bytes=-3");
    expect(suffix.headers.get("content-range")).toBe("bytes 7-9/10");
    expect(await suffix.text()).toBe("789");

    const clamped = await range("bytes=8-99");
    expect(clamped.headers.get("content-range")).toBe("bytes 8-9/10");

    const beyond = await range("bytes=10-12");
    expect(beyond.status).toBe(416);
    expect(beyond.headers.get("content-range")).toBe("bytes */10");
    expect((await range("bytes=-")).status).toBe(416);
    expect((await range("pages=1-2")).status).toBe(416);

    const whole = await h.app.request(path);
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    expect(whole.headers.get("content-type")).toBe("audio/webm");
  });

  it("does not serve /files when the storage cannot sign its own URLs", async () => {
    const h = await harness({ wrapStorage: (fs) => delegate(fs) });
    const id = await start(h);
    await postEnd(h, id);
    const redirect = await h.app.request(`/r/${id}/audio`);
    const res = await h.app.request(redirect.headers.get("location") ?? "");
    expect(res.status).toBe(404);
  });
});

describe("G1 at the HTTP boundary", () => {
  it("only ever shows approved text", { timeout: 30_000 }, async () => {
    const approved = new Set<string>([
      ...fixtureScript.lines.map((line) => line.text),
      ...fixtureScript.objections.map((objection) => objection.prospectLine),
      fixtureScript.fallbackLine.text,
    ]);
    const random = seeded(2026);
    const junk = ["", "nonsense", "FIXTURE d1.okay", "d4.seeinvite", "obj.pitchonly", "__proto__"];
    const chaos: LinePicker = {
      async pick(input) {
        const roll = random();
        if (roll < 0.2) throw new Error("boom");
        if (roll < 0.35) throw new PickerError("picker_timeout");
        if (roll < 0.6) return { lineId: junk[Math.floor(random() * junk.length)] ?? "" };
        const options = input.allowed;
        return { lineId: options[Math.floor(random() * options.length)]?.id ?? "" };
      },
    };

    const h = await harness({ picker: chaos });
    let fallbacks = 0;
    let lines = 0;
    for (let session = 0; session < 15; session++) {
      const id = await start(h);
      for (let index = 0; index < 60; index++) {
        const res = await postTurn(h, id, `words ${index}`, index);
        expect(res.status).toBe(200);
        const body = await json<TurnBody>(res);
        expect(approved.has(body.text), body.text).toBe(true);
        if (body.text === fixtureScript.fallbackLine.text) fallbacks++;
        else lines++;
        if (body.ended) break;
      }
    }
    expect(fallbacks).toBeGreaterThan(0);
    expect(lines).toBeGreaterThan(0);
  });
});

describe("concurrency", () => {
  it("keeps 20 simultaneous sessions apart: own markers, own audio, own link", async () => {
    const h = await harness();
    const SESSIONS = 20;
    const run = async (n: number) => {
      const id = await start(h, `Candidate ${n}`);
      const markers = [`marker-${n}-a`, `marker-${n}-b`, `marker-${n}-c`];
      for (const [index, marker] of markers.entries()) {
        const res = await postTurn(h, id, marker, index);
        expect(res.status).toBe(200);
      }
      const end = await postEnd(h, id, "candidate_ended", `audio-${n}`);
      expect(end.status).toBe(200);
      return { id, n, markers, url: (await json<{ url: string }>(end)).url };
    };
    const results = await Promise.all(Array.from({ length: SESSIONS }, (_, n) => run(n)));

    expect(new Set(results.map((result) => result.id)).size).toBe(SESSIONS);
    for (const { id, n, markers, url } of results) {
      expect(url).toBe(`http://localhost/r/${id}`);
      const transcript = await getTranscript(h, id);
      expect(transcript.id).toBe(id);
      expect(transcript.name).toBe(`Candidate ${n}`);
      expect(transcript.turns.map((turn) => turn.candidateText)).toEqual(markers);
      expect(transcript.turns.every((turn) => turn.fallbackCause === undefined)).toBe(true);
      expect(await audioText(h, id)).toBe(`audio-${n}`);
      const page = await pageText(h, `/r/${id}`);
      for (const marker of markers) expect(page).toContain(marker);
      for (const other of results.filter((result) => result.n !== n)) {
        for (const marker of other.markers) expect(page).not.toContain(`${marker}<`);
      }
    }
  });
});

describe("practice calls", () => {
  interface PracticeBody extends TurnBody {
    state: Record<string, unknown>;
  }

  /** Counts every storage write and read, so a test can prove practice never touches storage. */
  function watched(counts: { writes: number; reads: number }) {
    return (fs: FsStorage) =>
      delegate(fs, {
        put: async (key, bytes, mime) => {
          counts.writes++;
          return fs.put(key, bytes, mime);
        },
        putJson: async (key, value, generation) => {
          counts.writes++;
          return fs.putJson(key, value, generation);
        },
        getJson: async <T>(key: string) => {
          counts.reads++;
          return fs.getJson<T>(key);
        },
      });
  }

  function startPractice(h: Harness, code: unknown = CODE): Response | Promise<Response> {
    return h.app.request("/api/practice", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
  }

  async function freshState(h: Harness): Promise<Record<string, unknown>> {
    const res = await startPractice(h);
    expect(res.status).toBe(201);
    return (await json<{ state: Record<string, unknown> }>(res)).state;
  }

  function practiceTurn(
    h: Harness,
    state: unknown,
    text: string,
    code: string = CODE,
  ): Response | Promise<Response> {
    const form = new FormData();
    form.append("audio", new Blob([text], { type: "audio/webm" }), "turn.webm");
    form.append("mime", "audio/webm");
    form.append("clientMs", "1000");
    form.append("code", code);
    form.append("state", typeof state === "string" ? state : JSON.stringify(state));
    return h.app.request("/api/practice/turn", { method: "POST", body: form });
  }

  async function walkPractice(h: Harness): Promise<PracticeBody[]> {
    let state = await freshState(h);
    const bodies: PracticeBody[] = [];
    for (const text of WALK) {
      const body = await json<PracticeBody>(await practiceTurn(h, state, text));
      bodies.push(body);
      state = body.state;
    }
    return bodies;
  }

  it("runs the same script as the final call, to booked", async () => {
    const h = await harness();
    const bodies = await walkPractice(h);
    expect(bodies.map((body) => body.text)).toEqual(WALK_REPLIES);
    expect(bodies[4]).toMatchObject({ ended: true, endReason: "booked" });
    expect(bodies[4]?.state.endReason).toBe("booked");
  });

  it("never reads or writes storage and returns no link", async () => {
    const counts = { writes: 0, reads: 0 };
    const h = await harness({ wrapStorage: watched(counts) });
    for (let run = 0; run < 3; run++) {
      const bodies = await walkPractice(h);
      for (const body of bodies) {
        expect(Object.keys(body).sort()).toEqual(
          body.ended ? ["endReason", "ended", "state", "text"] : ["ended", "state", "text"],
        );
        expect(JSON.stringify(body)).not.toContain("/r/");
      }
    }
    expect(counts).toEqual({ writes: 0, reads: 0 });
  });

  it("has no session to end, so no recording link can be made from it", async () => {
    const h = await harness();
    const bodies = await walkPractice(h);
    const ids = JSON.stringify(bodies).match(/[A-Za-z0-9_-]{22}/g) ?? [];
    expect(ids.filter((id) => !/^[0-9a-f]+$/.test(id))).toEqual([]);
    expect((await postEnd(h, "practice")).status).toBe(404);
  });

  it("starts each practice call, including a redo, from a fresh state", async () => {
    const h = await harness();
    const first = await freshState(h);
    const moved = await json<PracticeBody>(await practiceTurn(h, first, "who is this"));
    expect(moved.state.stage).not.toBe(first.stage);
    expect(moved.state.turns).toHaveLength(1);

    h.clock.ms += 5 * MINUTE;
    const redo = await freshState(h);
    expect(redo).toMatchObject({
      stage: fixtureScript.stages[0],
      usedObjections: [],
      turns: [],
      startedAt: new Date(FIXTURE_START + 5 * MINUTE).toISOString(),
    });
    const again = await json<PracticeBody>(await practiceTurn(h, redo, "who is this"));
    expect(again.text).toBe(WALK_REPLIES[0]);
    expect(again.state.turns).toHaveLength(1);
  });

  it("refuses a wrong or missing access code", async () => {
    const h = await harness();
    expect((await startPractice(h, "nope")).status).toBe(403);
    expect((await startPractice(h, null)).status).toBe(403);
    const state = await freshState(h);
    expect((await practiceTurn(h, state, "who is this", "nope")).status).toBe(403);
  });

  it("answers 409 for a turn after the practice call ended", async () => {
    const h = await harness();
    const bodies = await walkPractice(h);
    const res = await practiceTurn(h, bodies[4]?.state, "anything else");
    expect(res.status).toBe(409);
    expect(await json<{ error: string }>(res)).toEqual({ error: "ended" });
  });

  it("rejects a state the server did not shape", async () => {
    const h = await harness();
    const good = await freshState(h);
    const bad: unknown[] = [
      "not json",
      "[]",
      { ...good, stage: "nowhere" },
      { ...good, startedAt: "yesterday" },
      { ...good, usedObjections: ["obj.unknown"] },
      { ...good, usedObjections: ["obj.busy", "obj.busy"] },
      { ...good, endReason: "won" },
      {
        ...good,
        turns: [
          { index: 3, clientMs: 1, candidateText: "", prospect: { lineId: null, text: "x" } },
        ],
      },
      {
        ...good,
        turns: [
          { index: 0, clientMs: 1, candidateText: "", prospect: { lineId: "made.up", text: "x" } },
        ],
      },
      {
        ...good,
        turns: [
          { index: 0, clientMs: -1, candidateText: "", prospect: { lineId: null, text: "" } },
        ],
      },
    ];
    for (const state of bad) expect((await practiceTurn(h, state, "who is this")).status).toBe(422);
  });

  it("ends with limit_reached once the time is up, like the final call", async () => {
    const h = await harness();
    const state = await freshState(h);
    h.clock.ms += 31 * MINUTE;
    const body = await json<PracticeBody>(await practiceTurn(h, state, "who is this"));
    expect(body).toMatchObject({ text: "", ended: true, endReason: "limit_reached" });
  });

  it("never sends a caller reply back to the page", async () => {
    const script: ScriptConfig = {
      ...fixtureScript,
      objections: [
        ...fixtureScript.objections,
        {
          id: "obj.sendinfo",
          prospectLine: "TEST sendinfo PROSPECT-LINE",
          callerReply: "TEST sendinfo CALLER-REPLY",
          allowedStages: ["d2_lawsuit"],
          approved: true,
        },
      ],
    };
    const h = await harness({ script, picker: sequencePicker(["d1.okay", "obj.sendinfo"]) });
    const first = await json<PracticeBody>(await practiceTurn(h, await freshState(h), "hi"));
    const res = await practiceTurn(h, first.state, "let me explain");
    const raw = await res.text();
    expect(raw).toContain("TEST sendinfo PROSPECT-LINE");
    expect(raw).not.toContain("CALLER-REPLY");
  });

  it("leaves the final call recording exactly one link after any practice", async () => {
    const counts = { writes: 0, reads: 0 };
    const h = await harness({ wrapStorage: watched(counts) });
    await walkPractice(h);
    await walkPractice(h);
    expect(counts.writes).toBe(0);

    const id = await start(h);
    await walkToBooked(h, id);
    const first = await json<{ url: string }>(await postEnd(h, id));
    const repeat = await json<{ url: string }>(await postEnd(h, id));
    expect(first.url).toBe(`http://localhost/r/${id}`);
    expect(repeat.url).toBe(first.url);
    expect((await getState(h, id)).audio).toEqual({
      key: `sessions/${id}/audio.webm`,
      mime: "audio/webm",
    });
    expect((await getTranscript(h, id)).turns.map((turn) => turn.candidateText)).toEqual(WALK);
  });
});

describe("speech", () => {
  function speechForm(text: string, code: unknown = CODE, voice?: string): FormData {
    const form = new FormData();
    form.append("code", String(code));
    form.append("text", text);
    if (voice !== undefined) form.append("voice", voice);
    return form;
  }

  function postSpeech(
    h: Harness,
    text: string,
    code: unknown = CODE,
    voice?: string,
  ): Response | Promise<Response> {
    return h.app.request("/api/speech", { method: "POST", body: speechForm(text, code, voice) });
  }

  it("returns WAV audio for a line in the script", async () => {
    const h = await harness();
    const res = await postSpeech(h, "FIXTURE d1.okay");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/wav");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(bytes.byteLength).toBeGreaterThan(44);
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe("RIFF");
  });

  it("also speaks an objection line and the fallback line", async () => {
    const h = await harness();
    for (const text of ["FIXTURE obj.busy", "FIXTURE fallback"]) {
      const res = await postSpeech(h, text);
      expect(res.status, text).toBe(200);
      expect(res.headers.get("content-type")).toBe("audio/wav");
    }
  });

  it("accepts the female voice and defaults to male when no voice is sent", async () => {
    const h = await harness();
    for (const voice of ["female", "male", undefined]) {
      const res = await postSpeech(h, "FIXTURE d1.okay", CODE, voice);
      expect(res.status, String(voice)).toBe(200);
      expect(res.headers.get("content-type")).toBe("audio/wav");
    }
  });

  it("answers 422 for a voice that is not male or female", async () => {
    const h = await harness();
    for (const voice of ["banana", "MALE", ""]) {
      const res = await postSpeech(h, "FIXTURE d1.okay", CODE, voice);
      expect(res.status, JSON.stringify(voice)).toBe(422);
      expect(await res.json()).toEqual({ error: "bad_voice" });
    }
  });

  it("speaks generated text only with the token from its turn, and rejects it without one", async () => {
    const generator: LinePicker = {
      async pick() {
        return { text: "That gets my attention. Go on.", nextStage: "d2_lawsuit" };
      },
    };
    const h = await harness({ picker: generator });
    const start = await h.app.request("/api/practice", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: CODE }),
    });
    expect(start.status).toBe(201);
    const started = await json<{ state: Record<string, unknown> }>(start);
    const form = new FormData();
    form.append(
      "audio",
      new Blob(["A Texas company got sued."], { type: "audio/webm" }),
      "turn.webm",
    );
    form.append("mime", "audio/webm");
    form.append("clientMs", "1000");
    form.append("code", CODE);
    form.append("state", JSON.stringify(started.state));
    const turn = await h.app.request("/api/practice/turn", { method: "POST", body: form });
    expect(turn.status).toBe(200);
    const body = await json<{ text: string; speechToken?: string }>(turn);
    expect(body.text).toBe("That gets my attention. Go on.");
    expect(typeof body.speechToken).toBe("string");
    expect(body.speechToken?.length).toBeGreaterThan(0);

    const without = await postSpeech(h, body.text);
    expect(without.status).toBe(422);
    expect(await without.json()).toEqual({ error: "bad_text" });

    const withTokenForm = speechForm(body.text);
    withTokenForm.append("token", body.speechToken ?? "");
    const withToken = await h.app.request("/api/speech", { method: "POST", body: withTokenForm });
    expect(withToken.status).toBe(200);
    expect(withToken.headers.get("content-type")).toBe("audio/wav");

    const wrong = speechForm(body.text);
    wrong.append("token", "0000000000000000");
    const wrongToken = await h.app.request("/api/speech", { method: "POST", body: wrong });
    expect(wrongToken.status).toBe(422);
  });

  it("answers 403 to a wrong or missing access code", async () => {
    const h = await harness();
    expect((await postSpeech(h, "FIXTURE d1.okay", "nope")).status).toBe(403);
    expect((await postSpeech(h, "FIXTURE d1.okay", "")).status).toBe(403);
  });

  it("answers 422 for text that is not a script line", async () => {
    const h = await harness();
    for (const text of ["", "Hello there", "FIXTURE obj.busy reply", "d1.okay"]) {
      const res = await postSpeech(h, text);
      expect(res.status, JSON.stringify(text)).toBe(422);
      expect(await res.json()).toEqual({ error: "bad_text" });
    }
  });

  it("answers 502 and logs the failure when synthesis fails, without leaking the key", async () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const failing: Synthesizer = {
      async synthesize() {
        throw new SynthesizeError("tts_error", "Groq answered 429: slow down");
      },
    };
    const h = await harness({ synthesizer: failing });
    const res = await postSpeech(h, "FIXTURE d1.okay");
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: "tts_failed",
      detail: "Groq answered 429: slow down",
    });
    expect(spy).toHaveBeenCalledOnce();
    expect(spy.mock.calls[0]?.[0]).toContain('"event":"tts_failed"');
    expect(spy.mock.calls[0]?.[0]).toContain("Groq answered 429");
    spy.mockRestore();
  });

  it("rejects a speech body over 4 KB with 413", async () => {
    const h = await harness();
    const res = await h.app.request("/api/speech", {
      method: "POST",
      body: speechForm("FIXTURE d1.okay"),
      headers: { "content-length": String(4 * 1024 + 1) },
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "too_large" });
  });
});

describe("voice correctness", () => {
  it("speaks a long generated line in chunks under the vendor cap", async () => {
    const longLine =
      "Hi, thanks for calling the city offices, this is the front desk and I only have a moment between meetings this morning. " +
      "Before we go any further, can you tell me in about thirty seconds what this is about and why you are calling our city specifically today?";
    const seen: string[] = [];
    const synthesizer: Synthesizer = {
      async synthesize(text) {
        seen.push(text);
        return { audio: new Uint8Array([82, 73, 70, 70]), mime: "audio/wav" };
      },
    };
    const generator: LinePicker = {
      async pick() {
        return { text: longLine, nextStage: "d2_lawsuit" };
      },
    };
    const h = await harness({ picker: generator, synthesizer });
    const id = await start(h);
    const turn = await json<{ text: string; speechToken?: string }>(
      await postTurn(h, id, "hello there", 0),
    );
    expect(turn.text).toBe(longLine);
    const form = (chunk: number) => {
      const f = new FormData();
      f.append("code", CODE);
      f.append("text", longLine);
      f.append("token", turn.speechToken ?? "");
      f.append("chunk", String(chunk));
      return f;
    };
    const first = await h.app.request("/api/speech", { method: "POST", body: form(0) });
    expect(first.status).toBe(200);
    const total = Number(first.headers.get("x-speech-chunks"));
    expect(total).toBeGreaterThan(1);
    for (let chunk = 1; chunk < total; chunk++) {
      const res = await h.app.request("/api/speech", { method: "POST", body: form(chunk) });
      expect(res.status).toBe(200);
    }
    expect(seen.join(" ")).toBe(longLine);
    for (const piece of seen) expect(piece.length).toBeLessThanOrEqual(200);
    const outOfRange = await h.app.request("/api/speech", { method: "POST", body: form(total) });
    expect(outOfRange.status).toBe(422);
  });

  it("replays a resent generated final turn with speech token and ended reason", async () => {
    const generator: LinePicker = {
      async pick() {
        return {
          text: "Tell you what, I am going to pass. Thanks for calling.",
          nextStage: "d1_attention",
          endReason: "prospect_ended" as const,
        };
      },
    };
    const h = await harness({ picker: generator });
    const id = await start(h);
    const first = await json<{ text: string; ended: boolean; speechToken?: string }>(
      await postTurn(h, id, "hello", 0),
    );
    const replay = await json<{
      text: string;
      ended: boolean;
      endReason?: string;
      speechToken?: string;
    }>(await postTurn(h, id, "hello again", 0));
    expect(replay.text).toBe(first.text);
    expect(replay.speechToken).toBe(first.speechToken);
    expect(typeof replay.speechToken).toBe("string");
    expect(first.ended).toBe(true);
    expect(replay.ended).toBe(true);
    expect(replay.endReason).toBe("prospect_ended");
  });

  it("stores voice outcomes at upload and shows failed voice on the recording page", async () => {
    const h = await harness();
    const id = await start(h);
    await postTurn(h, id, "who is this", 0);
    await postTurn(h, id, "tell me more", 1);
    const form = endForm("candidate_ended", "AUDIO", "audio/webm");
    form.append(
      "voice",
      JSON.stringify([
        { turnIndex: 0, status: "played", chunks: 1, fetchMs: 120, playMs: 600 },
        { turnIndex: 1, status: "failed", chunks: 2, reason: "tts_502" },
        { turnIndex: "bad", status: "played", chunks: 1 },
      ]),
    );
    const end = await h.app.request(`/api/s/${id}/end`, { method: "POST", body: form });
    expect(end.status).toBe(200);
    const transcript = await getTranscript(h, id);
    expect(transcript.voice).toEqual([
      { turnIndex: 0, status: "played", chunks: 1, fetchMs: 120, playMs: 600 },
      { turnIndex: 1, status: "failed", chunks: 2, reason: "tts_502" },
    ]);
    const page = await staffText(h, `/r/${id}`);
    expect(page).toContain("Voice failed for this line (tts_502)");
    expect(page).toContain("voice ready in 120 ms");
  });
});
