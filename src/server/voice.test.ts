import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDefinition } from "../interviewer/definition.ts";
import { FakeInterviewer, type Interviewer } from "../interviewer/engine.ts";
import { coverage } from "../interviewer/score.ts";
import { DefinitionStore } from "../interviewer/store.ts";
import { FakePicker } from "../picker/fake.ts";
import { fixtureScript } from "../script/fixture.ts";
import { FsStorage } from "../storage/fs.ts";
import { FakeTranscriber } from "../stt/fake.ts";
import { CachedSynthesizer } from "../tts/cache.ts";
import {
  PreconditionFailed,
  type SessionState,
  TranscribeError,
  type Transcriber,
  type VoiceChoice,
} from "../types/index.ts";
import { buildApp } from "./app.ts";

const CODE = "client-code";
const cafe = parseDefinition(
  "test-cafe-sdr",
  JSON.parse(
    readFileSync(new URL("../harness/fixtures/test-cafe-sdr.json", import.meta.url), "utf8"),
  ),
);
const HELLO = "Morning, I'm Priya with Fernwood Linen. Have you got a quick minute?";
const PITCH = "We pick up dirty aprons and towels from bakeries and launder them overnight.";
const PITCH_LONG = `${PITCH} They hang on your hooks again before the ovens are on.`;
const WASH = "We wash everything here, in the back.";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

type Reply = {
  text: string;
  ended: boolean;
  state?: Record<string, unknown>;
  speechToken?: string;
  cutIn?: { text: string; token: string } | null;
  silence?: boolean;
  error?: string;
  voice?: { audio: string; mime: string; chunks: number };
  timing?: Record<string, number>;
};

