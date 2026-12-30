import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimFinal,
  enqueueScoringDurable,
  finalClaim,
  pruneRetention,
  putChunkDurable,
  SCORING_LEASE_MS,
} from "../harness/durable.ts";
import { signReviewerGrant } from "../harness/reliability.ts";
import type { InterviewDefinition } from "../interviewer/definition.ts";
import { FakeInterviewer } from "../interviewer/engine.ts";
import type { ScoreCard, Scorer } from "../interviewer/score.ts";
import { DefinitionStore } from "../interviewer/store.ts";
import { FakePicker } from "../picker/fake.ts";
import { fixtureScript } from "../script/fixture.ts";
import { FsStorage } from "../storage/fs.ts";
import { FakeTranscriber } from "../stt/fake.ts";
import { FakeSynthesizer } from "../tts/fake.ts";
import type { SessionState } from "../types/index.ts";
import { buildApp } from "./app.ts";
import { clientIp } from "./limits.ts";
import type { Maintenance, ScoringWorker } from "./services.ts";

const CODE = "open-sesame";
const ADMIN = "admin-secret";
const GRANT_SECRET = "grant-secret-for-tests";
const START = Date.parse("2026-12-23T10:00:00Z");
const DAY = 86_400_000;
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const roofing: InterviewDefinition = {
  id: "acme-roofing-sdr",
  version: 1,
  client: { slug: "acme", name: "Acme" },
  role: "SDR",
  mode: "mock-call",
  demo: false,
  interviewer: { name: "Pat", tone: "busy polite", objective: "resist" },
  candidate: { title: "t", instructions: "i", recordingNotice: "n", clientDetails: "c" },
  maxCallMinutes: 10,
  opening: "Hello?",
  closing: "Okay, see you then.",
  questions: [
    {
      id: "hail",
      text: "We already had the roof looked at after the hail.",
      competencies: ["pitch"],
      probes: [],
      followUpBudget: 1,
    },
  ],
  competencies: [
    {
      id: "pitch",
      label: "Pitch",
      weight: 1,
      anchors: { poor: "p", mixed: "m", good: "g", excellent: "e" },
    },
  ],
};

const card = (score = 7): ScoreCard => ({
  status: "scored",
  definitionId: roofing.id,
  overallScore: score,
  recommendation: "advance",
  competencies: [],
  strengths: [],
  gaps: [],
  coverage: 1,
  summary: "Fine.",
});

type Options = Partial<Parameters<typeof buildApp>[0]> & { mode?: "live" | "demo"; dir?: string };

async function harness({ mode = "live", dir, ...options }: Options = {}) {
  const root = dir ?? (await mkdtemp(join(tmpdir(), "mock-call-finals-")));
  if (!dir) dirs.push(root);
  const clock = { now: START };
  const storage = options.storage ?? new FsStorage(root, "test-secret", () => clock.now);
  let services: { maintenance: Maintenance; worker: ScoringWorker } | undefined;
  const app = buildApp({
    config: {
      mode,
      script: fixtureScript,
      maxCallMinutes: 30,
      maxCallMinutesIsDemo: false,
      noticeText: "NOTICE",
      clientDetails: "CLIENT",
      taskInstructions: "TASK",
      accessCode: CODE,
      retentionDays: 90,
    },
    transcriber: new FakeTranscriber(),
    synthesizer: new FakeSynthesizer(),
    picker: new FakePicker(fixtureScript),
    speechSecret: "test-speech-secret",
    now: () => new Date(clock.now),
    definitions: new Map([[roofing.id, roofing]]),
    interviewer: new FakeInterviewer(),
    scorer: { score: async () => card() },
    adminCode: ADMIN,
    reviewerSecret: GRANT_SECRET,
    voiceHarnessDefinitions: `pilot,${roofing.id}`,
    onServices: (given) => {
      services = given;
    },
    ...options,
    storage,
  });
  if (!services) throw new Error("services were not handed over");
  return { app, storage, clock, dir: root, ...services };
}
type App = Awaited<ReturnType<typeof harness>>["app"];

const json = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const start = (app: App, name = "Ada", definitionId: string | null = roofing.id) =>
  app.request(
    "/api/sessions",
    json({ code: CODE, name, ...(definitionId ? { definitionId } : {}) }),
  );

async function say(app: App, id: string, index: number, text: string) {
  const form = new FormData();
  form.append("audio", new Blob([text], { type: "audio/webm" }), "turn.webm");
  form.append("mime", "audio/webm");
  form.append("turnIndex", String(index));
  form.append("clientMs", "1000");
  const res = await app.request(`/api/s/${id}/turn`, { method: "POST", body: form });
  return (await res.json()) as { text: string; ended: boolean; endReason?: string };
}

const BOOKING = [
  "Hi, this is Ada from Acme Roofing, we help owners get storm damage paid for.",
  "That inspection only covered hail, we also check the flashing and the gutters for free.",
  "Can we meet Thursday at 10am?",
  "Yes, that works.",
];

const checkIn = (app: App, id: string) => app.request(`/api/s/${id}/here`, { method: "POST" });

function webm(size = 4096, seed = 7): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size).fill(seed);
  bytes.set([0x1a, 0x45, 0xdf, 0xa3]);
  return bytes;
}

