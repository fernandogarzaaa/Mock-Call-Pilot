import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadCalls, SYNTHETIC_CALLS } from "../harness/calls.fixture.ts";
import type { InterviewDefinition } from "../interviewer/definition.ts";
import { FakeInterviewer } from "../interviewer/engine.ts";
import {
  parseScoreCard,
  type ScoreCard,
  type Scorer,
  unavailableScoreCard,
} from "../interviewer/score.ts";
import { FakePicker } from "../picker/fake.ts";
import { fixtureScript } from "../script/fixture.ts";
import { FsStorage } from "../storage/fs.ts";
import { FakeSynthesizer } from "../tts/fake.ts";
import { type CallTurn, type SessionState, type Storage, TranscribeError } from "../types/index.ts";
import { buildApp } from "./app.ts";
import { recordingPage } from "./views.ts";

const MINUTE = 60_000;
const START = Date.parse("2026-12-23T10:00:00Z");
const calls = loadCalls(SYNTHETIC_CALLS);
const cafe = calls.definitions.get("test-cafe-sdr");
if (!cafe) throw new Error("fixture");
const linesOf = (id: string) => calls.calls.find((call) => call.id === id)?.lines ?? [];

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const NOTHING_REACHED = {
  opening: "missed",
  discovery: "not_reached",
  objections: "not_reached",
  ask: "not_reached",
  time: "not_reached",
  confirmation: "not_reached",
} as const;

const card = (extra: Partial<ScoreCard> = {}): ScoreCard => ({
  status: "scored",
  definitionId: "test-cafe-sdr",
  overallScore: 8,
  recommendation: "advance",
  competencies: [],
  strengths: [],
  gaps: [],
  coverage: 1,
  summary: "Fine.",
  ...extra,
});

async function harness(options: Partial<Parameters<typeof buildApp>[0]> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "mock-call-pages-"));
  dirs.push(dir);
  const clock = { now: START };
  const storage = options.storage ?? new FsStorage(dir, "test-secret", () => clock.now);
  const app = buildApp({
    config: {
      mode: "live",
      script: fixtureScript,
      maxCallMinutes: 30,
      maxCallMinutesIsDemo: false,
      noticeText: "NOTICE",
      clientDetails: "CLIENT",
      taskInstructions: "TASK",
      accessCode: "open-sesame",
      retentionDays: 90,
    },
    transcriber: {
      transcribe: async (audio) => {
        const text = Buffer.from(audio).toString();
        if (text === "#ERR") throw new TranscribeError("stt_error");
        return text;
      },
    },
    synthesizer: new FakeSynthesizer(),
    picker: new FakePicker(fixtureScript),
    speechSecret: "test-speech-secret",
    now: () => new Date(clock.now),
    definitions: new Map(calls.definitions),
    interviewer: new FakeInterviewer(),
    scorer: { score: async () => card() },
    adminCode: "admin-secret",
    reviewerSecret: "grant-secret",
    voiceHarnessDefinitions: "*",
    ...options,
    storage,
  });
  const form = new FormData();
  form.append("adminCode", "admin-secret");
  const login = await app.request("/admin/login", { method: "POST", body: form });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const page = async (path: string, headers: Record<string, string> = { cookie }) =>
    (await app.request(path, { headers })).text();
  const post = (path: string, fields: Record<string, string>) =>
    app.request(path, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });
  const row = async (name: string) => {
    const rows = (await page("/admin")).split("<tr>").filter((part) => part.includes(`>${name}<`));
    expect(rows, name).toHaveLength(1);
    return rows[0] ?? "";
  };
  return { app, storage, clock, cookie, page, post, row };
}
type Harness = Awaited<ReturnType<typeof harness>>;

async function talk({ app, clock }: Harness, name: string, lines: string[]) {
  const started = await app.request("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "open-sesame", name, definitionId: "test-cafe-sdr" }),
  });
  const { id } = (await started.json()) as { id: string };
  let turns = 1;
  for (const line of lines) {
    const form = new FormData();
    form.append("audio", new Blob([line], { type: "audio/webm" }), "turn.webm");
    form.append("mime", "audio/webm");
    form.append("turnIndex", String(turns));
    form.append("clientMs", "1000");
    const said = await app.request(`/api/s/${id}/turn`, { method: "POST", body: form });
    expect(said.status).toBe(200);
    turns++;
  }
  clock.now += MINUTE;
  return { id, turns };
}