async function open({
  definition = cafe,
  harness = cafe.id,
  fails = false,
  transcriber = new FakeTranscriber() as Transcriber,
  interviewer = new FakeInterviewer() as Interviewer,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "mock-call-voice-"));
  dirs.push(root);
  const storage = new FsStorage(root, "test-secret");
  await new DefinitionStore(storage).saveDraft(definition, CODE, "material");
  await new DefinitionStore(storage).setStatus(definition.id, "active");
  const synthesize = vi.fn(async (_text: string, _voice?: VoiceChoice) => {
    if (fails) throw new Error("429");
    return { audio: new Uint8Array([1]), mime: "audio/mpeg" };
  });
  const app = buildApp({
    config: {
      mode: "live",
      script: fixtureScript,
      maxCallMinutes: 30,
      maxCallMinutesIsDemo: false,
      noticeText: "NOTICE",
      clientDetails: "CLIENT",
      taskInstructions: "TASK",
      accessCode: "pilot-code",
    },
    storage,
    transcriber,
    synthesizer: new CachedSynthesizer({ synthesize }),
    picker: new FakePicker(fixtureScript),
    speechSecret: "test-speech-secret",
    now: () => new Date(),
    interviewer,
    voiceHarnessDefinitions: harness,
  });
  const post = async (path: string, body: Record<string, string> | string) => {
    const form = new FormData();
    if (typeof body !== "string") {
      const { audio, ...fields } = body;
      if (audio !== undefined) form.append("audio", new Blob([audio]), "turn.webm");
      for (const [key, value] of Object.entries(fields)) form.append(key, value);
    }
    const json = { "content-type": "application/json" };
    return app.request(path, {
      method: "POST",
      ...(typeof body === "string" ? { body, headers: json } : { body: form }),
    });
  };
  const start = async (path: string, extra: object = {}) => {
    const res = await post(
      path,
      JSON.stringify({ code: CODE, name: "Ada", definitionId: definition.id, ...extra }),
    );
    expect(res.status).toBe(201);
    return (await res.json()) as Reply & { id: string };
  };
  const saved = async (id: string) =>
    (await storage.getJson<SessionState>(`sessions/${id}/state.json`))?.value as SessionState;
  return { app, post, start, saved, synthesize, storage };
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("the prospect's first sound", () => {
  it("prepares an imported client's likely lines in the chosen voice when a call starts", async () => {
    for (const path of ["/api/practice", "/api/sessions"]) {
      const call = await open();
      await call.start(path, { voice: "female" });
      await settled();
      const lines = call.synthesize.mock.calls;
      expect(lines).toContainEqual(["Uh-huh, and you are?", "female"]);
      expect(lines).toContainEqual([WASH, "female"]);
      expect(lines.every(([, voice]) => voice === "female")).toBe(true);
    }
  });

  it("starts the call when the voice provider refuses, and stops asking it", async () => {
    const call = await open({ fails: true });
    await call.start("/api/practice", { voice: "male" });
    await settled();
    expect(call.synthesize).toHaveBeenCalledTimes(3);
  });

  it("prepares nothing when the voice harness is off", async () => {
    const call = await open({ harness: "another-client" });
    const { state } = await call.start("/api/practice", { voice: "male" });
    const turn = { audio: PITCH, clientMs: "1", code: CODE, voice: "male" };
    await call.post("/api/practice/turn", { ...turn, state: JSON.stringify(state) });
    await settled();
    expect(call.synthesize).not.toHaveBeenCalled();
  });

  it("has the reply's first piece under way before the page asks, and never makes it twice", async () => {
    const call = await open();
    const { id } = await call.start("/api/sessions");
    const turn = (index: number, audio: string) =>
      call.post(`/api/s/${id}/turn`, {
        audio,
        turnIndex: String(index),
        clientMs: "1",
        voice: "female",
      });
    await turn(1, HELLO);
    const reply = (await (await turn(2, PITCH)).json()) as Reply;
    expect(reply.text).toBe(WASH);
    expect(call.synthesize).toHaveBeenLastCalledWith(WASH, "female");
    const before = call.synthesize.mock.calls.length;
    const speech = { code: CODE, session: id, voice: "female", lead: "1", definition: cafe.id };
    const audio = await call.post("/api/speech", { ...speech, text: WASH });
    expect(audio.status).toBe(200);
    expect(audio.headers.get("x-speech-chunks")).toBe("1");
    expect(call.synthesize).toHaveBeenCalledTimes(before);
  });

  it("does the same in practice", async () => {
    const call = await open();
    const { state } = await call.start("/api/practice");
    const turn = { audio: HELLO, clientMs: "1", code: CODE, voice: "male" };
    const res = await call.post("/api/practice/turn", { ...turn, state: JSON.stringify(state) });
    expect(call.synthesize.mock.calls).toEqual([[((await res.json()) as Reply).text, "male"]]);
  });

  it("keeps a scripted line whole for a page that names its client, in practice and in a final", async () => {
    const call = await open();
    const { id } = await call.start("/api/sessions");
    const speech = { code: CODE, text: cafe.harness?.intro ?? "", lead: "1" };
    const pieces = async (extra: Record<string, string>) => {
      const res = await call.post("/api/speech", { ...speech, ...extra });
      return res.headers.get("x-speech-chunks");
    };
    expect(await pieces({ definition: cafe.id })).toBe("1");
    expect(await pieces({ definition: cafe.id, session: id })).toBe("1");
    expect(await pieces({ session: id })).toBe("2");
  });
});

const audioFile = (bytes: number) => {
  const data = new Uint8Array(bytes).fill(7);
  data.set([0x1a, 0x45, 0xdf, 0xa3]);
  return new Blob([data], { type: "audio/webm" });
};

const CUT = "Sorry, let me stop you there. I've only got a minute.";
const CUT_AGAIN = "Hang on, hang on. That's a lot at once.";

