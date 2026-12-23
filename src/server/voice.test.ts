import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDefinition } from "../interviewer/definition.ts";
import { FakeInterviewer } from "../interviewer/engine.ts";
import { DefinitionStore } from "../interviewer/store.ts";
import { FakePicker } from "../picker/fake.ts";
import { fixtureScript } from "../script/fixture.ts";
import { FsStorage } from "../storage/fs.ts";
import { FakeTranscriber } from "../stt/fake.ts";
import { CachedSynthesizer } from "../tts/cache.ts";
import type { SessionState, VoiceChoice } from "../types/index.ts";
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
};

async function open({ definition = cafe, harness = cafe.id, fails = false } = {}) {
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
    transcriber: new FakeTranscriber(),
    synthesizer: new CachedSynthesizer({ synthesize }),
    picker: new FakePicker(fixtureScript),
    speechSecret: "test-speech-secret",
    now: () => new Date(),
    interviewer: new FakeInterviewer(),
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
  return { post, start, saved, synthesize };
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