async function finish(
  { app }: Harness,
  call: { id: string; turns: number },
  voice: (turnIndex: number) => object = () => ({}),
) {
  const recording = new Uint8Array(4096);
  recording.set([0x1a, 0x45, 0xdf, 0xa3]);
  const indexes = Array.from({ length: call.turns }, (_, index) => index);
  const manifest = indexes.flatMap((turnIndex) => [
    ...(turnIndex === 0
      ? []
      : [
          {
            turnIndex,
            speaker: "candidate",
            text: "",
            startMs: turnIndex * 10_000,
            endMs: turnIndex * 10_000 + 4000,
          },
        ]),
    {
      turnIndex,
      speaker: "prospect",
      text: "",
      startMs: turnIndex * 10_000 + 5000,
      endMs: turnIndex * 10_000 + 9000,
    },
  ]);
  const form = new FormData();
  form.append("audio", new Blob([recording], { type: "audio/webm" }), "call.webm");
  form.append("prospectAudio", new Blob([recording], { type: "audio/webm" }), "prospect.webm");
  form.append("mime", "audio/webm");
  form.append("reason", "candidate_ended");
  form.append("manifest", JSON.stringify(manifest));
  form.append(
    "voice",
    JSON.stringify(
      indexes.map((turnIndex) => ({
        turnIndex,
        status: "played",
        chunks: 1,
        playMs: 2000,
        ...voice(turnIndex),
      })),
    ),
  );
  const ended = await app.request(`/api/s/${call.id}/end`, { method: "POST", body: form });
  expect(ended.status).toBe(200);
}

const read = async (storage: Harness["storage"], id: string) => {
  const loaded = await storage.getJson<SessionState>(`sessions/${id}/state.json`);
  if (!loaded) throw new Error("no session");
  return loaded;
};

describe("what happened on the call", () => {
  it("tells a booking from a hang-up in the list, without opening either", async () => {
    const h = await harness();
    await finish(h, await talk(h, "Booker", linesOf("cafe-full")));
    await finish(h, await talk(h, "Quitter", linesOf("cafe-full").slice(0, 3)));
    await finish(h, await talk(h, "No Invite", linesOf("cafe-no-invite")));
    const booker = await h.row("Booker");
    expect(booker).toContain("Booked: Monday at 8 AM");
    expect(booker).toContain("Ran to its end");
    expect(booker).toContain("1:59 long");
    const quitter = await h.row("Quitter");
    expect(quitter).toContain("Never asked for the meeting");
    expect(quitter).toContain("hung up, or the line dropped");
    expect(await h.row("No Invite")).toContain("Agreed Monday at 8 AM, invite not confirmed");
  });

  it("puts the server's facts on the recording page", async () => {
    const h = await harness();
    const call = await talk(h, "Booker", linesOf("cafe-full"));
    await finish(h, call);
    const html = await h.page(`/r/${call.id}`);
    for (const [label, value] of [
      ["Asked for the meeting", "yes"],
      ["Prospect agreed", "yes"],
      ["Time agreed", "Monday at 8 AM"],
      ["Invite confirmed", "yes"],
      ["Length", "1:59"],
    ]) {
      expect(html).toContain(`<dt>${label}</dt><dd>${value}</dd>`);
    }
    expect(html).not.toContain("interview_complete");
    expect(html).not.toContain("[not understood: empty]");
  });

  it("counts the answers our side lost, apart from the candidate's own silence", async () => {
    const h = await harness();
    const [first = "", second = ""] = linesOf("cafe-full");
    const call = await talk(h, "Lost", [first, "#ERR", second, "#ERR"]);
    const { value, generation } = await read(h.storage, call.id);
    Object.assign(value.turns[4] ?? {}, { fallbackCause: "empty", silent: true });
    await h.storage.putJson(`sessions/${call.id}/state.json`, value, generation);
    await finish(h, call);
    const row = await h.row("Lost");
    expect(row).toContain("We did not hear 1 of 3 answers");
    expect(row).toContain("Candidate silent: 1");
    const html = await h.page(`/r/${call.id}`);
    expect(html).toContain("We did not hear 1 of 3 answers. That is our side");
    expect(html).toContain("[said nothing]");
    expect(html).toContain("1 turn where the candidate said nothing");
  });
});

