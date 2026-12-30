import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadCalls, SYNTHETIC_CALLS } from "../src/harness/calls.fixture.ts";
import { FakeInterviewer } from "../src/interviewer/engine.ts";
import { FakePicker } from "../src/picker/fake.ts";
import { fixtureScript } from "../src/script/fixture.ts";
import { buildApp } from "../src/server/app.ts";
import { FsStorage } from "../src/storage/fs.ts";
import { FakeTranscriber } from "../src/stt/fake.ts";
import { FakeSynthesizer } from "../src/tts/fake.ts";
import { SynthesizeError, TranscribeError } from "../src/types/index.ts";

const CODE = "open-sesame";
const CLIENT = {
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

class El extends EventTarget {
  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase();
    this.childNodes = [];
    this.dataset = {};
    this.style = {};
    this.attributes = {};
    Object.assign(this, { className: "", id: "", value: "", hidden: false, disabled: false });
    Object.assign(this, { checked: false, type: "", htmlFor: "", readOnly: false, maxLength: 0 });
    Object.assign(this, { autocomplete: "", placeholder: "", href: "", download: "" });
    this.classList = {
      remove: (name) => {
        this.className = this.className
          .split(" ")
          .filter((part) => part !== name)
          .join(" ");
      },
    };
  }
  append(...nodes) {
    this.childNodes.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.childNodes = nodes;
  }
  setAttribute(name, value) {
    this.attributes[name] = value;
  }
  get lastElementChild() {
    return this.childNodes[this.childNodes.length - 1];
  }
  get textContent() {
    return this.childNodes
      .map((node) => (node instanceof El ? node.textContent : String(node)))
      .join(" ");
  }
  set textContent(text) {
    this.childNodes = [text];
  }
  all(test) {
    return this.childNodes.flatMap((node) =>
      node instanceof El ? [...(test(node) ? [node] : []), ...node.all(test)] : [],
    );
  }
  querySelectorAll(selector) {
    return this.all((node) => node.className.split(" ").includes(selector.slice(1)));
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  focus() {}
  scrollIntoView() {}
  click() {
    this.dispatchEvent(new Event("click"));
  }
}

const twoParts = (text) => `${"You have reached me at a busy moment today. ".repeat(5)}${text}`;
const TWO_PARTS = {
  ...CLIENT,
  opening: twoParts(CLIENT.opening),
  questions: CLIENT.questions.map((question) => ({ ...question, text: twoParts(question.text) })),
};

const cleanups = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function openCall({
  speechFails,
  trackLevel = 0.3,
  breakUploads = false,
  client = CLIENT,
  hears = null,
  practice = false,
  noise = null,
  partWay = false,
  sttMs = 0,
  interviewer = new FakeInterviewer(),
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "mock-call-client-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const realTimeout = setTimeout;
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"],
    now: Date.parse("2026-12-23T10:00:00Z"),
  });
  const storage = new FsStorage(dir, "s");
  const fakeVoice = new FakeSynthesizer();
  const spoken = [];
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
    },
    storage,
    transcriber: hears
      ? {
          transcribe: async (audio) => {
            const said = new TextDecoder().decode(audio);
            room.transcribed.push(said);
            if (sttMs > 0) await new Promise((resolve) => setTimeout(resolve, sttMs));
            return hears(said);
          },
        }
      : new FakeTranscriber(),
    synthesizer: {
      synthesize: async (text, voice) => {
        spoken.push(text);
        if (speechFails?.(text, room)) throw speechFails(text, room);
        return fakeVoice.synthesize(text, voice);
      },
    },
    picker: new FakePicker(fixtureScript),
    speechSecret: "test-speech-secret",
    definitions: new Map([[client.id, client]]),
    interviewer,
    voiceHarnessDefinitions: CLIENT.id,
  });

  const room = {
    level: 0.0005,
    says: "",
    playing: 0,
    requests: [],
    inFlight: 0,
    lineMs: noise === "pausing" ? 400 : 1500,
    mics: 0,
    wired: [],
    steady: [],
    heardMs: 0,
    hiccup: null,
    voiceFailures: 0,
    silences: 0,
    sent: [],
    transcribed: [],
    partWaySeconds: 60,
    confirms: true,
  };
  const page = await (await app.request(`/call?code=${CODE}&definition=${CLIENT.id}`)).text();
  const root = new El("main");
  const cfg = new El("script");
  cfg.textContent = /id="cfg">([\s\S]*?)<\/script>/.exec(page)[1];
  const documentStub = new El("document");
  Object.assign(documentStub, {
    createElement: (tag) => new El(tag),
    getElementById: (id) => (id === "cfg" ? cfg : root),
    body: new El("body"),
    hidden: false,
  });

  class Recorder extends EventTarget {
    static isTypeSupported = (type) => type.startsWith("audio/webm");
    state = "inactive";
    mimeType = "audio/webm;codecs=opus";
    constructor(stream) {
      super();
      this.stream = stream;
    }
    start() {
      this.state = "recording";
      this.given = "";
    }
    rest() {
      const rest = room.says.slice(this.given.length);
      this.given = room.says;
      return rest;
    }
    requestData() {
      if (!partWay) throw new Error("not supported");
      const data = new Blob([this.rest()], { type: this.mimeType });
      queueMicrotask(() => this.dispatchEvent(Object.assign(new Event("dataavailable"), { data })));
    }
    stop() {
      this.state = "inactive";
      const bytes = new Uint8Array(this.stream.kind === "mix" ? 600_000 : 20_000).fill(7);
      bytes.set([0x1a, 0x45, 0xdf, 0xa3]);
      const data = new Blob([this.stream.kind === "turn" ? this.rest() : bytes], {
        type: this.mimeType,
      });
      const nothing = this.stream.kind === "prospect" && !room.wired.flat().includes("prospect");
      queueMicrotask(() => {
        if (!nothing) this.dispatchEvent(Object.assign(new Event("dataavailable"), { data }));
        this.dispatchEvent(new Event("stop"));
      });
    }
  }
  const node = (extra = {}) => ({ connect: (to) => to, ...extra });
  const kinds = ["mix", "prospect", "turn"];
  class Context {
    state = "running";
    destination = {};
    resume = async () => undefined;
    createAnalyser = () =>
      node({ fftSize: 64, getFloatTimeDomainData: (samples) => samples.fill(room.level) });
    createMediaStreamSource = () => node();
    createMediaElementSource = () => {
      const wired = [];
      room.wired.push(wired);
      return node({ connect: (to) => wired.push(to.stream?.kind ?? "speakers") });
    };
    decodeAudioData = async () => ({ duration: room.partWaySeconds });
    createDelay = () => node({ delayTime: { value: 0 } });
    createConstantSource = () =>
      node({
        offset: { value: 1 },
        connect: (to) => room.steady.push(to.stream.kind),
        start() {},
      });
    createMediaStreamDestination = () => node({ stream: { kind: kinds.shift() } });
  }
  const makeNoise = () => {
    room.level = 0.2;
    setTimeout(() => {
      room.level = 0.0005;
    }, 700);
  };
  class Player extends EventTarget {
    play() {
      if (noise === "playing") makeNoise();
      room.playing++;
      setTimeout(() => this.dispatchEvent(new Event("playing")), 40);
      this.end = setTimeout(() => {
        room.playing--;
        room.heardMs += room.lineMs;
        this.end = null;
        this.dispatchEvent(new Event("ended"));
      }, room.lineMs + 40);
      return Promise.resolve();
    }
    pause() {
      if (this.end) room.playing--;
      clearTimeout(this.end);
      this.end = null;
    }
  }
  class Offline {
    decodeAudioData = async (bytes) => {
      const kind = bytes.byteLength === 600_000 ? "mix" : "prospect";
      const wired = room.wired.every((to) => to.includes(kind));
      const seconds = kind === "mix" || room.steady.includes(kind) ? 60 : room.heardMs / 1000;
      return {
        duration: seconds,
        getChannelData: () => new Float32Array(8000 * seconds).fill(wired ? trackLevel : 0.01),
      };
    };
  }
  const track = Object.assign(new EventTarget(), {
    label: "Mic",
    getSettings: () => ({ deviceId: "m1" }),
    stop() {},
  });
  vi.stubGlobal("document", documentStub);
  vi.stubGlobal("location", { search: `?code=${CODE}` });
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      AudioContext: Context,
      OfflineAudioContext: Offline,
      confirm: () => room.confirms,
    }),
  );
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia: async () => {
        room.mics++;
        return { getAudioTracks: () => [track], getTracks: () => [track] };
      },
      enumerateDevices: async () => [],
    },
  });
  vi.stubGlobal("MediaRecorder", Recorder);
  vi.stubGlobal("Audio", Player);
  vi.stubGlobal("fetch", async (url, init) => {
    room.requests.push(url);
    room.sent.push([url, init?.body]);
    if (room.editsEnd && url.endsWith("/end")) init.body.set("line", "dropped");
    if (noise === "loading" && url === "/api/speech") {
      makeNoise();
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    if (noise === "pausing" && url === "/api/speech" && init.body.get("chunk") !== "0") {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      makeNoise();
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    if (room.dropsUpload && url.startsWith("/api/uploads/")) {
      room.dropsUpload = false;
      room.offline = true;
    }
    if (url.endsWith("/here") && room.answersLate) {
      const late = room.answersLate;
      room.answersLate = 0;
      const response = await app.request(url, init);
      await new Promise((done) => setTimeout(done, late));
      return response;
    }
    if (url.endsWith("/here")) {
      if (room.sleeping) await room.sleeping;
      if (room.slowCheckIns) await new Promise((done) => setTimeout(done, room.slowCheckIns));
    }
    if (room.slowLines && url === "/api/speech" && init.body.get("chunk") !== "0") {
      await new Promise((done) => setTimeout(done, room.slowLines));
    }
    if (room.offline) throw new TypeError("network");
    if (room.hiccup && url.endsWith(room.hiccup.url)) {
      const { status } = room.hiccup;
      room.hiccup = null;
      if (status === 429) return new Response("Rate exceeded.", { status });
      const { headers } = await app.request(url, init);
      const body = new ReadableStream({ start: (cut) => cut.error(new TypeError("cut off")) });
      return new Response(body, { headers });
    }
    if (room.refusesEnd && url.endsWith("/end")) return new Response("", { status: 403 });
    if (room.refuses && url.endsWith("/turn")) {
      const [status, error] = room.refuses;
      return new Response(JSON.stringify({ error }), { status });
    }
    if (room.hang && url.endsWith("/turn")) {
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    if (room.holdSilence && init?.body instanceof FormData && init.body.has("silent")) {
      room.silences++;
      await room.holdSilence;
    }
    if (breakUploads && url.startsWith("/api/uploads/")) throw new TypeError("network");
    room.inFlight++;
    try {
      const response = await app.request(url, init);
      if (url === "/api/speech" && response.status === 502) room.voiceFailures++;
      if (noise === "loading" && url.endsWith("/turn")) {
        const { voice: _late, ...reply } = await response.json();
        return Response.json(reply);
      }
      if (room.silenceEnds && init?.body instanceof FormData && init.body.has("silent")) {
        return Response.json({ ...(await response.json()), ...room.silenceEnds });
      }
      return response;
    } finally {
      room.inFlight--;
    }
  });

  vi.resetModules();
  await import("./call.js");

  const settle = async () => {
    for (let i = 0; i < 40; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      if (room.inFlight > 0) await new Promise((resolve) => realTimeout(resolve, 1));
      else if (i > 3) return;
    }
  };
  const wait = async (ms) => {
    for (let passed = 0; passed < ms; passed += 50) {
      await vi.advanceTimersByTimeAsync(50);
      await settle();
    }
  };
  const until = async (test, label) => {
    for (let i = 0; i < 4000; i++) {
      if (test()) return;
      await new Promise((resolve) => realTimeout(resolve, 1));
      await wait(50);
    }
    throw new Error(`never happened: ${label}; page says: ${root.textContent}`);
  };
  const button = (label) =>
    root.all((el) => el.tagName === "BUTTON" && el.textContent === label)[0];
  const press = async (label) => {
    const found = button(label);
    if (!found) throw new Error(`no button "${label}"; page says: ${root.textContent}`);
    if (found.disabled) throw new Error(`"${label}" is disabled`);
    found.click();
    await settle();
  };
  const tick = async (id) => {
    const box = root.all((el) => el.id === id)[0];
    box.checked = true;
    box.dispatchEvent(new Event("change"));
    await settle();
  };
  const talk = async (text, ms) => {
    room.says = text;
    room.level = 0.2;
    await wait(ms);
    room.level = 0.0005;
  };
  const speak = async (text, ms = 1600) => {
    const seen = root.querySelectorAll(".prospect-lines")[0].childNodes.length;
    await talk(text, ms);
    await until(
      () => root.querySelectorAll(".prospect-lines")[0]?.childNodes.length !== seen,
      `an answer to "${text}"`,
    );
  };
  const quiet = () => until(() => room.playing === 0, "the line to finish");
  const sleep = async (ms) => {
    let wake;
    room.sleeping = new Promise((_, reject) => {
      wake = () => reject(new TypeError("network"));
    });
    room.sleeping.catch(() => null);
    await wait(2000);
    const awake = performance.now.bind(performance);
    performance.now = () => awake() + ms;
    vi.setSystemTime(Date.now() + ms);
    await wait(2500);
    room.sleeping = null;
    wake();
    await wait(100);
  };

  const name = root.all((el) => el.id === "name")[0];
  name.value = "Ada";
  root
    .all((el) => el.tagName === "FORM")[0]
    .dispatchEvent(new Event("submit", { cancelable: true }));
  await tick("notice-tick");
  await press("Continue");
  await press("Allow microphone");
  room.level = 0.2;
  await wait(200);
  room.level = 0.0005;
  await press("Continue");
  if (practice) await press("Start practice call");
  else {
    await press("Make my final call");
    await tick("final-tick");
    await press("Start final call");
  }
  if (!noise) {
    await until(() => room.playing === 1, "the opening line");
    await quiet();
  }
  const saved = async () => {
    const key = (await storage.list("sessions/")).find((entry) => entry.endsWith("state.json"));
    return (await storage.getJson(key)).value;
  };
  const startAgain = async () => {
    const body = JSON.stringify({ code: CODE, name: "Ada", definitionId: client.id });
    const headers = { "content-type": "application/json" };
    return (await app.request("/api/sessions", { method: "POST", headers, body })).status;
  };
  return {
    startAgain,
    app,
    root,
    room,
    wait,
    until,
    press,
    talk,
    speak,
    quiet,
    sleep,
    saved,
    spoken,
    storage,
    track,
  };
}

const PITCH = "Hi, this is Ada from Acme Roofing, we help owners get storm damage paid for.";
const ANSWER = "That only covered hail, we also check the flashing and the gutters for free.";

describe("a final call in the browser client", () => {
  it("books hands free, ends on the goodbye, and saves a verified recording", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.quiet();
    await call.speak(ANSWER, 2500);
    await call.quiet();
    await call.speak("Can we meet Thursday at 10am?");
    await call.quiet();
    await call.speak("Yes, that works.", 350);
    await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
    const text = call.root.textContent;
    expect(text).toContain("Paste this link into your Paid Test document.");
    expect(text).not.toContain("undefined");
    expect(text).not.toContain("part of the sound is missing");

    const state = await call.saved();
    expect(state.endReason).toBe("interview_complete");
    expect(state.harnessIncompleteReasons).toEqual([]);
    expect(state.harnessComplete).toBe(true);
    expect(state.recordingCheck).toMatchObject({
      decodedBy: "browser",
      silentTurns: [],
      missingProspectTurns: [],
    });
    expect(call.room.wired).toEqual(state.voice.map(() => ["speakers", "mix", "prospect"]));
    expect(state.voice.every((line) => line.status === "played")).toBe(true);
    const audio = await call.storage.read(state.audio.key);
    expect(audio.bytes.byteLength).toBe(600_000);
    expect(call.room.requests.filter((url) => url.includes("/chunks/")).length).toBe(4);
  }, 30_000);

  it("keeps every line in its place in the prospect's own recording, through the silences", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.quiet();
    await call.wait(8000);
    await call.speak(ANSWER, 2500);
    await call.quiet();
    await call.press("End Call");
    await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
    const state = await call.saved();
    expect(state.voice.map((line) => line.status)).toEqual(["played", "played", "played"]);
    expect(state.recordingCheck.silentTurns).toEqual([]);
    expect(state.harnessIncompleteReasons).toEqual([]);
  }, 30_000);

  it.each([
    ["a line", "a busy host", "/api/speech", 429],
    ["a line", "a reply cut off halfway", "/api/speech", 200],
    ["an answer", "a busy host", "/turn", 429],
    ["an answer", "a reply cut off halfway", "/turn", 200],
  ])(
    "sends for %s again by itself after %s, and the receipt stays whole",
    async (_what, _why, url, status) => {
      const call = await openCall({ client: url === "/api/speech" ? TWO_PARTS : CLIENT });
      call.room.hiccup = { url, status };
      await call.speak(PITCH, 2500);
      await call.until(() => call.room.playing === 1, "the reply");
      await call.quiet();
      expect(call.room.hiccup).toBe(null);
      await call.press("End Call");
      await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
      const state = await call.saved();
      expect(state.voice.map((line) => line.status)).toEqual(["played", "played"]);
      expect(state.harnessIncompleteReasons).toEqual([]);
      expect(state.line).toBe("held");
    },
    30_000,
  );

  it("measures the wait from the candidate's last sound, with each part of it", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.quiet();
    await call.press("End Call");
    await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
    const { manifest } = await call.saved();
    const line = manifest.find((entry) => entry.speaker === "prospect" && entry.turnIndex === 1);
    const heard = manifest.find((entry) => entry.speaker === "candidate");
    expect(line.latency.endpointMs).toBeGreaterThanOrEqual(900);
    expect(line.latency.speechEndToFirstAudioMs).toBeGreaterThanOrEqual(line.latency.endpointMs);
    expect(line.latency).toHaveProperty("sttMs");
    expect(line.startMs - heard.endMs).toBe(line.latency.speechEndToFirstAudioMs);
    expect(heard.endMs - heard.startMs).toBeGreaterThan(2000);
    expect(heard.endMs - heard.startMs).toBeLessThan(3300);
  }, 30_000);

  it("stops the prospect when the candidate talks over a line, but never over the goodbye", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.until(() => call.room.playing === 1, "the reply");
    await call.wait(100);
    await call.talk(ANSWER, 1200);
    expect(call.room.playing).toBe(0);
    await call.until(() => call.room.playing === 1, "the next reply");
    await call.quiet();
    await call.speak("Can we meet Thursday at 10am?");
    await call.quiet();
    await call.speak("Yes, that works.", 350);
    await call.until(() => call.room.playing === 1, "the goodbye");
    await call.talk("Bye bye now", 600);
    expect(call.room.playing).toBe(1);
    await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
    const state = await call.saved();
    expect(state.voice.map((line) => line.status)).toEqual([
      "played",
      "interrupted",
      "played",
      "played",
      "played",
    ]);
    expect(state.harnessComplete).toBe(true);
  }, 30_000);

  it("names the chosen voice with each turn and the client with each line, so sound is ready early", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    const bodies = (end) =>
      call.room.sent.filter(([url]) => url.endsWith(end)).map(([, body]) => body);
    expect(JSON.parse(bodies("/api/sessions")[0]).voice).toBe("male");
    expect(bodies("/turn").map((form) => form.get("voice"))).toEqual(["male"]);
    expect(bodies("/api/speech").every((form) => form.get("definition") === CLIENT.id)).toBe(true);
  }, 30_000);

  it.each([
    ["before its sound comes", "loading"],
    ["as it starts", "playing"],
  ])(
    "does not count a call where noise cuts every line off %s",
    async (_when, noise) => {
      const call = await openCall({ noise, client: TWO_PARTS });
      call.room.says = PITCH;
      const lines = () => call.root.querySelectorAll(".prospect-lines")[0].childNodes.length;
      await call.until(() => lines() >= 3, "two replies to the noise");
      await call.wait(1000);
      await call.press("End Call");
      await call.until(
        () => /headphones|Call complete/.test(call.root.textContent),
        "the last screen",
      );
      const state = await call.saved();
      expect(state.voice.slice(0, 2).map((line) => line.status)).toEqual([
        "interrupted",
        "interrupted",
      ]);
      expect(state.harnessIncompleteReasons).toContain("prospect_cut_off");
      expect(call.root.textContent).toMatch(/talk over them or your microphone.*headphones/);
    },
    60_000,
  );

  it("leaves the wait for the rest of a line out of the time it was heard", async () => {
    const call = await openCall({ noise: "pausing", client: TWO_PARTS });
    call.room.says = PITCH;
    const lines = () => call.root.querySelectorAll(".prospect-lines")[0].childNodes.length;
    await call.until(() => lines() >= 3, "two replies to the noise");
    await call.wait(1000);
    await call.press("End Call");
    await call.until(() => /headphones|Call complete/.test(call.root.textContent), "the end");
    for (const line of (await call.saved()).voice.slice(0, 2)) {
      expect(line.status).toBe("interrupted");
      expect(line.playMs).toBeLessThan(1000);
    }
  }, 60_000);

  it("counts a call where the candidate stops to think twice in every answer", async () => {
    const call = await openCall();
    const lines = () => call.root.querySelectorAll(".prospect-lines")[0].childNodes.length;
    for (let answer = 0; answer < 3; answer++) {
      for (let pause = 0; pause < 2; pause++) {
        const before = lines();
        await call.talk(PITCH, 1600);
        await call.until(() => lines() !== before, "a reply they talk over");
      }
      await call.speak(ANSWER, 1800);
      await call.quiet();
    }
    await call.press("End Call");
    await call.until(() => /headphones|Call complete/.test(call.root.textContent), "the end");
    const state = await call.saved();
    expect(state.voice.filter((line) => line.status === "interrupted")).toHaveLength(6);
    expect(state.harnessIncompleteReasons).toEqual([]);
  }, 60_000);

  it("drops a cough, and does not send a silent turn", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.quiet();
    const turns = () => call.room.requests.filter((url) => url.endsWith("/turn")).length;
    expect(turns()).toBe(1);
    await call.talk("Thank you.", 250);
    await call.wait(1500);
    expect(turns()).toBe(1);
    await call.press("Speak");
    await call.wait(600);
    await call.press("Done");
    await call.wait(1000);
    expect(turns()).toBe(1);
    expect(call.root.textContent).toContain("We did not hear you in that turn");
  }, 30_000);

  it("names the voice provider's error and tells the candidate the sound is missing", async () => {
    const call = await openCall({
      speechFails: (text) =>
        text.startsWith("Hello")
          ? null
          : new SynthesizeError("tts_error", "Deepgram answered 429: slow"),
    });
    await call.speak(PITCH, 2500);
    await call.until(() => call.root.textContent.includes("deepgram_429"), "the reason");
    await call.press("End Call");
    await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
    expect(call.root.textContent).toContain("part of the sound is missing");
    expect((await call.saved()).harnessIncompleteReasons).toContain("line_not_heard");
  }, 30_000);

  it("reports a prospect track that decoded as silence", async () => {
    const call = await openCall({ trackLevel: 0 });
    await call.speak(PITCH, 2500);
    await call.quiet();
    await call.press("End Call");
    await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
    const state = await call.saved();
    expect(state.harnessIncompleteReasons).toEqual(
      expect.arrayContaining(["prospect_line_silent_in_recording", "candidate_voice_missing"]),
    );
  }, 30_000);

  it("reports a prospect who is missing from the main recording", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.quiet();
    call.room.wired.push(["speakers", "prospect"]);
    await call.press("End Call");
    await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
    expect(call.root.textContent).toContain("part of the sound is missing");
    const state = await call.saved();
    expect(state.recordingCheck.silentTurns).toEqual([]);
    expect(state.harnessIncompleteReasons).toEqual(["prospect_line_missing_from_main_recording"]);
  }, 30_000);

  it("falls back to one upload when the pieces can't get through", async () => {
    const call = await openCall({ breakUploads: true });
    await call.speak(PITCH, 2500);
    await call.quiet();
    await call.press("End Call");
    await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
    const state = await call.saved();
    expect((await call.storage.read(state.audio.key)).bytes.byteLength).toBe(600_000);
    expect(state.harnessComplete).toBe(true);
  }, 30_000);

  it("keeps what the candidate was saying when the call ends, and still counts it", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.until(() => call.room.playing === 1, "the reply");
    await call.wait(400);
    call.room.says = ANSWER;
    call.room.level = 0.2;
    await call.wait(900);
    await call.press("End Call");
    call.room.level = 0.0005;
    await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
    const state = await call.saved();
    expect(state.turns.map((turn) => turn.candidateText).slice(1)).toEqual([PITCH, ANSWER]);
    expect(state.voice.map((line) => line.status)).toEqual(["played", "interrupted"]);
    expect(state.harnessIncompleteReasons).toEqual([]);
    expect(state.harnessComplete).toBe(true);
  }, 30_000);

  it("hears a very short yes to the time", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.quiet();
    await call.speak(ANSWER, 2500);
    await call.quiet();
    await call.speak("Can we meet Thursday at 10am?");
    await call.quiet();
    await call.speak("Yes.", 200);
    await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
    expect((await call.saved()).harnessComplete).toBe(true);
  }, 30_000);

  it("lets a long goodbye finish", async () => {
    const closing = "Thanks for calling, I will look for your invite. ".repeat(9).trim();
    const call = await openCall({ client: { ...CLIENT, closing } });
    await call.speak(PITCH, 2500);
    await call.quiet();
    await call.speak(ANSWER, 2500);
    await call.quiet();
    await call.speak("Can we meet Thursday at 10am?");
    await call.quiet();
    call.room.lineMs = 9000;
    await call.speak("Yes, that works.");
    await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
    const state = await call.saved();
    expect(state.voice[state.voice.length - 1]).toMatchObject({ status: "played" });
    expect(state.voice[state.voice.length - 1].playMs).toBeGreaterThan(20_000);
    expect(state.harnessComplete).toBe(true);
  }, 60_000);

  it.each(["cafe-full", "boats-full"])(
    "plays a whole scripted call to its final line: %s",
    async (id) => {
      const { calls, definitions } = loadCalls(SYNTHETIC_CALLS);
      const { definition, lines, expect: want } = calls.find((entry) => entry.id === id);
      const call = await openCall({ client: { ...definitions.get(definition), id: CLIENT.id } });
      for (const line of lines) {
        await call.speak(line, 1500);
        await call.quiet();
      }
      await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
      const state = await call.saved();
      expect(state.turns.map((turn) => turn.prospect.text)).toEqual(want.prospect);
      expect(state.endReason).toBe("interview_complete");
      expect(state.voice.map((line) => line.status)).toEqual(want.prospect.map(() => "played"));
      expect(state.harnessIncompleteReasons).toEqual([]);
      expect(state.harnessComplete).toBe(true);
    },
    60_000,
  );

  describe("cutting in on a rambler", () => {
    const { definitions } = loadCalls(SYNTHETIC_CALLS);
    const client = { ...definitions.get("test-cafe-sdr"), id: CLIENT.id };
    const HELLO = "Morning, I'm Priya with Fernwood Linen. Have you got a quick minute?";
    const RAMBLE = "We pick up dirty aprons and towels from bakeries and launder them overnight.";
    const CUT = "Sorry, let me stop you there. I've only got a minute.";
    const WASH = "We wash everything here, in the back.";

    it("speaks over a turn of 40 seconds, then replies, and keeps both in the recording", async () => {
      const call = await openCall({ client });
      await call.speak(HELLO, 1500);
      await call.quiet();
      const wiredBefore = call.room.wired.length;
      await call.talk(RAMBLE, 39_000);
      expect(call.room.playing).toBe(0);
      call.room.level = 0.2;
      await call.until(() => call.room.playing === 1, "the cut-in");
      expect(call.room.requests.filter((url) => url.endsWith("/turn"))).toHaveLength(1);
      await call.until(() => call.root.textContent.includes(WASH), "the reply");
      await call.until(() => call.room.wired.length === wiredBefore + 2, "the reply's sound");
      await call.wait(900);
      expect(call.room.playing).toBe(1);
      call.room.level = 0.0005;
      await call.quiet();
      expect(call.room.wired.slice(wiredBefore)).toEqual([
        ["speakers", "mix", "prospect"],
        ["speakers", "mix", "prospect"],
      ]);
      await call.press("End Call");
      await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
      const state = await call.saved();
      expect(state.turns).toHaveLength(3);
      expect(state.turns[2]).toMatchObject({
        candidateText: RAMBLE,
        cutIn: true,
        prospect: { text: `${CUT} ${WASH}` },
      });
      expect(state.voice.map((line) => line.status)).toEqual(["played", "played", "played"]);
      const said = state.manifest.filter(
        (entry) => entry.speaker === "prospect" && entry.turnIndex === 2,
      );
      expect(said.map((entry) => entry.text)).toEqual([CUT, WASH]);
      expect(said[0].endMs).toBeLessThanOrEqual(said[1].startMs);
      expect(said.some((entry) => "speechEndToFirstAudioMs" in entry.latency)).toBe(false);
      expect(state.harnessIncompleteReasons).toEqual([]);
    }, 60_000);

    it("lets someone who never stopped talking go on after the reply, and hears it", async () => {
      const call = await openCall({ client });
      await call.speak(HELLO, 1500);
      await call.quiet();
      await call.talk(RAMBLE, 39_000);
      call.room.level = 0.2;
      call.room.lineMs = 200;
      await call.until(() => call.room.playing === 1, "the cut-in");
      call.room.lineMs = 1500;
      await call.until(() => call.root.textContent.includes(WASH), "the reply");
      await call.until(() => call.room.playing === 1, "the reply's sound");
      await call.wait(1000);
      expect(call.room.playing).toBe(1);
      await call.quiet();
      await call.speak("Keep your washer. We only take the greasy loads.", 2000);
      const state = await call.saved();
      expect(state.turns[3].candidateText).toContain("greasy loads");
      expect(call.room.wired).toHaveLength(5);
    }, 60_000);

    it("does not cut in when the line's sound never came", async () => {
      const call = await openCall({
        client,
        speechFails: (text) =>
          text === CUT ? new SynthesizeError("tts_error", "Deepgram answered 503: busy") : null,
      });
      await call.speak(HELLO, 1500);
      await call.quiet();
      await call.talk(RAMBLE, 45_000);
      expect(call.room.playing).toBe(0);
      await call.until(() => call.root.textContent.includes(WASH), "the reply");
      expect((await call.saved()).turns[2]).not.toHaveProperty("cutIn");
    }, 60_000);
  });

  describe("noticing silence", () => {
    const { definitions } = loadCalls(SYNTHETIC_CALLS);
    const client = { ...definitions.get("test-cafe-sdr"), id: CLIENT.id };
    const HELLO = "Morning, I'm Priya with Fernwood Linen. Have you got a quick minute?";
    const PITCH = "We pick up dirty aprons and towels from bakeries and launder them overnight.";

    it("asks after 9 quiet seconds, twice at most, and then hears even a short yes", async () => {
      const call = await openCall({ client });
      await call.speak(HELLO, 1500);
      await call.quiet();
      await call.wait(8500);
      expect(call.root.textContent).not.toContain("Anybody there?");
      await call.wait(1000);
      expect(call.root.textContent).toContain("Anybody there?");
      expect(call.room.playing).toBe(1);
      await call.quiet();
      await call.wait(30_000);
      expect(call.root.textContent).toContain("Hello? It went quiet.");
      expect(call.root.textContent).not.toContain("All I can hear is the oven.");
      expect(call.room.requests.filter((url) => url.endsWith("/turn"))).toHaveLength(3);
      await call.speak("Yes.", 200);
      await call.quiet();
      await call.press("End Call");
      await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
      const state = await call.saved();
      expect(state.turns.map((turn) => turn.silent ?? false)).toEqual([
        false,
        false,
        true,
        true,
        false,
      ]);
      expect(state.turns[4].candidateText).toBe("Yes.");
      const spoke = state.manifest.filter((entry) => entry.speaker === "candidate");
      expect(spoke.map((entry) => entry.turnIndex)).toEqual([1, 4]);
      expect(state.harnessIncompleteReasons).toEqual([]);
    }, 60_000);

    it.each(["with their first sound", "while they talk", "after their answer"])(
      "drops the question when the candidate starts talking first: it arrives %s",
      async (when) => {
        const call = await openCall({ client });
        await call.speak(HELLO, 1500);
        await call.quiet();
        let release;
        call.room.holdSilence = new Promise((resolve) => {
          release = resolve;
        });
        await call.until(() => call.room.silences === 1, "the silent turn");
        await call.talk(PITCH, 100);
        call.room.level = 0.2;
        if (when === "with their first sound") release();
        await call.wait(900);
        if (when === "while they talk") release();
        await call.wait(1000);
        call.room.level = 0.0005;
        await call.until(() => call.root.textContent.includes("We wash everything"), "the reply");
        release();
        await call.wait(500);
        expect(call.root.querySelectorAll(".prospect-lines")[0].childNodes).toHaveLength(3);
        expect(call.root.textContent).not.toContain("Anybody there?");
        const state = await call.saved();
        expect(state.turns).toHaveLength(3);
        expect(state.turns[2]).toMatchObject({ index: 2, candidateText: PITCH });
      },
      60_000,
    );

    it("saves the call when the answer to a silence is that we have to stop", async () => {
      const call = await openCall({ client });
      await call.speak(HELLO, 1500);
      await call.quiet();
      call.room.silenceEnds = { ended: true, endReason: "prospect_ended" };
      await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
      expect((await call.saved()).audio).toBeDefined();
    }, 60_000);

    it("says why when practice stops there", async () => {
      const call = await openCall({ client, practice: true });
      await call.speak(HELLO, 1500);
      await call.quiet();
      call.room.silenceEnds = { ended: true, stopped: "prospect_unavailable" };
      await call.until(() => call.root.textContent.includes("AI prospect isn't answering"), "why");
    }, 60_000);

    it("counts the quiet from the last sound in the room", async () => {
      const call = await openCall({ client });
      await call.speak(HELLO, 1500);
      await call.quiet();
      await call.wait(5000);
      await call.talk("", 100);
      await call.wait(7000);
      expect(call.root.textContent).not.toContain("Anybody there?");
      await call.wait(3000);
      expect(call.root.textContent).toContain("Anybody there?");
    }, 60_000);

    it("leaves a candidate alone while they are talking, and in a call without the lines", async () => {
      const call = await openCall();
      await call.speak("Hi, this is Ada from Acme Roofing, we help owners get paid for.", 2500);
      await call.quiet();
      await call.wait(12_000);
      expect(call.room.requests.filter((url) => url.endsWith("/turn"))).toHaveLength(1);
    }, 60_000);
  });

  it("asks for a line's sound again when the voice provider fails once", async () => {
    const call = await openCall({
      speechFails: (text, room) =>
        !text.startsWith("Hello") && room.voiceFailures === 0
          ? new SynthesizeError("tts_error", "Deepgram answered 503: busy")
          : null,
    });
    await call.speak(PITCH, 2500);
    await call.quiet();
    await call.press("End Call");
    await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
    expect(call.room.voiceFailures).toBe(1);
    expect((await call.saved()).voice.every((line) => line.status === "played")).toBe(true);
  }, 30_000);

  it("can still end and save when the server stops answering a turn", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.quiet();
    call.room.hang = true;
    await call.talk(ANSWER, 2500);
    await call.wait(3000);
    await call.press("End Call");
    await call.until(
      () => call.root.textContent.includes("Your call was saved"),
      "the last screen",
    );
    expect(call.root.textContent).toContain("The hiring team will listen");
    const state = await call.saved();
    expect(state.line).toBe("unconfirmed");
    expect((await call.storage.read(state.audio.key)).bytes.byteLength).toBe(600_000);
  }, 60_000);

  it("tells the candidate to take the call again when the line dropped", async () => {
    const dropped = await openCall();
    await dropped.speak(PITCH, 2500);
    await dropped.quiet();
    dropped.room.offline = true;
    await dropped.talk(ANSWER, 2500);
    await dropped.until(
      () => dropped.root.textContent.includes("Connection lost"),
      "the lost connection",
    );
    dropped.room.offline = false;
    await dropped.press("End Call");
    await dropped.until(
      () => dropped.root.textContent.includes("connection dropped"),
      "the last screen",
    );
    expect(dropped.root.textContent).toContain("doesn't count as your final");
    expect(dropped.root.textContent).toContain("Take the call again");
    expect(await dropped.saved()).toMatchObject({ line: "dropped", endReason: "candidate_ended" });
  }, 60_000);

  const cutOff = async (call) => {
    await call.speak(PITCH, 2500);
    await call.quiet();
    call.room.offline = true;
    await call.talk(ANSWER, 2500);
    await call.until(
      () => call.root.textContent.includes("Connection lost"),
      "the lost connection",
    );
    await call.wait(10_000);
  };

  it("ends a lost call at the first press, in a browser that shows no question", async () => {
    const call = await openCall();
    await cutOff(call);
    call.room.confirms = false;
    await call.press("End Call");
    await call.wait(40_000);
    expect(call.root.textContent).toContain("Upload failed");
    call.room.offline = false;
    await call.until(
      () => call.root.textContent.includes("Take the call again"),
      "the redo, with nothing pressed",
    );
    expect(await call.saved()).toMatchObject({ line: "dropped", endReason: "candidate_ended" });
    const asked = call.room.requests.length;
    await call.wait(20_000);
    expect(call.room.requests.length).toBe(asked);
  }, 60_000);

  it.each([
    [429, "too_many_turns", "Too many turns at once"],
    [422, "bad_request", "That turn could not be saved"],
    [409, "gap", "That turn could not be saved"],
  ])(
    "still asks before ending when the server turned an answer down with %i",
    async (status, error, says) => {
      const call = await openCall();
      await call.speak(PITCH, 2500);
      await call.quiet();
      call.room.refuses = [status, error];
      await call.talk(ANSWER, 2500);
      await call.until(() => call.root.textContent.includes(says), "the refusal");
      call.room.confirms = false;
      await call.press("End Call");
      await call.wait(5000);
      expect(call.room.requests.some((url) => url.endsWith("/end"))).toBe(false);
      call.room.confirms = true;
      await call.press("End Call");
      await call.until(
        () => call.root.textContent.includes("Your call was saved"),
        "the last screen",
      );
    },
    60_000,
  );

  it("goes back to saving by itself when a pressed retry fails on a lost line", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.quiet();
    call.room.refusesEnd = true;
    await call.press("End Call");
    await call.until(
      () => call.root.textContent.includes("tell the hiring team if it keeps failing"),
      "the refusal",
    );
    call.room.refusesEnd = false;
    call.room.offline = true;
    await call.press("Retry upload");
    await call.until(
      () => call.root.textContent.includes("we'll try again when the connection is back"),
      "the lost line",
    );
    call.room.offline = false;
    await call.until(
      () => call.root.textContent.includes("Call complete"),
      "the save, with nothing pressed",
    );
  }, 60_000);

  it("does not send an answer again by itself once the server turned it down", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.quiet();
    call.room.refuses = [503, "down"];
    await call.talk(ANSWER, 2500);
    await call.until(
      () => call.root.textContent.includes("Connection lost"),
      "the lost connection",
    );
    call.room.refuses = [429, "too_many_turns"];
    await call.press("Done");
    await call.until(() => call.root.textContent.includes("Too many turns at once"), "the refusal");
    const turns = () => call.room.requests.filter((url) => url.endsWith("/turn")).length;
    const before = turns();
    await call.wait(40_000);
    expect(turns() - before).toBe(0);
  }, 60_000);

  it("sends the lost answer by itself once the line is back, and the call goes on", async () => {
    const call = await openCall();
    await cutOff(call);
    const lines = call.root.querySelectorAll(".prospect-lines")[0].childNodes.length;
    call.room.offline = false;
    await call.until(
      () => call.root.querySelectorAll(".prospect-lines")[0].childNodes.length > lines,
      "the prospect's answer",
    );
    expect(call.root.textContent).not.toContain("Connection lost");
    await call.quiet();
    await call.press("End Call");
    await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
    expect(await call.saved()).toMatchObject({ line: "held" });
  }, 60_000);

  it("does not hammer a server that takes check-ins but no answers", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.quiet();
    call.room.refuses = [503, "down"];
    await call.talk(ANSWER, 2500);
    await call.until(
      () => call.root.textContent.includes("Connection lost"),
      "the lost connection",
    );
    const turns = () => call.room.requests.filter((url) => url.endsWith("/turn")).length;
    const before = turns();
    await call.wait(60_000);
    expect(turns() - before).toBeGreaterThan(0);
    expect(turns() - before).toBeLessThanOrEqual(15);
  }, 60_000);

  it("gives no redo to someone who only edits the last request", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.quiet();
    call.room.editsEnd = true;
    await call.press("End Call");
    await call.until(
      () => call.root.textContent.includes("Your call was saved"),
      "the last screen",
    );
    expect(call.root.textContent).not.toContain("Take the call again");
    expect(await call.saved()).toMatchObject({ line: "unconfirmed" });
  }, 60_000);

  it("takes End Call on a working line as hanging up", async () => {
    const hungUp = await openCall();
    await hungUp.speak(PITCH, 2500);
    await hungUp.quiet();
    await hungUp.press("End Call");
    await hungUp.until(() => hungUp.root.textContent.includes("Call complete"), "the last screen");
    expect(hungUp.root.textContent).not.toContain("Take the call again");
    expect(await hungUp.saved()).toMatchObject({ line: "held", endReason: "candidate_ended" });
  }, 60_000);

  it("forgets a drop the candidate got over", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.quiet();
    call.room.offline = true;
    await call.talk(ANSWER, 2500);
    await call.until(
      () => call.root.textContent.includes("Connection lost"),
      "the lost connection",
    );
    call.room.offline = false;
    await call.press("Done");
    await call.quiet();
    await call.press("End Call");
    await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
    expect(await call.saved()).toMatchObject({ line: "held" });
  }, 60_000);

  const waitThroughDrop = async (call, ms) => {
    await call.speak(PITCH, 2500);
    await call.quiet();
    call.room.offline = true;
    await call.wait(ms);
    call.room.offline = false;
    await call.wait(3000);
  };
  const hangUp = async (call) => {
    await call.press("End Call");
    await call.until(
      () => /Your call was saved|Call complete/.test(call.root.textContent),
      "the last screen",
    );
    return call.saved();
  };

  it("leaves it to a person when the line dropped while the candidate only waited", async () => {
    const call = await openCall();
    await waitThroughDrop(call, 14_000);
    const state = await hangUp(call);
    expect(state).toMatchObject({ line: "unconfirmed", endReason: "candidate_ended" });
    expect(state.lineQuietMs).toBeGreaterThanOrEqual(5000);
    expect(call.root.textContent).toContain("The hiring team will listen");
    expect(call.root.textContent).not.toContain("Take the call again");
  }, 60_000);

  it("is not misled by an older check-in whose answer comes in during the drop", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.quiet();
    call.room.answersLate = 5000;
    await call.until(() => call.room.answersLate === 0, "a check-in to go out");
    call.room.offline = true;
    await call.wait(8500);
    call.room.offline = false;
    await call.wait(500);
    expect(await hangUp(call)).toMatchObject({ line: "unconfirmed" });
  }, 60_000);

  it("keeps the name when the drop also cost the candidate part of a line", async () => {
    const call = await openCall({ client: TWO_PARTS });
    call.room.slowLines = 800;
    await call.speak(PITCH, 2500);
    await call.until(() => call.room.playing === 1, "the first part");
    call.room.offline = true;
    await call.wait(15_000);
    call.room.offline = false;
    await call.wait(3000);
    const state = await hangUp(call);
    expect(state.line).toBe("unconfirmed");
    expect(state.harnessIncompleteReasons).toEqual(["line_not_heard"]);
    expect(call.root.textContent).toContain("The hiring team will listen");
    expect(await call.startAgain()).toBe(409);
  }, 60_000);

  it("does the same when they hang up before the line is back", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.quiet();
    call.room.offline = true;
    await call.wait(9000);
    await call.press("End Call");
    await call.wait(5000);
    call.room.offline = false;
    await call.until(() => call.root.textContent.includes("Your call was saved"), "the save");
    expect(await call.saved()).toMatchObject({ line: "unconfirmed" });
  }, 60_000);

  it("counts a call whose line dropped while the page let the prospect finish after End Call", async () => {
    const call = await openCall();
    call.room.lineMs = 12_000;
    await call.speak(PITCH, 2500);
    await call.until(() => call.room.playing === 1, "the reply to start");
    await call.press("End Call");
    call.room.offline = true;
    await call.wait(9000);
    call.room.offline = false;
    await call.until(
      () => /Your call was saved|Call complete/.test(call.root.textContent),
      "the last screen",
    );
    expect(await call.saved()).toMatchObject({ line: "held" });
  }, 60_000);

  it("counts a call whose line only dropped after the candidate hung up", async () => {
    const call = await openCall();
    await call.speak(PITCH, 2500);
    await call.quiet();
    call.room.dropsUpload = true;
    await call.press("End Call");
    await call.wait(15_000);
    call.room.offline = false;
    await call.until(() => call.root.textContent.includes("Call complete"), "the save");
    expect(await call.saved()).toMatchObject({ line: "held" });
  }, 60_000);

  it.each([
    ["a short blip", (call) => waitThroughDrop(call, 2500)],
    [
      "a drop the candidate talked past",
      async (call) => {
        await waitThroughDrop(call, 14_000);
        await call.speak(ANSWER, 2500);
        await call.quiet();
      },
    ],
    [
      "a server that is slow to answer check-ins",
      async (call) => {
        await call.speak(PITCH, 2500);
        await call.quiet();
        call.room.slowCheckIns = 15_000;
        await call.wait(20_000);
      },
    ],
    [
      "a page that was asleep, with the check-in it had open failing as it wakes",
      async (call) => {
        await call.speak(PITCH, 2500);
        await call.quiet();
        await call.sleep(60_000);
        await call.wait(3000);
      },
    ],
  ])(
    "scores as usual after %s",
    async (_what, happens) => {
      const call = await openCall();
      await happens(call);
      expect(await hangUp(call)).toMatchObject({ line: "held" });
    },
    60_000,
  );

  it("picks up again after the microphone is unplugged", async () => {
    const call = await openCall();
    const before = call.room.mics;
    call.track.dispatchEvent(new Event("ended"));
    await call.until(() => call.room.mics === before + 1, "a new microphone");
    expect(call.root.textContent).toContain("Your microphone is back");
    await call.speak(PITCH, 2500);
  }, 30_000);
});