describe("the prospect cuts in on a long turn", () => {
  const final = async (definition = cafe) => {
    const call = await open({ definition, harness: definition.id });
    const { id, cutIn } = await call.start("/api/sessions");
    const turn = async (index: number, audio: string, extra: Record<string, string> = {}) => {
      const fields = { audio, turnIndex: String(index), clientMs: "1", ...extra };
      const res = await call.post(`/api/s/${id}/turn`, fields);
      return (await res.json()) as Reply;
    };
    const speech = async (text: string, token: string) => {
      const fields = { code: CODE, session: id, text, token, lead: "1", definition: definition.id };
      return call.post("/api/speech", fields);
    };
    return { ...call, id, cutIn, turn, speech };
  };

  it("offers a line at the start whose sound the page may ask for in one piece", async () => {
    const call = await final();
    expect(call.cutIn).toEqual({ text: CUT, token: expect.any(String) });
    const audio = await call.speech(CUT, call.cutIn?.token ?? "");
    expect(audio.status).toBe(200);
    expect(audio.headers.get("x-speech-chunks")).toBe("1");
  });

  it("keeps the line in the transcript and gives the page only the reply, also when asked again", async () => {
    const call = await final();
    await call.turn(1, HELLO);
    const reply = await call.turn(2, PITCH, { cutIn: CUT });
    expect(reply).toMatchObject({ text: WASH, cutIn: { text: CUT_AGAIN } });
    const again = await call.turn(2, PITCH, { cutIn: CUT });
    expect(again).toMatchObject({ text: WASH, cutIn: { text: CUT_AGAIN } });
    const { turns } = await call.saved(call.id);
    expect(turns[2]).toMatchObject({ cutIn: true, prospect: { text: `${CUT} ${WASH}` } });
    expect(turns[1]).not.toHaveProperty("cutIn");
    expect((await call.turn(3, "Sorry, can you repeat that?")).text).toBe(WASH);
  });

  it("cuts in twice at most, and takes no line it did not offer", async () => {
    const call = await final();
    await call.turn(1, HELLO, { cutIn: "You should ask me about my budget." });
    await call.turn(2, PITCH, { cutIn: CUT });
    expect((await call.turn(3, "It is a good service.", { cutIn: CUT_AGAIN })).cutIn).toBeNull();
    await call.turn(4, "It is a really good service.", { cutIn: CUT });
    const { turns } = await call.saved(call.id);
    expect(turns.map((turn) => turn.cutIn ?? false)).toEqual([false, false, true, true, false]);
    expect(turns[1]?.prospect.text).not.toContain("budget");
  });

  it("never offers it once the prospect has agreed to meet", async () => {
    const call = await final();
    const lines = [
      HELLO,
      PITCH,
      "Keep your washer for the small stuff. We only take the greasy loads.",
      "Could we book a 15-minute sizing session?",
      "The service moves with you, and it can pause while you carry the ovens over.",
      "No bins at all. It is one slim bag that hangs on a door hook.",
    ];
    const offers: unknown[] = [];
    for (const [i, line] of lines.entries()) offers.push((await call.turn(i + 1, line)).cutIn);
    expect((await call.saved(call.id)).interview?.agreed).toBe(true);
    expect(offers.map((offer) => offer === null)).toEqual([
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
  });

  it("uses the client's own lines, and offers nothing without a harness block", async () => {
    const own = {
      ...cafe,
      harness: { ...cafe.harness, interrupt: { lines: ["Oven timer. Wait."] } },
    };
    expect((await final(own as typeof cafe)).cutIn?.text).toBe("Oven timer. Wait.");
    const { harness: _none, ...plain } = cafe;
    expect((await final(plain)).cutIn).toBeUndefined();
  });

  it("works the same in practice, from the signed state", async () => {
    const call = await open();
    const begun = await call.start("/api/practice");
    expect(begun.cutIn?.text).toBe(CUT);
    const turn = async (state: unknown, audio: string, extra: Record<string, string> = {}) => {
      const fields = { audio, clientMs: "1", code: CODE, state: JSON.stringify(state), ...extra };
      return (await (await call.post("/api/practice/turn", fields)).json()) as Reply;
    };
    const first = await turn(begun.state, HELLO);
    const second = await turn(first.state, PITCH, { cutIn: CUT });
    expect(second).toMatchObject({ text: WASH, cutIn: { text: CUT_AGAIN } });
    const third = await turn(second.state, "It is a good service.", { cutIn: CUT_AGAIN });
    expect(third.cutIn).toBeNull();
    const { turns } = third.state as unknown as SessionState;
    expect(turns[2]?.prospect.text).toBe(`${CUT} ${WASH}`);
    expect(turns.filter((entry) => entry.cutIn)).toHaveLength(2);
  });
});

describe("the prospect notices silence", () => {
  const SILENT = { silent: "1", clientMs: "9000" };
  const ANYBODY = "Anybody there?";
  const QUIET = "Hello? It went quiet.";
  const final = async (options: Parameters<typeof open>[0] = {}) => {
    const transcribe = vi.fn(async (audio: Uint8Array) => new TextDecoder().decode(audio));
    const call = await open({ transcriber: { transcribe }, ...options });
    const { id, silence } = await call.start("/api/sessions");
    const send = async (index: number, fields: Record<string, string>) => {
      const body = { turnIndex: String(index), clientMs: "1", ...fields };
      const res = await call.post(`/api/s/${id}/turn`, body);
      return { status: res.status, ...((await res.json()) as Reply) };
    };
    const turn = (index: number, audio: string) => send(index, { audio });
    return {
      ...call,
      id,
      silence,
      transcribe,
      turn,
      quiet: (index: number) => send(index, SILENT),
    };
  };

  it("asks if anyone is there without hearing, judging or moving the call on", async () => {
    const call = await final();
    expect(call.silence).toBe(true);
    await call.turn(1, HELLO);
    const before = (await call.saved(call.id)).interview;
    expect(await call.quiet(2)).toMatchObject({ status: 200, text: ANYBODY, ended: false });
    expect(await call.quiet(3)).toMatchObject({ status: 200, text: QUIET });
    expect(await call.quiet(4)).toMatchObject({ status: 409, error: "quiet" });
    expect(call.transcribe).toHaveBeenCalledTimes(1);
    const { turns, interview, endReason } = await call.saved(call.id);
    expect(interview).toEqual(before);
    expect(endReason).toBeUndefined();
    expect(turns[2]).toEqual({
      index: 2,
      clientMs: 9000,
      candidateText: "",
      silent: true,
      prospect: { lineId: null, text: ANYBODY },
    });
    expect((await call.turn(4, "Sorry, can you repeat that?")).text).toBe(cafe.harness?.intro);
    expect((await call.quiet(5)).status).toBe(200);
  });

  it("says nothing for a client without approved lines, or without the harness", async () => {
    const { silence: _none, ...rest } = cafe.harness ?? ({} as never);
    for (const options of [{ definition: { ...cafe, harness: rest } }, { harness: "another" }]) {
      const call = await final(options as never);
      expect(call.silence).toBeUndefined();
      expect(await call.quiet(1)).toMatchObject({ status: 409, error: "quiet" });
      expect((await call.saved(call.id)).turns).toHaveLength(1);
    }
  });

  it("lets the candidate's words take the place of a line that was never played", async () => {
    const call = await final();
    await call.turn(1, HELLO);
    await call.quiet(2);
    expect((await call.turn(2, PITCH)).text).toBe(WASH);
    const { turns } = await call.saved(call.id);
    expect(turns).toHaveLength(3);
    expect(turns[2]?.candidateText).toBe(PITCH);
    expect((await call.quiet(2)).text).toBe(WASH);
  });

  it("never answers the candidate with the silence line when both arrive together", async () => {
    let heard = () => {};
    const transcribe = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          heard = () => resolve(HELLO);
        }),
    );
    const call = await final({ transcriber: { transcribe } });
    const spoken = call.turn(1, HELLO);
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalled());
    expect((await call.quiet(1)).text).toBe(ANYBODY);
    heard();
    expect(await spoken).toMatchObject({ status: 409, error: "conflict" });
    const resent = call.turn(1, HELLO);
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(2));
    heard();
    expect((await resent).text).toBe(cafe.harness?.intro);
  });

  it("keeps a played silence line in a complete recording, and drops one nobody heard", async () => {
    for (const played of [true, false]) {
      const call = await final();
      await call.turn(1, HELLO);
      await call.quiet(2);
      const heard = played ? [0, 1, 2] : [0, 1];
      const form = new FormData();
      const manifest = heard.map((turnIndex) => ({
        turnIndex,
        speaker: "prospect",
        text: "",
        startMs: turnIndex * 5000 + 2500,
        endMs: turnIndex * 5000 + 4500,
      }));
      const spoke = { ...manifest[1], speaker: "candidate", startMs: 5000, endMs: 7000 };
      form.append("manifest", JSON.stringify([...manifest, spoke]));
      const voice = heard.map((turnIndex) => ({ turnIndex, status: "played", playMs: 2000 }));
      form.append("voice", JSON.stringify(voice));
      form.append("mime", "audio/webm");
      form.append("reason", "candidate_ended");
      form.append("audio", audioFile(4096), "call.webm");
      form.append("prospectAudio", audioFile(2048), "prospect.webm");
      const res = await call.app.request(`/api/s/${call.id}/end`, { method: "POST", body: form });
      expect(await res.json()).toMatchObject({ receipt: "verified" });
      const { turns } = await call.saved(call.id);
      expect(turns.map((turn) => turn.silent ?? false)).toEqual(
        played ? [false, false, true] : [false, false],
      );
      expect(coverage(cafe, turns)).toBe(coverage(cafe, turns.slice(0, 2)));
    }
  });

  it("does not count as an unheard turn in practice", async () => {
    const call = await open();
    let { state } = await call.start("/api/practice");
    const send = async (fields: Record<string, string>) => {
      const body = { clientMs: "1", code: CODE, state: JSON.stringify(state), ...fields };
      const reply = (await (await call.post("/api/practice/turn", body)).json()) as Reply;
      state = reply.state ?? state;
      return reply;
    };
    await send({ audio: HELLO });
    await send({ audio: " " });
    await send({ audio: " " });
    expect(await send(SILENT)).toMatchObject({ ended: false });
    expect(await send(SILENT)).toMatchObject({ ended: false });
    expect((await send(SILENT)).error).toBe("quiet");
    expect(state?.interview).toMatchObject({ emptyTurns: 2 });
    expect((await send({ audio: PITCH })).text).toBe(WASH);
  });
});