describe("what the counts and the scorer are told", () => {
  it("does not blame us for an answer with no words in it", async () => {
    const h = await harness();
    const [first = "", second = ""] = linesOf("cafe-full");
    const call = await talk(h, "Muted", [first, "", second]);
    await finish(h, call);
    const row = await h.row("Muted");
    expect(row).toContain("Nothing was heard in 1 of 3 answers");
    expect(row).not.toContain("We did not hear");
    expect(await h.page(`/r/${call.id}`)).not.toContain("our side");
  });

  it("says when a booking was called off", async () => {
    const h = await harness();
    const lines = linesOf("cafe-full");
    const call = await talk(h, "Undone", [
      ...lines.slice(0, -1),
      "Actually, we won't need the appointment after all.",
    ]);
    await finish(h, call);
    expect(await h.row("Undone")).toContain("Agreed, then the candidate called it off");
  });

  it("gives the scorer neither silent turns nor cut-in lines", async () => {
    const seen: string[] = [];
    const h = await harness({
      scorer: {
        score: async (_def, turns) => {
          seen.push(...turns.map((turn) => turn.prospect.text));
          return card();
        },
      },
    });
    const call = await talk(h, "Quiet", linesOf("cafe-full"));
    const { value, generation } = await read(h.storage, call.id);
    const cut = "Hang on, hang on. That's a lot at once.";
    Object.assign(value.turns[2] ?? {}, {
      cutIn: true,
      prospect: { lineId: null, text: `${cut} Go on.` },
    });
    Object.assign(value.turns[3] ?? {}, {
      silent: true,
      candidateText: "",
      prospect: { lineId: null, text: "Anybody there?" },
    });
    await h.storage.putJson(`sessions/${call.id}/state.json`, value, generation);
    await finish(h, call);
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
    expect(seen).toContain("Go on.");
    expect(seen.join(" ")).not.toMatch(/Hang on|Anybody there/);
  });
});