describe("when speech-to-text stops working", () => {
  const until = (good) => (text) => {
    if (good-- > 0) return text;
    throw new TranscribeError("stt_error", "Vendor answered 429: slow");
  };
  const outage = async (call) => {
    await call.speak(PITCH, 2500);
    await call.quiet();
    await call.speak(ANSWER, 2500);
    await call.quiet();
    await call.speak(ANSWER, 2500);
    expect(call.root.textContent).toContain("Something isn't working on our side");
    await call.quiet();
    await call.talk(ANSWER, 2500);
  };

  it("stops the final, saves it, and says it does not count", async () => {
    const call = await openCall({ hears: until(1) });
    await outage(call);
    await call.until(() => call.root.textContent.includes("had to stop"), "the last screen");
    const text = call.root.textContent;
    expect(text).toContain("doesn't count as your final");
    expect(text).not.toMatch(/429|vendor|Call complete|Paid Test|check your microphone/i);
    const state = await call.saved();
    expect(state.harnessComplete).toBe(false);
    expect(state.harnessIncompleteReasons).toContain("transcription_failed");
    expect((await call.storage.read(state.audio.key)).bytes.byteLength).toBe(600_000);
  }, 60_000);

  it("stops practice and says to come back later", async () => {
    const call = await openCall({ hears: until(1), practice: true });
    await outage(call);
    await call.until(() => call.root.textContent.includes("Practice had to stop"), "the note");
    expect(call.root.textContent).toContain("come back later");
  }, 60_000);
});