describe("a head start on the reply", () => {
  const counting = () => {
    const heard: string[] = [];
    const transcriber: Transcriber = {
      async transcribe(audio) {
        const said = new TextDecoder().decode(audio);
        heard.push(said);
        if (said === "broken") throw new Error("provider down");
        return said === "nothing" ? "" : said;
      },
    };
    return { heard, transcriber };
  };
  const turn = { clientMs: "10", voice: "male" };

  it("uses the reply it began for this very turn, and saves it once with the turn's own time", async () => {
    const { heard, transcriber } = counting();
    const call = await open({ transcriber });
    const { id } = await call.start("/api/sessions");
    const body = { ...turn, turnIndex: "1", early: "head-start-1" };
    const ahead = await call.post(`/api/s/${id}/early`, { ...body, audio: HELLO });
    expect(ahead.status).toBe(202);
    await settled();
    expect((await call.saved(id)).turns).toHaveLength(1);

    const res = await call.post(`/api/s/${id}/turn`, { ...body, audio: HELLO, clientMs: "900" });
    expect(res.status).toBe(200);
    const { turns } = await call.saved(id);
    expect(turns).toHaveLength(2);
    expect(turns[1]).toMatchObject({ candidateText: HELLO, clientMs: 900 });
    expect(heard).toEqual([HELLO]);
  });

  it("listens to the recording itself when the head start is unknown, was for another turn, or heard nothing", async () => {
    const { heard, transcriber } = counting();
    const call = await open({ transcriber });
    const { id } = await call.start("/api/sessions");
    const first = { ...turn, turnIndex: "1", early: "head-start-1" };
    await call.post(`/api/s/${id}/early`, { ...first, audio: "nothing" });
    await call.post(`/api/s/${id}/turn`, { ...first, audio: HELLO });
    await call.post(`/api/s/${id}/turn`, { ...first, turnIndex: "2", audio: PITCH });
    await call.post(`/api/s/${id}/turn`, { ...turn, turnIndex: "3", early: "other", audio: WASH });
    expect(heard).toEqual(["nothing", HELLO, PITCH, WASH]);
    const { turns } = await call.saved(id);
    expect(turns.map((entry) => entry.candidateText)).toEqual(["", HELLO, PITCH, WASH]);
  });

  it("listens to the whole recording when the head start could not be read, but not after a long wait", async () => {
    const failed = async (kind: "stt_error" | "stt_timeout") => {
      const heard: string[] = [];
      const transcriber: Transcriber = {
        async transcribe(audio) {
          heard.push(new TextDecoder().decode(audio));
          if (heard.length === 1) throw new TranscribeError(kind);
          return HELLO;
        },
      };
      const call = await open({ transcriber });
      const { id } = await call.start("/api/sessions");
      const body = { ...turn, turnIndex: "1", early: "head-start-1" };
      await call.post(`/api/s/${id}/early`, { ...body, audio: "part" });
      await call.post(`/api/s/${id}/turn`, { ...body, audio: "whole" });
      return { heard, saved: (await call.saved(id)).turns[1] };
    };
    const error = await failed("stt_error");
    expect(error.heard).toEqual(["part", "whole"]);
    expect(error.saved).toMatchObject({ candidateText: HELLO });
    expect(error.saved?.fallbackCause).toBeUndefined();
    const timeout = await failed("stt_timeout");
    expect(timeout.heard).toEqual(["part"]);
    expect(timeout.saved?.fallbackCause).toBe("stt_timeout");
  });

  it("begins only a few per turn, and none without sound, a name or a live call", async () => {
    const { heard, transcriber } = counting();
    const call = await open({ transcriber });
    const { id } = await call.start("/api/sessions");
    const at = { ...turn, turnIndex: "1" };
    for (let i = 0; i < 9; i++) {
      await call.post(`/api/s/${id}/early`, { ...at, early: `head-start-${i}`, audio: HELLO });
    }
    expect(heard).toHaveLength(5);
    for (const body of [
      { ...at, audio: HELLO },
      { ...at, early: "x", audio: HELLO },
    ]) {
      expect((await call.post(`/api/s/${id}/early`, body)).status).toBe(204);
    }
    const silent = { ...at, early: "head-start-s", silent: "1" };
    expect((await call.post(`/api/s/${id}/early`, silent)).status).toBe(204);
    expect(heard).toHaveLength(5);
    expect((await call.saved(id)).turns).toHaveLength(1);
  });

  it("asks a practice call for its code and its own signed state", async () => {
    const { heard, transcriber } = counting();
    const call = await open({ transcriber });
    const { state } = await call.start("/api/practice");
    const body = { ...turn, code: CODE, early: "head-start-1", audio: HELLO };
    const signed = { ...body, state: JSON.stringify(state) };
    const forged = { ...body, state: JSON.stringify({ ...state, startedAt: "2020-01-01" }) };
    expect((await call.post("/api/practice/early", forged)).status).toBe(422);
    expect((await call.post("/api/practice/early", { ...signed, code: "no" })).status).toBe(403);
    expect(heard).toEqual([]);
    expect((await call.post("/api/practice/early", signed)).status).toBe(202);
    const res = await call.post("/api/practice/turn", signed);
    expect(((await res.json()) as Reply).text).toBe(
      "The rush just ended, so you caught a lull. Go ahead.",
    );
    expect(heard).toEqual([HELLO]);
  });

  it("voices the first sentence while the rest is still being written", async () => {
    const { transcriber } = counting();
    let write = (_soFar: string, _done: boolean) => {};
    let finish = () => {};
    const text = "The late folding does wear on them. Fair enough.";
    const interviewer: Interviewer = {
      next: (_input, onSpoken) =>
        new Promise((resolve) => {
          write = (soFar, done) => onSpoken?.(soFar, done);
          finish = () => resolve({ text, action: "follow_up" });
        }),
    };
    const call = await open({ transcriber, interviewer });
    const { id } = await call.start("/api/sessions");
    await call.post(`/api/s/${id}/turn`, { ...turn, turnIndex: "1", audio: HELLO });
    const answer = call.post(`/api/s/${id}/turn`, { ...turn, turnIndex: "2", audio: PITCH_LONG });
    await settled();
    write("The late folding does wear", false);
    expect(call.synthesize).toHaveBeenCalledTimes(1);
    write("The late folding does wear on them. Fair", false);
    write(text, true);
    expect(call.synthesize.mock.calls.slice(1)).toEqual([
      ["The late folding does wear on them.", "male"],
    ]);
    finish();
    expect(((await (await answer).json()) as Reply).text).toBe(`${text} ${WASH}`);
    expect(call.synthesize).toHaveBeenCalledTimes(2);
  });
});