describe("a reviewer's decision", () => {
  const decide = (h: Harness, id: string, recommendation: string) =>
    h.post(`/admin/sessions/${id}/override`, {
      recommendation,
      by: "Harold",
      note: "Talked over the owner",
    });

  it("comes first in the list, with the machine's result beside it", async () => {
    const h = await harness();
    const call = await talk(h, "Booker", linesOf("cafe-full"));
    await finish(h, call);
    expect(await h.row("Booker")).toMatch(/score-advance">8\/10 · advance</);
    await decide(h, call.id, "pass");
    const row = await h.row("Booker");
    expect(row).toMatch(
      /score-pass">not recommended<.*decided by Harold.*machine: 8\/10 · advance/s,
    );
    const html = await h.page(`/r/${call.id}`);
    expect(html.indexOf("Reviewer's decision")).toBeGreaterThan(0);
    expect(html.indexOf("Reviewer's decision")).toBeLessThan(html.indexOf("Scorecard (machine)"));
  });

  it("can be recorded with no scorecard, and stays when a score arrives later", async () => {
    const h = await harness();
    const broken = await talk(h, "No Voice", linesOf("cafe-full"));
    await finish(h, broken, (index) => (index === 3 ? { status: "failed" } : {}));
    expect(await h.page(`/r/${broken.id}`)).toContain("Record your decision");
    expect((await decide(h, broken.id, "hold")).status).toBe(200);
    expect(await h.row("No Voice")).toMatch(/score-hold">hold<.*decided by Harold/s);
    expect(await h.page(`/r/${broken.id}`)).toContain("Talked over the owner");
    await h.post(`/admin/sessions/${broken.id}/score`, {});
    await vi.waitFor(async () => {
      const job = await h.storage.getJson(`reliability/scoring/${broken.id}.json`);
      expect(job?.value).toMatchObject({ status: "done" });
    });
    expect(await h.row("No Voice")).toMatch(/hold<.*machine: 8\/10 · advance/s);
    expect((await decide(h, "x".repeat(22), "hold")).status).toBe(404);
  });

  it("does not stop a finished final from being scored when its job was never written", async () => {
    const h = await harness();
    const call = await talk(h, "Booker", linesOf("cafe-full"));
    await finish(h, call);
    await h.storage.delete?.(`sessions/${call.id}/scorecard.json`);
    await h.storage.delete?.(`reliability/scoring/${call.id}.json`);
    expect((await decide(h, call.id, "hold")).status).toBe(200);
    await h.post("/admin/scoring/recover", {});
    expect(await h.row("Booker")).toMatch(/hold<.*machine: 8\/10 · advance/s);
  });

  it("keeps the reviewer's name and note off the shared link, page and data alike", async () => {
    const h = await harness();
    const call = await talk(h, "Booker", linesOf("cafe-full"));
    await finish(h, call);
    expect((await decide(h, call.id, "pass")).status).toBe(200);
    const granted = await h.post(`/admin/sessions/${call.id}/grant`, { by: "Client" });
    const { url } = (await granted.json()) as { url: string };
    const opened = await h.app.request(new URL(url).pathname + new URL(url).search);
    const guest = { cookie: (opened.headers.get("set-cookie") ?? "").split(";")[0] ?? "" };
    for (const path of [`/r/${call.id}`, `/r/${call.id}/scorecard.json`]) {
      const shared = await h.page(path, guest);
      expect(shared, path).not.toContain("Fine.");
      expect(shared, path).not.toContain("Talked over the owner");
      expect(shared, path).not.toContain("Harold");
      expect(await h.page(path), path).toContain("Talked over the owner");
    }
  });
});

describe("the list of calls", () => {
  it("shows the newest 200 whatever their ids are, says so, and reads side by side", async () => {
    const saved = new Map<string, unknown>();
    let open = 0;
    let most = 0;
    const slowly = async <T>(value: T): Promise<T> => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 1));
      open--;
      return value;
    };
    const storage: Storage = {
      put: async () => undefined,
      readUrl: async () => "",
      list: (prefix) => slowly([...saved.keys()].filter((key) => key.startsWith(prefix)).sort()),
      getJson: <T>(key: string) =>
        slowly(saved.has(key) ? { value: saved.get(key) as T, generation: "1" } : null),
      putJson: async (key, value) => {
        saved.set(key, value);
        return "1";
      },
    };
    for (let i = 0; i < 260; i++) {
      const id = `${String(999 - i)}${"x".repeat(19)}`;
      const startedAt = new Date(START + i * MINUTE).toISOString();
      const name = `Person ${i}`;
      saved.set(`sessions/${id}/state.json`, { id, name, startedAt, turns: [] });
    }
    const h = await harness({ storage });
    most = 0;
    const html = await h.page("/admin");
    const shown = [...html.matchAll(/>Person (\d+)</g)].map((match) => Number(match[1]));
    expect(shown).toEqual(Array.from({ length: 200 }, (_, i) => 259 - i));
    expect(html).toContain("Showing the newest 200 of 260 calls.");
    expect(most).toBeGreaterThan(10);
    expect(most).toBeLessThanOrEqual(24);
  });
});