describe("a head start on the reply", () => {
  const early = (call) => call.room.requests.filter((url) => url.endsWith("/early"));
  const thinking = {
    async next() {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return { text: "The gutters, huh.", action: "follow_up" };
    },
  };
  const waitAfter = async (options) => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    const call = await openCall({ hears: (said) => said, sttMs: 500, ...options });
    await call.speak(PITCH, 2500);
    await call.quiet();
    await call.speak(ANSWER, 2500);
    await call.quiet();
    await call.press("End Call");
    await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
    const { manifest, turns } = await call.saved();
    const line = manifest.find((entry) => entry.speaker === "prospect" && entry.turnIndex === 2);
    return { call, turns, ...line.latency };
  };

  it("works on the reply during the pause that ends the turn, and says the same thing", async () => {
    const before = await waitAfter({ interviewer: thinking });
    const after = await waitAfter({ interviewer: thinking, partWay: true });
    expect(early(before.call)).toEqual([]);
    expect(early(after.call)).toHaveLength(2);
    expect(after.speechEndToFirstAudioMs).toBeLessThan(before.speechEndToFirstAudioMs - 300);
    expect(after.headStartMs).toBeGreaterThan(300);
    expect(after.turns.map((turn) => [turn.candidateText, turn.prospect.text])).toEqual(
      before.turns.map((turn) => [turn.candidateText, turn.prospect.text]),
    );
    expect(after.call.room.transcribed).toEqual([PITCH, ANSWER]);
  }, 30_000);

  it("throws the early reply away when the candidate was only pausing", async () => {
    const call = await openCall({ hears: (said) => said, sttMs: 300, partWay: true });
    await call.talk(PITCH, 2500);
    await call.wait(900);
    expect(early(call)).toHaveLength(1);
    await call.speak(`${PITCH} ${ANSWER}`, 1500);
    const { turns } = await call.saved();
    expect(turns[1].candidateText).toBe(`${PITCH} ${ANSWER}`);
    expect(turns).toHaveLength(2);
  }, 30_000);

  it("listens to the whole recording again when something soft was said in the pause", async () => {
    const call = await openCall({ hears: (said) => said, sttMs: 300, partWay: true });
    await call.talk(PITCH, 2500);
    await call.wait(900);
    expect(early(call)).toHaveLength(1);
    call.room.says = `${PITCH} Right?`;
    call.room.level = 0.0028;
    await call.wait(100);
    call.room.level = 0.0005;
    await call.until(() => call.root.textContent.includes("hail"), "the answer");
    const { turns } = await call.saved();
    expect(turns[1].candidateText).toBe(`${PITCH} Right?`);
  }, 30_000);

  it("listens to the whole recording again when something soft was said just before the early reply", async () => {
    const call = await openCall({ hears: (said) => said, sttMs: 300, partWay: true });
    await call.talk(PITCH, 2500);
    await call.wait(400);
    call.room.level = 0.0028;
    await call.wait(200);
    call.room.level = 0.0005;
    await call.until(() => call.root.textContent.includes("hail"), "the answer");
    expect(early(call)).toHaveLength(1);
    expect(call.room.transcribed).toEqual([PITCH, PITCH]);
  }, 30_000);

  it("sends nothing early when the recording so far stops short of the last word", async () => {
    const call = await openCall({ hears: (said) => said, partWay: true });
    call.room.partWaySeconds = 2;
    await call.speak(PITCH, 2500);
    expect(early(call)).toEqual([]);
    expect((await call.saved()).turns[1].candidateText).toBe(PITCH);
  }, 30_000);

  it("does the same in practice, where nothing is saved", async () => {
    const call = await openCall({ hears: (said) => said, partWay: true, practice: true });
    await call.speak(PITCH, 2500);
    expect(early(call)).toEqual(["/api/practice/early"]);
    expect(call.room.transcribed).toEqual([PITCH]);
    expect(await call.storage.list("sessions/")).toEqual([]);
  }, 30_000);
});