function endForm(turns: number, extra: Record<string, string | null> = {}): FormData {
  const form = new FormData();
  const manifest = Array.from({ length: turns }, (_, index) => [
    ...(index === 0
      ? []
      : [
          {
            turnIndex: index,
            speaker: "candidate",
            text: "",
            startMs: index * 5000,
            endMs: index * 5000 + 2000,
          },
        ]),
    {
      turnIndex: index,
      speaker: "prospect",
      text: "",
      startMs: index * 5000 + 2500,
      endMs: index * 5000 + 4500,
    },
  ]).flat();
  const voice = Array.from({ length: turns }, (_, turnIndex) => ({
    turnIndex,
    status: "played",
    chunks: 1,
    playMs: 2000,
  }));
  const fields: Record<string, string | null> = {
    mime: "audio/webm",
    reason: "interview_complete",
    manifest: JSON.stringify(manifest),
    voice: JSON.stringify(voice),
    ...extra,
  };
  if (extra.chunked !== "true") {
    form.append("audio", new Blob([webm()], { type: "audio/webm" }), "call.webm");
    form.append("prospectAudio", new Blob([webm(2048, 9)], { type: "audio/webm" }), "p.webm");
  }
  for (const [key, value] of Object.entries(fields)) if (value !== null) form.append(key, value);
  return form;
}
const end = async (app: App, id: string, form: FormData) => {
  const res = await app.request(`/api/s/${id}/end`, { method: "POST", body: form });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

async function booked(app: App, name = "Ada") {
  const { id } = (await (await start(app, name)).json()) as { id: string };
  let last: Awaited<ReturnType<typeof say>> | undefined;
  for (const [i, line] of BOOKING.entries()) last = await say(app, id, i + 1, line);
  expect(last?.endReason).toBe("interview_complete");
  return { id, turns: BOOKING.length + 1 };
}

async function signIn(app: App) {
  const form = new FormData();
  form.append("adminCode", ADMIN);
  const res = await app.request("/admin/login", { method: "POST", body: form });
  expect(res.status).toBe(303);
  return { cookie: (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "" };
}
const adminPost = async (app: App, path: string, fields: Record<string, string> = {}) =>
  app.request(path, {
    method: "POST",
    headers: { ...(await signIn(app)), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });

describe("one completed final", () => {
  it("counts a booked call once, refuses a second under the same name, and allows an audited retake", async () => {
    const { app, storage } = await harness();
    const call = await booked(app);
    const saved = await end(app, call.id, endForm(call.turns));
    expect(saved.body).toMatchObject({ receipt: "verified" });

    expect((await start(app, "  ADA ")).status).toBe(409);
    expect((await start(app, "Bea")).status).toBe(201);

    const refused = await adminPost(app, `/admin/sessions/${call.id}/retake`, { by: "Harold" });
    expect(refused.status).toBe(422);
    const retake = { by: "Harold", note: "Dropped line" };
    expect((await adminPost(app, `/admin/sessions/${call.id}/retake`, retake)).status).toBe(200);
    expect((await start(app)).status).toBe(201);
    const audit = await storage.getJson<{ entries: { action: string; actor: string }[] }>(
      "reliability/audit.json",
    );
    expect(audit?.value.entries).toContainEqual(
      expect.objectContaining({ action: "retake", actor: "Harold" }),
    );
  });

  it("keeps two overlapping calls but scores only the first to finish", async () => {
    const score = vi.fn<Scorer["score"]>(async () => card());
    const { app, storage } = await harness({ scorer: { score } });
    const first = await booked(app);
    const second = await booked(app);
    await end(app, first.id, endForm(first.turns));
    await end(app, second.id, endForm(second.turns));
    expect(score).toHaveBeenCalledTimes(1);
    const state = await storage.getJson<SessionState>(`sessions/${second.id}/state.json`);
    expect(state?.value.duplicateFinal).toBe(true);
    expect(state?.value.audio).toBeDefined();
  });

  it("keeps the name of the model that scored the call", async () => {
    const { app, storage } = await harness({
      scorer: { model: "model-a", score: async () => card() },
    });
    const call = await booked(app);
    await end(app, call.id, endForm(call.turns));
    const saved = await storage.getJson<ScoreCard>(`sessions/${call.id}/scorecard.json`);
    expect(saved?.value.scoredBy).toBe("model-a");
  });

  it("applies to the pilot call too when the voice harness is on", async () => {
    const { app, storage } = await harness();
    expect((await start(app, "Ada", null)).status).toBe(201);
    await claimFinal(storage, "pilot", "Ada", "x".repeat(22), START);
    expect((await start(app, "Ada", null)).status).toBe(409);
  });

  it("does not score a dropped line, and lets the candidate take the call again", async () => {
    const score = vi.fn<Scorer["score"]>(async () => card());
    const { app, storage, worker, clock } = await harness({ scorer: { score } });
    const { id } = (await (await start(app)).json()) as { id: string };
    await checkIn(app, id);
    await say(app, id, 1, BOOKING[0] as string);
    clock.now += 34_000;
    const form = () => endForm(2, { reason: "candidate_ended", line: "dropped" });
    expect((await end(app, id, form())).body).toMatchObject({ redo: true });
    expect((await end(app, id, form())).body).toMatchObject({ redo: true });
    expect(await worker.adopt()).toEqual([]);
    expect(score).not.toHaveBeenCalled();
    expect(await finalClaim(storage, roofing.id, "Ada")).toBeNull();
    const page = await app.request(`/r/${id}`, { headers: await signIn(app) });
    const shown = await page.text();
    expect(shown).toContain("Line dropped, can redo");
    expect(shown).toContain("The line dropped before the call was finished");
    expect(shown).toContain("We heard nothing from their browser for 34 seconds");
    expect(shown).toContain("the candidate can take the call again");

    const again = await booked(app);
    expect((await end(app, again.id, endForm(again.turns))).body.redo).toBeUndefined();
    expect(score).toHaveBeenCalledTimes(1);
    expect((await start(app)).status).toBe(409);
  });

  it("leaves a drop the server never saw to a person, with no redo", async () => {
    const score = vi.fn<Scorer["score"]>(async () => card());
    const { app, worker, clock } = await harness({ scorer: { score } });
    const { id } = (await (await start(app)).json()) as { id: string };
    await checkIn(app, id);
    await say(app, id, 1, BOOKING[0] as string);
    clock.now += 2000;
    await checkIn(app, id);
    clock.now += 1000;
    const form = endForm(2, { reason: "candidate_ended", line: "dropped" });
    const saved = await end(app, id, form);
    expect(saved.body.redo).toBeUndefined();
    expect(saved.body.checking).toBe(true);
    expect((await start(app)).status).toBe(409);
    expect(await worker.adopt()).toEqual([]);
    expect(score).not.toHaveBeenCalled();
    const page = await app.request(`/r/${id}`, { headers: await signIn(app) });
    const shown = await page.text();
    expect(shown).toContain("says the line dropped, but we saw no sign of it");
    expect(shown).toContain("press Score this call or Allow retake");

    expect((await adminPost(app, `/admin/sessions/${id}/score`)).status).toBe(200);
    await worker.sweep(true);
    expect(score).toHaveBeenCalledTimes(1);
    const retake = { by: "Harold", note: "It did drop" };
    expect((await adminPost(app, `/admin/sessions/${id}/retake`, retake)).status).toBe(200);
    expect((await start(app)).status).toBe(201);
  });

  it("leaves a gap while the candidate only waited to a person, and never on the page's word alone", async () => {
    const score = vi.fn<Scorer["score"]>(async () => card());
    const { app, storage, worker, clock } = await harness({ scorer: { score } });
    const call = async (name: string, quietMs: number) => {
      const { id } = (await (await start(app, name)).json()) as { id: string };
      await checkIn(app, id);
      await say(app, id, 1, BOOKING[0] as string);
      clock.now += quietMs;
      await checkIn(app, id);
      clock.now += 1000;
      const saved = await end(app, id, endForm(2, { reason: "candidate_ended", line: "gap" }));
      return { id, body: saved.body };
    };

    const invented = await call("Bea", 2000);
    expect(invented.body.checking).toBeUndefined();
    const held = await storage.getJson<SessionState>(`sessions/${invented.id}/state.json`);
    expect(held?.value.line).toBe("held");
    expect(score).toHaveBeenCalledTimes(1);

    const { id, body } = await call("Ada", 34_000);
    expect(body).toMatchObject({ checking: true });
    expect(body.redo).toBeUndefined();
    expect(await worker.adopt()).toEqual([]);
    expect(score).toHaveBeenCalledTimes(1);
    expect((await start(app)).status).toBe(409);
    const page = await app.request(`/r/${id}`, { headers: await signIn(app) });
    const shown = await page.text();
    expect(shown).toContain("The line was gone for 34 seconds while the candidate was waiting");
    expect(shown).toContain("press Score this call or Allow retake");

    const retake = { by: "Reviewer", note: "Line was gone" };
    expect((await adminPost(app, `/admin/sessions/${id}/retake`, retake)).status).toBe(200);
    expect((await start(app)).status).toBe(201);
    expect((await adminPost(app, `/admin/sessions/${id}/score`)).status).toBe(200);
    await worker.process(id);
    expect(score).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["line_not_heard", { status: "failed" }],
    ["prospect_cut_off", { status: "interrupted", playMs: 200 }],
  ])(
    "holds the name for a person after a gap, even when the call also had %s, and frees it without one",
    async (reason, patch) => {
      const score = vi.fn<Scorer["score"]>(async () => card());
      const { app, worker, clock } = await harness({ scorer: { score } });
      const voice = JSON.stringify(
        [0, 1].map((turnIndex) => ({ turnIndex, chunks: 1, playMs: 2000, ...patch })),
      );
      const call = async (name: string, line: string, quietMs: number) => {
        const { id } = (await (await start(app, name)).json()) as { id: string };
        await checkIn(app, id);
        await say(app, id, 1, BOOKING[0] as string);
        clock.now += quietMs;
        await checkIn(app, id);
        const form = endForm(2, { reason: "candidate_ended", line, voice });
        const { body } = await end(app, id, form);
        expect(body).toMatchObject({ receipt: "incomplete", incompleteReasons: [reason] });
        return { id, body };
      };

      const spoiled = await call("Bea", "held", 2000);
      expect(spoiled.body.checking).toBeUndefined();
      expect((await start(app, "Bea")).status).toBe(201);
      const redo = await call("Cy", "dropped", 34_000);
      expect(redo.body.redo).toBe(true);
      expect((await start(app, "Cy")).status).toBe(201);

      const waiting = await call("Ada", "gap", 34_000);
      expect(waiting.body.checking).toBe(true);
      expect((await start(app)).status).toBe(409);
      expect(score).not.toHaveBeenCalled();
      expect((await adminPost(app, `/admin/sessions/${waiting.id}/score`)).status).toBe(200);
      await worker.process(waiting.id);
      expect(score).toHaveBeenCalledTimes(1);
      const retake = { by: "Reviewer", note: "Line was gone" };
      const path = `/admin/sessions/${waiting.id}/retake`;
      expect((await adminPost(app, path, retake)).status).toBe(200);
      expect((await start(app)).status).toBe(201);
    },
  );

  it("lets a whole room of calls on one connection check in and still be saved", async () => {
    const { app, clock } = await harness();
    const sameRoom = { "x-forwarded-for": "203.0.113.9" };
    const ids = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        const started = await start(app, `Candidate ${i}`);
        return ((await started.json()) as { id: string }).id;
      }),
    );
    await say(app, ids[0] as string, 1, BOOKING[0] as string);
    const refused: number[] = [];
    for (let beat = 0; beat < 30; beat++) {
      for (const id of ids) {
        const { status } = await app.request(`/api/s/${id}/here`, {
          method: "POST",
          headers: sameRoom,
        });
        if (status !== 204) refused.push(status);
      }
      clock.now += 2000;
    }
    const saved = await app.request(`/api/s/${ids[0]}/end`, {
      method: "POST",
      headers: sameRoom,
      body: endForm(2, { reason: "candidate_ended", line: "dropped" }),
    });
    expect(refused).toEqual([]);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ checking: true });
  });

  it("only takes a check-in for a call that exists", async () => {
    const { app } = await harness();
    expect((await checkIn(app, "x".repeat(22))).status).toBe(404);
    expect((await checkIn(app, "nope")).status).toBe(404);
  });

  it("uses up the final when the candidate hangs up", async () => {
    const { app } = await harness();
    const { id } = (await (await start(app)).json()) as { id: string };
    await say(app, id, 1, BOOKING[0] as string);
    const saved = await end(app, id, endForm(2, { reason: "candidate_ended", line: "held" }));
    expect(saved.body.redo).toBeUndefined();
    expect((await start(app)).status).toBe(409);
    const page = await app.request(`/r/${id}`, { headers: await signIn(app) });
    expect(await page.text()).toContain("The candidate ended the call");
  });

  it("does not believe a drop on a call the prospect had already ended", async () => {
    const { app } = await harness();
    const call = await booked(app);
    const saved = await end(app, call.id, endForm(call.turns, { line: "dropped" }));
    expect(saved.body.redo).toBeUndefined();
    expect((await start(app)).status).toBe(409);
  });

  it("does not use up the final on a recording that failed its checks", async () => {
    const { app } = await harness();
    const call = await booked(app);
    const lost = endForm(call.turns);
    lost.delete("prospectAudio");
    expect((await end(app, call.id, lost)).body).toMatchObject({
      receipt: "incomplete",
      incompleteReasons: ["prospect_dual_track_missing"],
    });
    expect((await start(app)).status).toBe(201);
  });
});