describe("finals that were left, or share a name", () => {
  it("stops saying in progress once the time is up, and opens the text for an admin", async () => {
    const h = await harness();
    const [first = "", second = ""] = linesOf("cafe-full");
    const call = await talk(h, "Leaver", [first, second]);
    expect(await h.row("Leaver")).toContain("in progress");
    expect(await h.page(`/r/${call.id}`)).toContain("Call in progress");

    h.clock.now += (cafe.maxCallMinutes + 10) * MINUTE;
    expect(await h.row("Leaver")).toContain("in progress");
    h.clock.now += 10 * MINUTE;
    const row = await h.row("Leaver");
    expect(row).not.toContain("in progress");
    expect(row).toContain("Left before finishing, 2 answers");
    expect(row).toContain("Text of the call");
    const html = await h.page(`/r/${call.id}`);
    expect(html).toContain("Priya with Fernwood Linen");
    expect(html).not.toContain("<audio");
    const link = await h.app.request(`/r/${call.id}`);
    expect(link.status).toBe(202);
    expect(await link.text()).not.toContain("Priya with Fernwood Linen");

    await talk(h, "leaver", [first]);
    expect(await h.row("leaver")).toContain("attempt 2");
  });

  it("does not open an unfinished call's text to a review link", async () => {
    const h = await harness({ requireRecordingAuth: false });
    const call = await talk(h, "Leaver", linesOf("cafe-full").slice(0, 2));
    h.clock.now += 40 * MINUTE;
    const html = await h.page(`/r/${call.id}`, {});
    expect(html).toContain("Call not finished");
    expect(html).not.toContain("Priya with Fernwood Linen");
  });

  it("says when a call ended but its recording never came", async () => {
    const h = await harness();
    await talk(h, "No Upload", linesOf("cafe-full"));
    h.clock.now += 40 * MINUTE;
    expect(await h.row("No Upload")).toContain("its recording never arrived, 11 answers");
  });

  it("flags two people under one name, and links the unscored call to the first", async () => {
    const h = await harness();
    const one = await talk(h, "Maria", linesOf("cafe-full"));
    const two = await talk(h, " maria ", linesOf("cafe-full"));
    const other = await talk(h, "Mario", linesOf("cafe-full"));
    for (const call of [one, two, other]) await finish(h, call);
    expect(await h.row("Maria")).toContain("2 finished calls under this name");
    expect(await h.row("maria")).toContain("2 finished calls under this name");
    expect(await h.row("Mario")).not.toContain("under this name");
    const html = await h.page(`/r/${two.id}`);
    expect(html).toContain("not scored. Check whether it is the same person");
    expect(html).toContain(`href="/r/${one.id}"`);
  });
});

describe("why a call has no score", () => {
  const graded = (definition: InterviewDefinition, quote: string, turns: CallTurn[]) => {
    const result = parseScoreCard(
      definition,
      turns,
      {
        competencies: definition.competencies.map(({ id }, i) => ({
          competencyId: id,
          level: "good",
          evidence: i === 0 ? [quote] : [],
          rationale: "r",
        })),
      },
      { stages: NOTHING_REACHED, lines: [] },
    );
    if (!result) throw new Error("no card");
    return result;
  };

  it("gives each cause its own words, in the list and on the page", async () => {
    let next: Scorer["score"] = async () => card();
    const h = await harness({ scorer: { score: (...given) => next(...given) } });
    const lines = linesOf("cafe-full");
    const cases: [string, Scorer["score"], string][] = [
      [
        "Scorer Down",
        async (def, turns) => ({
          ...unavailableScoreCard(def, turns, "Scoring failed (interviewer_timeout)."),
          retryable: true,
        }),
        "Not scored: the scorer failed",
      ],
      [
        "Early",
        async (def, turns) => graded(def, turns[1]?.candidateText ?? "", turns),
        "Not scored: the call ended too early to grade",
      ],
      [
        "No Quote",
        async (def, turns) => graded(def, "never said", turns),
        "Not scored: the scorer found no usable quote",
      ],
    ];
    for (const [name, score, words] of cases) {
      next = score;
      const call = await talk(h, name, lines);
      await finish(h, call);
      expect(await h.row(name)).toContain(words);
      expect(await h.page(`/r/${call.id}`)).toContain(words);
    }
    const voiceless = await talk(h, "Voiceless", lines);
    await finish(h, voiceless, (index) => (index === 3 ? { status: "failed" } : {}));
    expect(await h.row("Voiceless")).toContain("voice failed, which is not");
    const cut = await talk(h, "Cut", lines);
    await finish(h, cut, (index) => (index === 11 ? { status: "interrupted" } : {}));
    expect(await h.row("Cut")).toContain("Not scored: the recording is not complete");
    const twin = await talk(h, "Twin", lines);
    const second = await talk(h, "Twin", lines);
    next = async () => card();
    await finish(h, twin);
    await finish(h, second);
    expect(await h.page(`/r/${second.id}`)).toContain("a finished call already has this name");
  });

  it("says a call is being scored, and later that the scorer never answered", async () => {
    const h = await harness({ scorer: { score: () => new Promise<ScoreCard>(() => undefined) } });
    await finish(h, await talk(h, "Waiting", linesOf("cafe-full")));
    expect(await h.row("Waiting")).toContain("Being scored now");
    h.clock.now += 11 * MINUTE;
    expect(await h.row("Waiting")).toContain("Not scored: the scorer never answered");
  });
});

