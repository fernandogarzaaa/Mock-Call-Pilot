import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { signReviewerGrant } from "../harness/reliability.ts";
import { FakePicker } from "../picker/fake.ts";
import { fixtureScript } from "../script/fixture.ts";
import { FsStorage } from "../storage/fs.ts";
import { FakeTranscriber } from "../stt/fake.ts";
import { FakeSynthesizer } from "../tts/fake.ts";
import { buildApp } from "./app.ts";

const ID = "AAAAAAAAAAAAAAAAAAAAA1";
const NOW = Date.parse("2026-12-02T00:00:00Z");
const SECRET = "grant-secret";
const ADMIN = "admin-made-up-code";
const ADA = { name: "Ada", code: "ada-made-up-code-111" };

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const OPENING = { index: 0, clientMs: 0, candidateText: "" };
const SAID = "Hi, I am calling about your delivery vans.";

/** One call told two ways. Everything in `judged` is the app's opinion or its own trouble. */
const state = (judged: Record<string, unknown> = {}, turn: Record<string, unknown> = {}) => ({
  id: ID,
  name: "Cam Example",
  stage: "d4_schedule",
  usedObjections: [],
  startedAt: "2026-12-01T01:00:00.000Z",
  endedAt: "2026-12-01T01:04:00.000Z",
  audio: { key: `sessions/${ID}/audio.webm`, mime: "audio/webm" },
  prospectAudio: { key: `sessions/${ID}/prospect-audio.webm`, mime: "audio/webm" },
  manifest: [
    { turnIndex: 0, speaker: "prospect", text: "Hello?", startMs: 0, endMs: 900 },
    { turnIndex: 1, speaker: "candidate", text: SAID, startMs: 1000, endMs: 4000 },
    { turnIndex: 1, speaker: "prospect", text: "Go on.", startMs: 65_000, endMs: 66_000 },
  ],
  turns: [
    { ...OPENING, prospect: { lineId: "open", text: "Hello?" } },
    {
      index: 1,
      clientMs: 1000,
      candidateText: SAID,
      prospect: { lineId: "MARK-LINE", text: "Go on.", callerReply: "MARK-APPROVED-REPLY" },
      ...turn,
    },
  ],
  ...judged,
});

const scored = (recommendation: string, overallScore: number) => ({
  status: "scored",
  definitionId: "MARK-DEFINITION",
  overallScore,
  recommendation,
  heldFor: "no_meeting",
  competencies: [
    {
      id: "opening",
      label: "MARK-COMPETENCY",
      score: 3,
      level: "MARK-LEVEL",
      weight: 1,
      rationale: "MARK-RATIONALE",
      evidence: ["MARK-QUOTE"],
    },
  ],
  strengths: ["MARK-STRENGTH"],
  gaps: ["MARK-GAP"],
  coverage: 0.42,
  summary: "MARK-SUMMARY",
  scoredBy: "MARK-MODEL",
  humanOverride: { recommendation: "pass", note: "MARK-NOTE", by: "MARK-BOSS" },
  overrideHistory: [{ recommendation: "pass", note: "MARK-NOTE", by: "MARK-BOSS" }],
});

const TROUBLE = {
  endReason: "prospect_ended",
  attempt: 3,
  duplicateFinal: true,
  line: "dropped",
  lineQuietMs: 40_000,
  harnessComplete: false,
  harnessIncompleteReasons: ["prospect_cut_off", "MARK-INCOMPLETE"],
  recordingCheck: { decodedBy: "nobody" },
  voice: [{ turnIndex: 1, status: "failed", chunks: 0, reason: "MARK-VOICE" }],
  interview: {
    definitionId: "MARK-DEFINITION",
    mode: "mock-call",
    questionIndex: 0,
    followUpsUsed: 0,
    asked: true,
    agreed: false,
    calledOff: true,
  },
};

/** The same call as the app may have judged it, from the best to the worst and never scored. */
const VERSIONS: [string, ReturnType<typeof state>, object | null][] = [
  ["advance", state({ endReason: "booked" }), scored("advance", 9)],
  ["not recommended", state({ endReason: "candidate_ended" }), scored("pass", 2)],
  [
    "scorer failed",
    state({ endReason: "booked" }),
    { ...scored("hold", 0), status: "unavailable", unavailableReason: "MARK-UNAVAILABLE" },
  ],
  ["never scored", state(), null],
  ["everything went wrong", state(TROUBLE, { fallbackCause: "picker_timeout" }), scored("pass", 1)],
];

