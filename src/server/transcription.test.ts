import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SERVICE_CHECK_LINE, SERVICE_END_LINE } from "../harness/conversation.ts";
import type { InterviewDefinition } from "../interviewer/definition.ts";
import { FakeInterviewer } from "../interviewer/engine.ts";
import { FakePicker } from "../picker/fake.ts";
import { fixtureScript } from "../script/fixture.ts";
import { FsStorage } from "../storage/fs.ts";
import { FakeSynthesizer } from "../tts/fake.ts";
import { type SessionState, TranscribeError } from "../types/index.ts";
import { buildApp } from "./app.ts";

const CODE = "open-sesame";
const PITCH = "Hi, this is Ada from Acme Roofing, we help owners get storm damage paid for.";
const ANSWER = "That only covered hail, we also check the flashing and the gutters for free.";
const UNHEARD = "Sorry, I didn't catch that. Could you say that again?";
const down = () => new TranscribeError("stt_error", "Vendor answered 429: slow");
const slow = () => new TranscribeError("stt_timeout", "TimeoutError: slow");

const definition = (id: string, mode: "mock-call" | "interviewer"): InterviewDefinition => ({
  id,
  version: 1,
  client: { slug: "acme", name: "Acme" },
  role: "SDR",
  mode,
  demo: false,
  interviewer: { name: "Pat", tone: "busy polite", objective: "resist" },
  candidate: { title: "t", instructions: "i", recordingNotice: "n", clientDetails: "c" },
  maxCallMinutes: 10,
  opening: "Hello?",
  closing: "Okay, see you then.",
  questions: ["We already had the roof looked at after the hail.", "What would it cost?"].map(
    (text, i) => ({ id: `q${i}`, text, competencies: ["pitch"], probes: [], followUpBudget: 0 }),
  ),
  competencies: [
    {
      id: "pitch",
      label: "Pitch",
      weight: 1,
      anchors: { poor: "p", mixed: "m", good: "g", excellent: "e" },
    },
  ],
});
const roofing = definition("acme-roofing-sdr", "mock-call");
const screening = definition("acme-screening", "interviewer");

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function harness(plan: (string | Error)[]) {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  const dir = await mkdtemp(join(tmpdir(), "mock-call-stt-"));
  dirs.push(dir);
  const storage = new FsStorage(dir, "test-secret");
  const scored: string[] = [];
  const app = buildApp({
    config: {
      mode: "live",
      script: fixtureScript,
      maxCallMinutes: 30,
      maxCallMinutesIsDemo: false,
      noticeText: "NOTICE",
      clientDetails: "CLIENT",
      taskInstructions: "TASK",
      accessCode: CODE,
      retentionDays: 90,
    },
    storage,
    transcriber: {
      transcribe: async () => {
        const next = plan.shift();
        if (typeof next === "string") return next;
        throw next ?? new Error("nothing left to hear");
      },
    },
    synthesizer: new FakeSynthesizer(),
    picker: new FakePicker(fixtureScript),
    speechSecret: "test-speech-secret",
    definitions: new Map([roofing, screening].map((def) => [def.id, def])),
    interviewer: new FakeInterviewer(),
    scorer: {
      score: async (def) => {
        scored.push(def.id);
        throw new Error("scored");
      },
    },
    voiceHarnessDefinitions: roofing.id,
  });
  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const start = (def = roofing) =>
    post("/api/sessions", { code: CODE, name: "Ada", definitionId: def.id });
  const send = async (path: string, fields: Record<string, string>) => {
    const form = new FormData();
    form.append("audio", new Blob(["clip"], { type: "audio/webm" }), "turn.webm");
    form.append("mime", "audio/webm");
    form.append("clientMs", "1000");
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    return (await (await app.request(path, { method: "POST", body: form })).json()) as Record<
      string,
      unknown
    >;
  };
  const turn = (id: string, index: number, extra: Record<string, string> = {}) =>
    send(`/api/s/${id}/turn`, { turnIndex: String(index), ...extra });
  const saved = async (id: string) =>
    (await storage.getJson<SessionState>(`sessions/${id}/state.json`))?.value as SessionState;
  const end = async (id: string) => {
    const form = new FormData();
    const audio = new Uint8Array(4096).fill(7);
    audio.set([0x1a, 0x45, 0xdf, 0xa3]);
    form.append("audio", new Blob([audio], { type: "audio/webm" }), "call.webm");
    form.append("mime", "audio/webm");
    form.append("reason", "candidate_ended");
    const res = await app.request(`/api/s/${id}/end`, { method: "POST", body: form });
    return (await res.json()) as { incompleteReasons?: string[] };
  };
  const id = async (def = roofing) => ((await (await start(def)).json()) as { id: string }).id;
  return { end, id, post, saved, scored, send, start, turn };
}