describe("the recording receipt", () => {
  it("does not score or count a call where the prospect kept being cut off", async () => {
    const score = vi.fn<Scorer["score"]>(async () => card());
    const { app } = await harness({ scorer: { score } });
    const { id } = (await (await start(app)).json()) as { id: string };
    await say(app, id, 1, BOOKING[0] as string);
    const voice = [0, 1].map((turnIndex) => ({
      turnIndex,
      status: "interrupted",
      chunks: 1,
      playMs: turnIndex * 202,
    }));
    const form = endForm(2, { reason: "candidate_ended", voice: JSON.stringify(voice) });
    expect((await end(app, id, form)).body).toMatchObject({
      receipt: "incomplete",
      incompleteReasons: ["prospect_cut_off"],
    });
    expect(score).not.toHaveBeenCalled();
    expect((await start(app)).status).toBe(201);
    const page = await app.request(`/r/${id}`, { headers: await signIn(app) });
    expect(await page.text()).toContain(
      "cut off, by other sound or by the candidate talking over them",
    );
  });

  it("takes the spoken yes from the server transcript, never from the browser's claim", async () => {
    const { app } = await harness();
    const { id } = (await (await start(app)).json()) as { id: string };
    await say(app, id, 1, BOOKING[0] as string);
    const claimed = await end(
      app,
      id,
      endForm(2, { candidateConfirmed: "true", reason: "interview_complete" }),
    );
    expect(claimed.body).toMatchObject({
      receipt: "incomplete",
      incompleteReasons: ["candidate_confirmation_missing"],
    });
  });

  it("scores a candidate who never booked, because the call itself is complete", async () => {
    const score = vi.fn<Scorer["score"]>(async () => card(3));
    const { app } = await harness({ scorer: { score } });
    const { id } = (await (await start(app)).json()) as { id: string };
    await say(app, id, 1, BOOKING[0] as string);
    const saved = await end(app, id, endForm(2, { reason: "candidate_ended" }));
    expect(saved.body).toMatchObject({ receipt: "verified" });
    expect(score).toHaveBeenCalledTimes(1);
  });

  it("names a failed line, a cut-off goodbye and a silent line, and says so on the review page", async () => {
    const outcomes = (turns: number, index: number, patch: object) =>
      JSON.stringify(
        Array.from({ length: turns }, (_, turnIndex) => ({
          turnIndex,
          status: "played",
          chunks: 1,
          playMs: 2000,
          ...(turnIndex === index ? patch : {}),
        })),
      );
    const cases: [Record<string, string>, string][] = [
      [{ voice: outcomes(5, 1, { status: "failed" }) }, "line_not_heard"],
      [{ voice: outcomes(5, 4, { status: "interrupted" }) }, "final_line_not_played"],
      [
        { trackCheck: JSON.stringify({ decoded: true, durationMs: 25_000, silentTurns: [2] }) },
        "prospect_line_silent_in_recording",
      ],
      [
        {
          trackCheck: JSON.stringify({
            decoded: true,
            durationMs: 25_000,
            missingProspectTurns: [2],
          }),
        },
        "prospect_line_missing_from_main_recording",
      ],
    ];
    for (const [extra, reason] of cases) {
      const { app } = await harness();
      const call = await booked(app);
      const saved = await end(app, call.id, endForm(call.turns, extra));
      expect(saved.body.incompleteReasons, reason).toContain(reason);
      const page = await app.request(`/r/${call.id}`, { headers: await signIn(app) });
      expect(await page.text()).toContain(reason);
    }
  });

  it("lets the candidate talk over a middle line without failing the recording", async () => {
    const { app } = await harness();
    const call = await booked(app);
    const voice = Array.from({ length: call.turns }, (_, turnIndex) => ({
      turnIndex,
      status: turnIndex === 2 ? "interrupted" : "played",
      chunks: 1,
      playMs: turnIndex === 2 ? 600 : 2000,
    }));
    const saved = await end(app, call.id, endForm(call.turns, { voice: JSON.stringify(voice) }));
    expect(saved.body).toMatchObject({ receipt: "verified" });
  });

  it("never claims a compressed recording was decoded by the server", async () => {
    const { app, storage } = await harness();
    const call = await booked(app);
    await end(app, call.id, endForm(call.turns));
    const state = await storage.getJson<SessionState>(`sessions/${call.id}/state.json`);
    expect(state?.value.recordingCheck).toEqual({ decodedBy: "none" });
    const page = await app.request(`/r/${call.id}`, { headers: await signIn(app) });
    expect(await page.text()).toContain("Nobody has decoded the recording");
  });

  it("keeps the client's script as it was when the call started", async () => {
    const definitions = new Map([[roofing.id, roofing]]);
    const { app } = await harness({ definitions });
    const { id } = (await (await start(app)).json()) as { id: string };
    definitions.delete(roofing.id);
    const reply = await say(app, id, 1, BOOKING[0] as string);
    expect(reply.text).not.toBe("");
  });
});