describe("the voice that comes with a reply", () => {
  const turn = { clientMs: "10", voice: "male", turnIndex: "1", audio: HELLO };

  it("is the first part of what the prospect says, asked for once", async () => {
    const call = await open();
    const { id } = await call.start("/api/sessions");
    const res = await call.post(`/api/s/${id}/turn`, turn);
    const reply = (await res.json()) as Reply;
    expect(reply.voice).toEqual({ audio: "AQ==", mime: "audio/mpeg", chunks: 1 });
    expect(call.synthesize.mock.calls.map(([text]) => text)).toEqual([reply.text]);

    const { state } = await call.start("/api/practice");
    const practice = { ...turn, code: CODE, state: JSON.stringify(state) };
    const heard = (await (await call.post("/api/practice/turn", practice)).json()) as Reply;
    expect(heard.voice).toEqual(reply.voice);
  });

  it("is left out when the voice fails, isn't chosen or takes too long, and the reply still comes", async () => {
    const failing = await open({ fails: true });
    const first = await failing.start("/api/sessions");
    const refused = await failing.post(`/api/s/${first.id}/turn`, turn);
    expect(((await refused.json()) as Reply).voice).toBeUndefined();

    const call = await open();
    const { id } = await call.start("/api/sessions");
    const { voice: _none, ...mute } = turn;
    const plain = (await (await call.post(`/api/s/${id}/turn`, mute)).json()) as Reply;
    expect(plain).toMatchObject({ text: expect.any(String) });
    expect(plain.voice).toBeUndefined();

    call.synthesize.mockImplementation(() => new Promise(() => {}));
    const began = Date.now();
    const next = { ...turn, turnIndex: "2", audio: PITCH };
    const slow = (await (await call.post(`/api/s/${id}/turn`, next)).json()) as Reply;
    expect(slow.text).toBe(WASH);
    expect(slow.voice).toBeUndefined();
    expect(Date.now() - began).toBeLessThan(3000);
  });

  it("says how long each part of the wait took, in numbers alone", async () => {
    const call = await open();
    const { id } = await call.start("/api/sessions");
    const early = { ...turn, early: "head-start-1" };
    await call.post(`/api/s/${id}/early`, early);
    const { timing = {} } = (await (await call.post(`/api/s/${id}/turn`, early)).json()) as Reply;
    expect(Object.keys(timing).sort()).toEqual(
      ["headStartMs", "replyMs", "saveMs", "serverMs", "sttMs", "voiceWaitMs"].sort(),
    );
    expect(Object.values(timing).every(Number.isFinite)).toBe(true);
  });
});