const JUDGEMENT =
  /MARK-|score|verdict|coverage|recommend|\badvance\b|\bhold\b|\d\/10|\bbooked\b|\bagreed\b|incomplete|attempt|retake|decision|reviewer'?s|data-cause|fallback|endReason|harness|not heard|hidden|sign in|\/admin/i;

async function harness(
  saved: ReturnType<typeof state>,
  card: object | null,
  extra: Partial<Parameters<typeof buildApp>[0]> = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "client-view-"));
  dirs.push(dir);
  const storage = new FsStorage(dir, "files-secret", () => NOW);
  const { audio: _audio, prospectAudio: _track, stage: _stage, ...transcript } = saved;
  await storage.putJson(`sessions/${ID}/state.json`, saved, "0");
  await storage.putJson(`sessions/${ID}/transcript.json`, transcript, "0");
  if (card) await storage.putJson(`sessions/${ID}/scorecard.json`, card, "0");
  await storage.put(saved.audio.key, new Uint8Array([1, 2, 3]), "audio/webm");
  await storage.put(saved.prospectAudio.key, new Uint8Array([4, 5]), "audio/webm");
  const read: string[] = [];
  const getJson = storage.getJson.bind(storage);
  storage.getJson = (key) => {
    read.push(key);
    return getJson(key);
  };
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
    },
    storage,
    transcriber: new FakeTranscriber(),
    synthesizer: new FakeSynthesizer(),
    picker: new FakePicker(fixtureScript),
    speechSecret: "test-speech-secret",
    now: () => new Date(NOW),
    adminCode: ADMIN,
    reviewerSecret: SECRET,
    reviewers: { reviewers: [ADA], problems: [] },
    ...extra,
  });
  return { app, read };
}
type App = Awaited<ReturnType<typeof harness>>["app"];

/** Signed the way every link so far was signed, so this also stands for the ones already sent. */
const EXPIRES = Date.now() + 86_400_000;
const link = `/r/${ID}?reviewer=${signReviewerGrant(
  {
    reviewer: "Client",
    tenantId: "rhino",
    sessionId: ID,
    revision: "r1",
    expiresAt: EXPIRES,
    readOnly: true,
  },
  SECRET,
)}`;
const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
const signIn = async (app: App, adminCode: string) =>
  cookieOf(
    await app.request("/admin/login", {
      method: "POST",
      body: new URLSearchParams({ adminCode }),
    }),
  );
const whole = async (res: Response) =>
  `${res.status}\n${JSON.stringify([...res.headers])}\n${await res.text()}`;

/** Every address the app has under a call, plus guesses at others, as status, headers and body. */
async function everything(app: App, cookie: string) {
  const paths = [
    ...new Set(
      app.routes
        .filter(({ method, path }) => method === "GET" && path.startsWith("/r/"))
        .map(({ path }) => path.replace(":id", ID)),
    ),
  ];
  expect(paths).toContain(`/r/${ID}/scorecard.json`);
  const seen: Record<string, string> = {};
  for (const path of [...paths, `/r/${ID}/state.json`, `/r/${ID}/scorecard`, "/admin"]) {
    seen[path] = await whole(await app.request(path, { headers: { cookie } }));
  }
  return seen;
}