describe("chunked recording upload", () => {
  const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const send = (app: App, uploadId: string, index: number, total: number, bytes: Uint8Array) =>
    app.request(`/api/uploads/${uploadId}/chunks/${index}`, {
      method: "POST",
      headers: {
        "x-access-code": CODE,
        "x-total-chunks": String(total),
        "x-chunk-sha256": sha(bytes),
      },
      body: new Uint8Array(bytes),
    });

  it("resumes after a gap and saves exactly the bytes that were recorded", async () => {
    const { app, storage } = await harness();
    const put = vi.spyOn(storage, "put");
    const putJson = vi.spyOn(storage, "putJson");
    const call = await booked(app);
    const main = webm(9000, 3);
    const track = webm(3000, 5);
    const parts = [main.slice(0, 4000), main.slice(4000, 8000), main.slice(8000)];
    await send(app, call.id, 0, 3, parts[0] as Uint8Array);
    await send(app, call.id, 2, 3, parts[2] as Uint8Array);
    await send(app, `${call.id}.prospect`, 0, 1, track);
    const written = [...put.mock.calls, ...putJson.mock.calls]
      .map(([key]) => key)
      .filter((key) => key.startsWith("reliability/uploads/"));
    expect(new Set(written).size).toBe(3);
    expect(written).toHaveLength(3);
    const early = await end(app, call.id, endForm(call.turns, { chunked: "true" }));
    expect(early).toMatchObject({
      status: 409,
      body: { error: "upload_incomplete", missing: [1] },
    });

    await send(app, call.id, 1, 3, parts[1] as Uint8Array);
    const saved = await end(app, call.id, endForm(call.turns, { chunked: "true" }));
    expect(saved.body).toMatchObject({ receipt: "verified" });
    const kept = await storage.read?.(`sessions/${call.id}/audio.webm`);
    expect(sha(kept?.bytes ?? new Uint8Array())).toBe(sha(main));
    const keptTrack = await storage.read?.(`sessions/${call.id}/prospect-audio.webm`);
    expect(sha(keptTrack?.bytes ?? new Uint8Array())).toBe(sha(track));
    expect(await storage.list("reliability/uploads/")).toEqual([]);
    expect((await send(app, call.id, 0, 3, parts[0] as Uint8Array)).status).toBe(409);
  });

  it("refuses no code, an unknown call, an oversized chunk and a changed chunk", async () => {
    const { app } = await harness();
    const { id } = (await (await start(app)).json()) as { id: string };
    const bytes = webm(2000);
    const bare = await app.request(`/api/uploads/${id}/chunks/0`, { method: "POST", body: bytes });
    expect(bare.status).toBe(403);
    expect((await send(app, "z".repeat(22), 0, 1, bytes)).status).toBe(404);
    expect((await send(app, "../../sessions/x", 0, 1, bytes)).status).toBe(404);
    expect((await send(app, id, 0, 2, new Uint8Array(600 * 1024))).status).toBe(413);
    expect((await send(app, id, 0, 2, bytes)).status).toBe(200);
    expect((await send(app, id, 0, 2, webm(2000, 1))).status).toBe(422);
  });
});