describe("a final call when speech-to-text fails", () => {
  it.each([roofing, screening])(
    "stops on the third failure in a row, ungraded, with the final still open: $id",
    async (def) => {
      const h = await harness([PITCH, down(), slow(), down()]);
      const id = await h.id(def);
      await h.turn(id, 1);
      const before = (await h.saved(id)).interview;
      expect((await h.turn(id, 2)).text).toBe(UNHEARD);
      expect(await h.turn(id, 3)).toMatchObject({ text: SERVICE_CHECK_LINE, ended: false });
      const last = await h.turn(id, 4);
      expect(last).toMatchObject({ text: SERVICE_END_LINE, ended: true });
      expect(await h.turn(id, 4)).toMatchObject({ text: SERVICE_END_LINE, ended: true });
      const state = await h.saved(id);
      expect(state.turns.length).toBe(5);
      expect(state.interview).toEqual(before);
      expect((await h.end(id)).incompleteReasons).toContain("transcription_failed");
      expect((await h.saved(id)).harnessComplete).toBe(false);
      expect(h.scored).toEqual([]);
      expect((await h.start(def)).status).toBe(201);
    },
  );

  it.each([ANSWER, "", "Uh."])(
    "starts counting again after a turn it could read: %j",
    async (text) => {
      const h = await harness([PITCH, down(), down(), text, down(), down()]);
      const id = await h.id();
      for (const index of [1, 2, 3, 4]) await h.turn(id, index);
      expect((await h.turn(id, 5)).ended).toBe(false);
      expect(await h.turn(id, 6)).toMatchObject({ text: SERVICE_CHECK_LINE, ended: false });
    },
  );

  it("does not count a call the candidate gave up on after two failures", async () => {
    const h = await harness([PITCH, down(), down()]);
    const id = await h.id();
    for (const index of [1, 2, 3]) await h.turn(id, index);
    expect((await h.end(id)).incompleteReasons).toContain("transcription_failed");
    expect((await h.start()).status).toBe(201);
  });

  it("still counts a call that only lost its last words", async () => {
    const h = await harness([PITCH, ANSWER, down()]);
    const id = await h.id();
    for (const index of [1, 2]) await h.turn(id, index);
    await h.turn(id, 3, { last: "1" });
    expect((await h.end(id)).incompleteReasons ?? []).not.toContain("transcription_failed");
  });

  it("answers the same turn sent twice at once the same way, and counts it once", async () => {
    const h = await harness([PITCH, down(), down(), down()]);
    const id = await h.id();
    await h.turn(id, 1);
    const both = await Promise.all([h.turn(id, 2), h.turn(id, 2)]);
    expect(both.map((reply) => reply.text)).toEqual([UNHEARD, UNHEARD]);
    expect((await h.saved(id)).turns.length).toBe(3);
    expect((await h.turn(id, 3)).text).toBe(SERVICE_CHECK_LINE);
  });
});

describe("a practice call when speech-to-text fails", () => {
  it("stops on the third failure and says why, without blaming the microphone", async () => {
    const h = await harness([PITCH, down(), down(), down()]);
    const opened = await h.post("/api/practice", { code: CODE, definitionId: roofing.id });
    let { state } = (await opened.json()) as { state: unknown };
    const replies: Record<string, unknown>[] = [];
    for (let i = 0; i < 4; i++) {
      const reply = await h.send("/api/practice/turn", {
        code: CODE,
        state: JSON.stringify(state),
      });
      state = reply.state;
      replies.push(reply);
    }
    expect(replies.slice(1).map((reply) => reply.text)).toEqual([
      UNHEARD,
      SERVICE_CHECK_LINE,
      SERVICE_END_LINE,
    ]);
    expect(replies.at(-1)).toMatchObject({ ended: true, stopped: "transcription_failed" });
  });
});