describe("what a review link shows", () => {
  it("is the same to the byte however the call was judged", async () => {
    const seen = [];
    for (const [, saved, card] of VERSIONS) {
      const { app, read } = await harness(saved, card);
      const opened = await app.request(link);
      expect(opened.status).toBe(303);
      seen.push({
        opened: opened.headers.get("location"),
        ...(await everything(app, cookieOf(opened))),
      });
      expect(read.filter((key) => key.endsWith("scorecard.json"))).toEqual([]);
    }
    for (const [at, [name]] of VERSIONS.entries()) expect(seen[at], name).toEqual(seen[0]);
  });

  it("holds the recording and the words, and no trace of a judgement", async () => {
    for (const [name, saved, card] of VERSIONS) {
      const { app } = await harness(saved, card);
      const cookie = cookieOf(await app.request(link));
      const seen = await everything(app, cookie);
      const page = seen[`/r/${ID}`] ?? "";
      for (const part of ["Cam Example", SAID, "Go on.", "1:06", 'data-ms="65000"', "<audio"]) {
        expect(page, name).toContain(part);
      }
      for (const path of [`/r/${ID}`, `/r/${ID}/transcript.json`]) {
        expect(seen[path], `${name} ${path}`).not.toMatch(JUDGEMENT);
      }
      expect(JSON.parse((seen[`/r/${ID}/transcript.json`] ?? "").split("\n")[2] ?? "")).toEqual({
        id: ID,
        name: "Cam Example",
        startedAt: saved.startedAt,
        endedAt: saved.endedAt,
        turns: [
          { index: 0, clientMs: 0, candidateText: "", prospect: { text: "Hello?" } },
          { index: 1, clientMs: 1000, candidateText: SAID, prospect: { text: "Go on." } },
        ],
      });
    }
  });

  it("answers for the scorecard as it does for an address that does not exist", async () => {
    const { app } = await harness(state(), scored("pass", 2));
    const cookie = cookieOf(await app.request(link));
    const seen = await everything(app, cookie);
    expect(seen[`/r/${ID}/scorecard.json`]).toMatch(/^404/);
    expect(seen[`/r/${ID}/scorecard.json`]).toBe(seen[`/r/${ID}/state.json`]);
    for (const path of [`/r/${ID}/scorecard.json`, `/r/${ID}/transcript.json`]) {
      const straight = await whole(await app.request(link.replace(`/r/${ID}`, path)));
      expect(straight, path).toBe(seen[path]);
    }
  });

  it("never trades the signed address of the recording for the scorecard", async () => {
    const { app } = await harness(state(), scored("pass", 2));
    const cookie = cookieOf(await app.request(link));
    const audio = await app.request(`/r/${ID}/audio`, { headers: { cookie } });
    const file = new URL(audio.headers.get("location") ?? "", "http://localhost");
    expect((await app.request(file.pathname + file.search)).status).toBe(200);
    for (const other of ["scorecard.json", "state.json", "transcript.json"]) {
      const swapped = file.pathname.replace("audio.webm", other) + file.search;
      expect((await app.request(swapped)).status, other).toBe(403);
    }
  });

  it("does not say why words are missing, and leaves a silence out", async () => {
    const lost = await harness(state({}, { candidateText: "", fallbackCause: "stt_error" }), null);
    const silent = await harness(state({}, { candidateText: "", silent: true }), null);
    const read = async ({ app }: { app: App }) => {
      const cookie = cookieOf(await app.request(link));
      return (await everything(app, cookie))[`/r/${ID}`] ?? "";
    };
    expect(await read(lost)).toContain("[not transcribed]");
    expect(await read(lost)).not.toMatch(/stt|not understood/);
    expect(await read(silent)).not.toMatch(/<strong>Candidate:|said nothing|not transcribed/);
    expect(await read(silent)).toContain("Go on.");
  });

  it("shows no score to somebody without a link where recordings are open to all", async () => {
    const { app } = await harness(state(), scored("pass", 2), { requireRecordingAuth: false });
    const seen = await everything(app, "");
    expect(seen[`/r/${ID}`]).toContain(SAID);
    expect(seen[`/r/${ID}`]).not.toMatch(JUDGEMENT);
    expect(seen[`/r/${ID}/scorecard.json`]).toMatch(/^404/);
  });
});

describe("what staff see on the same call", () => {
  it("is everything, even when they open the client's link", async () => {
    const { app } = await harness(state({ endReason: "booked" }), scored("pass", 2));
    for (const code of [ADMIN, ADA.code]) {
      const cookie = await signIn(app, code);
      for (const path of [`/r/${ID}`, link]) {
        const page = await (await app.request(path, { headers: { cookie } })).text();
        for (const part of ["2/10 · not recommended", "MARK-SUMMARY", "MARK-GAP", "42%"]) {
          expect(page, code).toContain(part);
        }
      }
      const card = await app.request(`/r/${ID}/scorecard.json`, { headers: { cookie } });
      expect(await card.json()).toMatchObject({ overallScore: 2, recommendation: "pass" });
      const file = await app.request(`/r/${ID}/transcript.json`, { headers: { cookie } });
      expect(await file.json()).toMatchObject({ endReason: "booked" });
    }
  });
});