it("plays the sound that came with the reply instead of asking for it, and asks for the rest", async () => {
  const call = await openCall({ hears: (said) => said, client: TWO_PARTS });
  const before = call.room.sent.length;
  await call.speak(PITCH, 2500);
  await call.quiet();
  const asked = call.room.sent
    .slice(before)
    .filter(([url]) => url === "/api/speech")
    .map(([, body]) => body.get("chunk"));
  expect(asked[0]).toBe("1");
  expect(asked).not.toContain("0");
  await call.press("End Call");
  await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
  const { manifest } = await call.saved();
  const line = manifest.find((entry) => entry.speaker === "prospect" && entry.turnIndex === 1);
  expect(line.latency).toHaveProperty("voiceMs");
  expect(line.latency).toHaveProperty("serverMs");
}, 30_000);

it("keeps a slow answer whole, its sound in the prospect's recording and every line in its place", async () => {
  const said = "Whoever is closest calls the roofer. If it rains in, we move the tables.";
  const asks =
    "We look after the gutters as well as the roof itself. Who calls the roofer today, and what happens when it rains in?";
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const thinking = {
    async next(_input, onSpoken) {
      await pause(3900);
      onSpoken?.("Whoever is closest", false);
      await pause(500);
      return { text: said, action: "follow_up", pick: "none" };
    },
  };
  const call = await openCall({
    hears: (words) => words,
    sttMs: 500,
    interviewer: thinking,
    partWay: true,
  });
  for (const words of [PITCH, asks]) {
    await call.speak(words, 6000);
    await call.quiet();
    await call.wait(4000);
  }
  await call.press("End Call");
  await call.until(() => call.root.textContent.includes("Call complete"), "the last screen");
  const state = await call.saved();
  const { turns, manifest, voice } = state;
  expect(turns[2].prospect.text).toContain(said);
  expect(voice.map((line) => line.status)).toEqual(["played", "played", "played"]);
  expect(call.room.wired.every((to) => to.includes("prospect"))).toBe(true);
  expect(state.recordingCheck).toMatchObject({ silentTurns: [], missingProspectTurns: [] });
  expect(state.harnessIncompleteReasons).toEqual([]);
  const answer = manifest.find((line) => line.speaker === "prospect" && line.turnIndex === 2);
  expect(answer.latency).toMatchObject({
    headStartMs: expect.any(Number),
    voiceMs: expect.any(Number),
  });
}, 60_000);