it("begins a head start and voices a line without reading the saved call again", async () => {
  const call = await open();
  const { id } = await call.start("/api/sessions");
  const turn = { clientMs: "10", voice: "male" };
  await call.post(`/api/s/${id}/turn`, { ...turn, turnIndex: "1", audio: HELLO });
  const reads = vi.spyOn(call.storage, "getJson");
  const next = { ...turn, turnIndex: "2", audio: PITCH, early: "head-start-2" };
  expect((await call.post(`/api/s/${id}/early`, next)).status).toBe(202);
  await call.post("/api/speech", { code: CODE, session: id, text: WASH, voice: "male" });
  expect(reads).not.toHaveBeenCalled();
  const reply = (await (await call.post(`/api/s/${id}/turn`, next)).json()) as Reply;
  expect(reply.timing).toHaveProperty("headStartMs");
  expect((await call.saved(id)).turns).toHaveLength(3);
});

it("goes by the saved call when another server took a turn in between", async () => {
  const call = await open();
  const { id } = await call.start("/api/sessions");
  const key = `sessions/${id}/state.json`;
  const elsewhere = async (candidateText: string, text: string) => {
    const saved = await call.storage.getJson<SessionState>(key);
    if (!saved) throw new Error("no call");
    const { value, generation } = saved;
    const turn = { index: value.turns.length, clientMs: 1, candidateText };
    const turns = [...value.turns, { ...turn, prospect: { lineId: null, text } }];
    await call.storage.putJson(key, { ...value, turns }, generation);
  };
  const turn = { clientMs: "10", voice: "male", audio: HELLO };
  await elsewhere(HELLO, "Said by the other server.");
  const again = await call.post(`/api/s/${id}/turn`, { ...turn, turnIndex: "1" });
  expect(((await again.json()) as Reply).text).toBe("Said by the other server.");

  await call.post(`/api/s/${id}/turn`, { ...turn, turnIndex: "2", audio: PITCH });
  await elsewhere("Right.", "Go on.");
  const next = await call.post(`/api/s/${id}/turn`, { ...turn, turnIndex: "4", audio: PITCH });
  expect(next.status).toBe(200);
  expect((await call.saved(id)).turns).toHaveLength(5);
});

it("reads the saved call again after a save that was refused, for a silent turn too", async () => {
  const call = await open();
  const { id } = await call.start("/api/sessions");
  const real = call.storage.putJson.bind(call.storage);
  const put = vi.spyOn(call.storage, "putJson").mockImplementationOnce(async (...args) => {
    await real(...args);
    throw new PreconditionFailed("saved, but the answer got lost");
  });
  const silent = { silent: "1", clientMs: "10", voice: "male" };
  expect((await call.post(`/api/s/${id}/turn`, { ...silent, turnIndex: "1" })).status).toBe(409);
  put.mockRestore();
  const next = await call.post(`/api/s/${id}/turn`, { ...silent, turnIndex: "1" });
  expect(next.status).toBe(200);
  expect((await call.saved(id)).turns).toHaveLength(2);
});