describe("jumping to the moment", () => {
  it("gives every quote and turn its stored start time, readable without a script", async () => {
    const quote = "Any preference?";
    const h = await harness({
      scorer: {
        score: async () =>
          card({
            competencies: [
              {
                competencyId: "concerns",
                label: "Concerns",
                level: "good",
                score: 8,
                evidence: [quote],
                rationale: "r",
              },
            ],
          }),
      },
    });
    const call = await talk(h, "Booker", linesOf("cafe-full"));
    await finish(h, call);
    const html = await h.page(`/r/${call.id}`);
    expect(html).toContain(
      `<blockquote>${quote} <span class="seek" data-ms="80000">Heard at 1:20</span>`,
    );
    expect(html).toMatch(/Bye now\. <span class="seek" data-ms="110000">1:50</);
    expect(html).toMatch(/Cheerio\. <span class="seek" data-ms="115000">1:55</);
  });

  const player = async (duration: number) => {
    const html = await recordingPage(
      { id: "x", name: "n", stage: "d1_attention", usedObjections: [], turns: [], startedAt: "" },
      false,
    );
    const script = /<script>(.*?)<\/script>/s.exec(html)?.[1] ?? "";
    const listeners = new Map<string, () => void>();
    const audio = {
      duration,
      readyState: duration > 0 ? 1 : 0,
      at: [] as number[],
      playing: false,
      set currentTime(seconds: number) {
        this.at.push(seconds);
      },
      addEventListener: (name: string, run: () => void) => listeners.set(name, run),
      removeEventListener: (name: string) => listeners.delete(name),
      play: async () => {
        audio.playing = true;
      },
      pause: () => {
        audio.playing = false;
      },
    };
    let click = () => undefined as unknown;
    const button = {
      setAttribute: vi.fn(),
      addEventListener: (_name: string, run: () => unknown) => {
        click = run;
      },
    };
    const mark = { textContent: "1:05", dataset: { ms: "65000" }, replaceWith: vi.fn() };
    new Function("document", script)({
      querySelector: () => audio,
      querySelectorAll: () => [mark],
      createElement: () => button,
    });
    expect(mark.replaceWith).toHaveBeenCalledWith(button);
    return { audio, click: () => click(), fire: (name: string) => listeners.get(name)?.() };
  };

  it("turns a time into a button that plays from there", async () => {
    const { audio, click } = await player(120);
    await click();
    expect(audio.at).toEqual([65]);
    expect(audio.playing).toBe(true);
  });

  it("finds the length first when the browser's recording does not carry one", async () => {
    const { audio, click, fire } = await player(Number.POSITIVE_INFINITY);
    const done = click();
    expect(audio.at).toEqual([1e101]);
    expect(audio.playing).toBe(false);
    audio.duration = 120;
    fire("durationchange");
    await done;
    expect(audio.at).toEqual([1e101, 65]);
    expect(audio.playing).toBe(true);
  });

  it("waits for the file when it has not loaded yet", async () => {
    const { audio, click, fire } = await player(Number.NaN);
    const done = click();
    expect(audio.at).toEqual([]);
    audio.duration = 120;
    fire("loadedmetadata");
    await done;
    expect(audio.at).toEqual([65]);
  });
});

describe("the candidate link", () => {
  it("starts with https when the proxy says the visitor came that way", async () => {
    const h = await harness();
    const path = "/admin/definitions/test-cafe-sdr";
    const link = "localhost/call?code=";
    expect(await h.page(path)).toContain(`<dd>http://${link}`);
    const headers = { cookie: h.cookie, "x-forwarded-proto": "https" };
    expect(await h.page(path, headers)).toContain(`<dd>https://${link}`);
  });
});