describe("who can open a recording", () => {
  it("shows a candidate a receipt, and no transcript, score or audio", async () => {
    const { app } = await harness();
    const call = await booked(app);
    await end(app, call.id, endForm(call.turns));
    const page = await app.request(`/r/${call.id}`);
    expect(page.status).toBe(200);
    const text = await page.text();
    expect(text).toContain("Recording received");
    expect(text).not.toContain("Scorecard");
    expect(text).not.toContain(BOOKING[0]);
    for (const part of ["audio", "prospect-audio", "transcript.json", "scorecard.json"]) {
      expect((await app.request(`/r/${call.id}/${part}`)).status, part).toBe(403);
    }
  });

  it("opens page and audio, and no scorecard, for a review link, for that call only", async () => {
    const { app, clock, storage } = await harness();
    const call = await booked(app);
    await end(app, call.id, endForm(call.turns));
    const other = await booked(app, "Bea");
    await end(app, other.id, endForm(other.turns));
    const made = await adminPost(app, `/admin/sessions/${call.id}/grant`, { by: "Rhieza" });
    const { url } = (await made.json()) as { url: string };
    const link = new URL(url);
    const opened = await app.request(link.pathname + link.search);
    expect(opened.status).toBe(303);
    expect(opened.headers.get("location")).toBe(`/r/${call.id}`);
    const set = opened.headers.get("set-cookie") ?? "";
    expect(set).toMatch(/HttpOnly; SameSite=Lax/);
    const headers = { cookie: set.split(";")[0] ?? "" };
    const shown = await (await app.request(`/r/${call.id}`, { headers })).text();
    expect(shown).toContain(BOOKING[0]);
    expect(shown).not.toContain("Scorecard");
    expect((await app.request(`/r/${call.id}/audio`, { headers })).status).toBe(302);
    expect((await app.request(`/r/${call.id}/scorecard.json`, { headers })).status).toBe(404);
    expect((await app.request(`/r/${other.id}/audio`, { headers })).status).toBe(403);
    const tampered = `${link.pathname}?reviewer=${link.searchParams.get("reviewer")}x`;
    expect((await app.request(tampered)).status).toBe(403);
    const old = signReviewerGrant(
      {
        reviewer: "Rhieza",
        tenantId: "rhino",
        sessionId: call.id,
        revision: "r0",
        expiresAt: Date.now() + 60_000,
        readOnly: true,
      },
      GRANT_SECRET,
    );
    const chosen = `${link.pathname}?reviewer=${old}&tenant=rhino&revision=r0`;
    expect((await app.request(chosen)).status).toBe(403);
    const parts = ["", "/audio", "/prospect-audio", "/transcript.json", "/scorecard.json"];
    await Promise.all(
      [...parts, ...parts].map((part) => app.request(`/r/${call.id}${part}`, { headers })),
    );
    const audit = await storage.getJson<{ entries: { action: string; detail?: string }[] }>(
      "reliability/audit.json",
    );
    const reads = audit?.value.entries.filter((entry) => entry.action === "read") ?? [];
    expect(new Set(reads.map((entry) => entry.detail))).toEqual(
      new Set(["page", "audio", "prospect-audio", "transcript"]),
    );
    expect(reads.length).toBe(10);
    expect(clock.now).toBe(START);
  });

  it("keeps the admin code out of every page and link, and refuses it in a URL", async () => {
    const { app } = await harness();
    expect((await app.request(`/admin?code=${ADMIN}`)).status).toBe(403);
    const headers = await signIn(app);
    for (const path of ["/admin", "/admin/new", `/admin/definitions/${roofing.id}`]) {
      const res = await app.request(path, { headers });
      expect(res.status, path).toBe(200);
      expect(await res.text(), path).not.toContain(ADMIN);
    }
    const crossSite = await app.request("/admin/retention/prune", {
      method: "POST",
      headers: { ...headers, origin: "https://evil.example" },
    });
    expect(crossSite.status).toBe(403);
    const forged = { cookie: "admin_session=9999999999.AAAA" };
    expect((await app.request("/admin", { headers: forged })).status).toBe(403);
  });

  it("locks out code guessing by the address the proxy saw, not one the caller made up", async () => {
    const { app } = await harness();
    const guess = (i: number, ip = "203.0.113.9") =>
      app.request("/api/sessions", {
        ...json({ code: `guess-${i}`, name: "Ada" }),
        headers: { "content-type": "application/json", "x-forwarded-for": `10.0.0.${i}, ${ip}` },
      });
    const statuses = [];
    for (let i = 0; i < 17; i++) statuses.push((await guess(i)).status);
    expect(statuses.slice(0, 15)).toEqual(Array(15).fill(403));
    expect(statuses.slice(15)).toEqual([429, 429]);
    expect((await guess(1, "198.51.100.4")).status).toBe(403);
    const context = (headers: Record<string, string>) =>
      ({ req: { header: (name: string) => headers[name] } }) as Parameters<typeof clientIp>[0];
    const spoofed = context({ "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "2.2.2.2" });
    expect(clientIp(spoofed, true)).toBe("1.1.1.1");
    expect(clientIp(spoofed, false)).toBe("2.2.2.2");
  });

  it("allows the recording player to load audio from the storage host and its own script", async () => {
    const base = await harness();
    const storage = Object.assign(Object.create(base.storage) as FsStorage, {
      mediaOrigin: "https://bucket.example.com",
    });
    const { app } = await harness({ storage });
    const res = await app.request("/healthz");
    const policy = res.headers.get("content-security-policy") ?? "";
    expect(policy).toContain("media-src 'self' blob: https://bucket.example.com");
    const page = await (await app.request("/admin/new", { headers: await signIn(app) })).text();
    const script = /<script>([\s\S]*?)<\/script>/.exec(page)?.[1] ?? "";
    const digest = createHash("sha256").update(script).digest("base64");
    expect(policy).toContain(`'sha256-${digest}'`);
  });
});

describe("a live call and its neighbours", () => {
  const wrong = (app: App, i: number) =>
    app.request("/api/sessions", {
      ...json({ code: `guess-${i}`, name: "Eve" }),
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" },
    });
  const speech = (app: App, session: string | null, code = CODE) => {
    const form = new FormData();
    form.append("code", code);
    form.append("text", "Hello?");
    if (session) form.append("session", session);
    return app.request("/api/speech", {
      method: "POST",
      body: form,
      headers: { "x-forwarded-for": "203.0.113.9" },
    });
  };

  it("goes on when someone else on the same connection is locked out", async () => {
    const { app } = await harness();
    const { id } = (await (await start(app)).json()) as { id: string };
    for (let i = 0; i < 15; i++) await wrong(app, i);
    expect((await wrong(app, 16)).status).toBe(429);
    expect((await speech(app, null)).status).toBe(429);
    expect((await speech(app, id)).status).toBe(200);
    const headers = { "x-forwarded-for": "203.0.113.9" };
    const form = new FormData();
    form.append("audio", new Blob([BOOKING[0] as string]), "t.webm");
    form.append("turnIndex", "1");
    form.append("clientMs", "1");
    const said = await app.request(`/api/s/${id}/turn`, { method: "POST", body: form, headers });
    expect(said.status).toBe(200);
  });

  it("goes on when its client is switched off half way", async () => {
    const { app, storage } = await harness({ definitions: new Map() });
    await new DefinitionStore(storage).saveDraft(roofing, "client-code", "material");
    await adminPost(app, `/admin/definitions/${roofing.id}/activate`);
    const begun = await app.request(
      "/api/sessions",
      json({ code: "client-code", name: "Ada", definitionId: roofing.id }),
    );
    const { id } = (await begun.json()) as { id: string };
    await adminPost(app, `/admin/definitions/${roofing.id}/deactivate`);
    expect((await say(app, id, 1, BOOKING[0] as string)).text).not.toBe("");
    expect((await speech(app, id, "client-code")).status).toBe(200);
    expect((await speech(app, id, "other-code")).status).toBe(403);
    const again = json({ code: "client-code", name: "Bea", definitionId: roofing.id });
    expect((await app.request("/api/sessions", again)).status).toBe(422);
  });

  it("counts the finals a name has started, for the reviewer to see", async () => {
    const { app } = await harness();
    await start(app);
    await start(app, "ada");
    const call = await booked(app);
    await end(app, call.id, endForm(call.turns));
    const page = await app.request(`/r/${call.id}`, { headers: await signIn(app) });
    expect(await page.text()).toContain("3, counting finals started and left");
  });
});

describe("scoring that survives failures", () => {
  it("queues a finished final whose job was never written", async () => {
    const { app, storage, maintenance } = await harness();
    const call = await booked(app);
    const real = storage.putJson.bind(storage);
    const broken = vi.spyOn(storage, "putJson").mockImplementation(async (key, ...rest) => {
      if (key.startsWith("reliability/scoring/")) throw new Error("storage down");
      return real(key, ...rest);
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const first = await app.request(`/api/s/${call.id}/end`, {
      method: "POST",
      body: endForm(call.turns),
    });
    expect(first.status).toBe(500);
    broken.mockRestore();
    await maintenance.run();
    const scored = await storage.getJson<ScoreCard>(`sessions/${call.id}/scorecard.json`);
    expect(scored?.value.status).toBe("scored");
  });

  it("queues it again when the browser repeats its last request", async () => {
    const { app, storage, worker } = await harness();
    const call = await booked(app);
    await end(app, call.id, endForm(call.turns));
    await storage.delete?.(`reliability/scoring/${call.id}.json`);
    await storage.delete?.(`sessions/${call.id}/scorecard.json`);
    expect((await end(app, call.id, endForm(call.turns))).body).toMatchObject({
      receipt: "verified",
    });
    await worker.process(call.id);
    expect(await storage.getJson(`sessions/${call.id}/scorecard.json`)).not.toBeNull();
  });

  it("retries a provider failure later, then keeps the good card", async () => {
    const score = vi
      .fn<Scorer["score"]>()
      .mockResolvedValueOnce({
        ...card(),
        status: "unavailable",
        overallScore: null,
        recommendation: null,
        unavailableReason: "overloaded",
        retryable: true,
      })
      .mockResolvedValue(card(8));
    const { app, storage, worker, clock } = await harness({ scorer: { score } });
    const call = await booked(app);
    await end(app, call.id, endForm(call.turns));
    const read = async () =>
      (await storage.getJson<ScoreCard>(`sessions/${call.id}/scorecard.json`))?.value;
    expect((await read())?.status).toBe("unavailable");
    expect(await worker.sweep()).toEqual([]);
    clock.now += 60_000;
    expect(await worker.sweep()).toEqual([call.id]);
    expect(await read()).toMatchObject({ status: "scored", overallScore: 8 });
    clock.now += DAY;
    expect(await worker.sweep()).toEqual([]);
    expect(score).toHaveBeenCalledTimes(2);
  });

  it("picks up a job that a restart cut off, once its lease has run out", async () => {
    const stuck = vi.fn<Scorer["score"]>(() => new Promise<ScoreCard>(() => undefined));
    const before = await harness({ scorer: { score: stuck } });
    const call = await booked(before.app);
    expect((await end(before.app, call.id, endForm(call.turns))).body).toMatchObject({
      scoring: "queued",
    });
    const after = await harness({ dir: before.dir });
    after.clock.now += 60_000;
    expect(await after.worker.sweep()).toEqual([]);
    after.clock.now += SCORING_LEASE_MS;
    expect(await after.worker.sweep()).toEqual([call.id]);
    const saved = await after.storage.getJson<ScoreCard>(`sessions/${call.id}/scorecard.json`);
    expect(saved?.value.status).toBe("scored");
    expect(saved?.value.definitionRevision).toMatch(/^acme-roofing-sdr@[0-9a-f]{12}$/);
  });

  it("keeps a human override, and its history, through a later score", async () => {
    const { app, storage, worker } = await harness();
    const call = await booked(app);
    await end(app, call.id, endForm(call.turns));
    const override = (recommendation: string, note: string) =>
      adminPost(app, `/admin/sessions/${call.id}/override`, { recommendation, note, by: "Harold" });
    expect((await override("hold", "")).status).toBe(422);
    expect((await override("hold", "Weak opener")).status).toBe(200);
    expect((await override("advance", "Listened again")).status).toBe(200);
    await adminPost(app, `/admin/sessions/${call.id}/score`);
    await worker.process(call.id);
    const saved = await storage.getJson<ScoreCard>(`sessions/${call.id}/scorecard.json`);
    expect(saved?.value.humanOverride?.recommendation).toBe("advance");
    expect(saved?.value.overrideHistory?.map((entry) => entry.note)).toEqual([
      "Weak opener",
      "Listened again",
    ]);
    expect(saved?.value.recommendation).toBe("advance");
  });
});

describe("scheduled deletion", () => {
  it("deletes every kind of candidate data past its days and keeps the rest", async () => {
    const { app, storage, maintenance, clock } = await harness();
    const old = await booked(app);
    await end(app, old.id, endForm(old.turns));
    await app.request("/api/feedback", json({ sessionId: old.id, satisfaction: 5, comment: "ok" }));
    await putChunkDurable(storage, old.id, 2, 0, webm(), digestOf(webm()), clock.now);
    clock.now += 60 * DAY;
    const recent = await booked(app, "Bea");
    await end(app, recent.id, endForm(recent.turns));

    clock.now += 31 * DAY;
    const report = await maintenance.run();
    expect(report.deleted).toBeGreaterThan(5);
    expect(await storage.list(`sessions/${old.id}/`)).toEqual([]);
    const rest = (await storage.list("reliability/")).join("\n");
    expect(rest).not.toContain(old.id);
    expect(await finalClaim(storage, roofing.id, "Ada")).toBeNull();
    expect(await finalClaim(storage, roofing.id, "Bea")).not.toBeNull();
    expect(await storage.list(`sessions/${recent.id}/`)).toContain(
      `sessions/${recent.id}/audio.webm`,
    );
    const audit = await storage.getJson<{ entries: { action: string }[] }>(
      "reliability/audit.json",
    );
    expect(audit?.value.entries.some((entry) => entry.action === "retention_prune")).toBe(true);
  });

  it("finishes a deletion that was cut off half way", async () => {
    const { app, storage, clock } = await harness();
    const call = await booked(app);
    await end(app, call.id, endForm(call.turns));
    clock.now += 91 * DAY;
    let calls = 0;
    const flaky = Object.assign(Object.create(storage) as FsStorage, {
      list: (prefix: string) => storage.list(prefix),
      getJson: (key: string) => storage.getJson(key),
      delete: async (key: string) => {
        if (++calls === 3) throw new Error("network");
        await storage.delete?.(key);
      },
    });
    await expect(pruneRetention(flaky, clock.now, 90)).rejects.toThrow("network");
    await pruneRetention(storage, clock.now, 90);
    expect(await storage.list(`sessions/${call.id}/`)).toEqual([]);
  });

  it("does not touch a scoring job or a claim for a live call", async () => {
    const { app, storage, clock } = await harness();
    const { id } = (await (await start(app)).json()) as { id: string };
    await enqueueScoringDurable(storage, id, true, clock.now);
    await pruneRetention(storage, clock.now + 2 * DAY, 90);
    expect(await storage.list("reliability/scoring/")).toHaveLength(1);
  });
});

describe("feedback and readiness", () => {
  it("takes feedback once, only for a call that ended", async () => {
    const { app } = await harness();
    const send = (sessionId: string) =>
      app.request("/api/feedback", json({ sessionId, satisfaction: 4, comment: "fine" }));
    expect((await send("nope")).status).toBe(422);
    expect((await send("z".repeat(22))).status).toBe(404);
    const call = await booked(app);
    expect((await send(call.id)).status).toBe(404);
    await end(app, call.id, endForm(call.turns));
    expect((await send(call.id)).status).toBe(200);
    expect((await send(call.id)).status).toBe(409);
  });

  it("answers not ready, and names what is missing", async () => {
    const { app } = await harness({ readinessProblems: ["TTS: no real voice is set"] });
    for (const path of ["/readyz", "/ready"]) {
      const res = await app.request(path);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ready: false, problems: ["TTS: no real voice is set"] });
    }
  });

  it("stops practice at the daily cap", async () => {
    const { app } = await harness({ practiceTurnsPerDay: 1 });
    const practice = (await (await app.request("/api/practice", json({ code: CODE }))).json()) as {
      state: unknown;
    };
    const turn = (path = "/api/practice/turn") => {
      const form = new FormData();
      form.append("early", "head-start-1");
      form.append("audio", new Blob(["hello"], { type: "audio/webm" }), "t.webm");
      form.append("clientMs", "1");
      form.append("code", CODE);
      form.append("state", JSON.stringify(practice.state));
      return app.request(path, { method: "POST", body: form });
    };
    expect((await turn("/api/practice/early")).status).toBe(204);
    expect((await turn()).status).toBe(200);
    expect((await turn()).status).toBe(429);
  });
});

function digestOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
