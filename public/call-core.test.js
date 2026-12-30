import { describe, expect, it, vi } from "vitest";
import {
  callControls,
  callCopy,
  callPhase,
  formatRemaining,
  HEARD_DB,
  initials,
  LOST_MESSAGE,
  MAX_UPLOAD_BYTES,
  METER_FLOOR_DB,
  MIC_CHECK_PATIENCE_MS,
  meterFraction,
  micCheck,
  micConstraints,
  NOT_SAVED_MESSAGE,
  nextScreen,
  onTurnError,
  peakDb,
  pickMimeType,
  postWithRetry,
  presenceState,
  recordingExtension,
  STEPS,
  splitSpeechText,
  stepFor,
  TYPED_TURN_MAX_BYTES,
  tooLargeToUpload,
  typedTurnBytes,
  validName,
} from "./call-core.js";

describe("pickMimeType", () => {
  const all = () => true;
  it("prefers MP4 over WebM and Ogg", () => {
    expect(pickMimeType(all)).toBe("audio/mp4");
  });
  it("falls back to WebM, then Ogg, in that order", () => {
    expect(pickMimeType((t) => t !== "audio/mp4")).toBe("audio/webm;codecs=opus");
    expect(pickMimeType((t) => t === "audio/ogg;codecs=opus")).toBe("audio/ogg;codecs=opus");
  });
  it("returns null when nothing is supported", () => {
    expect(pickMimeType(() => false)).toBeNull();
  });
  it("asks about each type by its exact string", () => {
    const asked = [];
    pickMimeType((t) => {
      asked.push(t);
      return false;
    });
    expect(asked).toEqual(["audio/mp4", "audio/webm;codecs=opus", "audio/ogg;codecs=opus"]);
  });
});

describe("recordingExtension", () => {
  it("maps each recorded type, ignoring parameters and case", () => {
    expect(recordingExtension("audio/mp4;codecs=opus")).toBe("mp4");
    expect(recordingExtension("audio/webm;codecs=opus")).toBe("webm");
    expect(recordingExtension("Audio/Ogg")).toBe("ogg");
  });
  it("uses bin for anything else", () => {
    expect(recordingExtension("")).toBe("bin");
    expect(recordingExtension("audio/wav")).toBe("bin");
  });
});

describe("validName", () => {
  it("accepts 1 to 80 characters after trimming", () => {
    expect(validName("A")).toBe(true);
    expect(validName("  Ana  ")).toBe(true);
    expect(validName("x".repeat(80))).toBe(true);
  });
  it("rejects empty, blank, too long and non-string names", () => {
    expect(validName("")).toBe(false);
    expect(validName("   ")).toBe(false);
    expect(validName("x".repeat(81))).toBe(false);
    expect(validName(null)).toBe(false);
    expect(validName(undefined)).toBe(false);
  });
  it("counts characters, not UTF-16 units", () => {
    expect(validName("😀".repeat(80))).toBe(true);
    expect(validName("😀".repeat(81))).toBe(false);
  });
});

describe("tooLargeToUpload", () => {
  it("allows exactly 25 MB and rejects one byte more", () => {
    expect(MAX_UPLOAD_BYTES).toBe(25 * 1024 * 1024);
    expect(tooLargeToUpload(MAX_UPLOAD_BYTES)).toBe(false);
    expect(tooLargeToUpload(MAX_UPLOAD_BYTES + 1)).toBe(true);
  });
});

describe("callControls", () => {
  it("offers Redo on a practice call", () => {
    expect(callControls("practice")).toEqual(["speak", "done", "redo", "end"]);
  });
  it("gives the final call no Redo", () => {
    expect(callControls("call")).toEqual(["speak", "done", "end"]);
    expect(callControls("call")).not.toContain("redo");
  });
  it("has no call buttons off the call screens", () => {
    for (const screen of ["ready", "confirm", "uploading", "done"]) {
      expect(callControls(screen)).toEqual([]);
    }
  });
});

describe("nextScreen", () => {
  const ok = { type: "submit", name: "Ana" };
  it("walks name, brief, mic, ready, confirm, call, uploading, done", () => {
    let screen = "name";
    const events = [
      ok,
      { type: "accept", noticeTicked: true },
      { type: "granted", heard: true },
      { type: "final", hasMic: true },
      { type: "start", confirmed: true },
      { type: "end" },
      { type: "uploaded" },
    ];
    const seen = [screen];
    for (const event of events) {
      screen = nextScreen(screen, event);
      seen.push(screen);
    }
    expect(seen).toEqual(["name", "brief", "mic", "ready", "confirm", "call", "uploading", "done"]);
  });
  it("runs any number of practice calls from ready and comes back each time", () => {
    let screen = "ready";
    for (let i = 0; i < 3; i++) {
      screen = nextScreen(screen, { type: "practice" });
      expect(screen).toBe("practice");
      screen = nextScreen(screen, { type: "end" });
      expect(screen).toBe("ready");
    }
  });
  it("never reaches upload or the link from a practice call", () => {
    for (const type of ["start", "uploaded", "failed", "retry", "final", "redo"]) {
      expect(nextScreen("practice", { type, confirmed: true })).toBe("practice");
    }
    expect(nextScreen("practice", { type: "end" })).not.toBe("uploading");
  });
  it("blocks the final call until the candidate confirms", () => {
    expect(nextScreen("ready", { type: "start" })).toBe("ready");
    expect(nextScreen("ready", { type: "start", confirmed: true })).toBe("ready");
    expect(nextScreen("ready", { type: "final", hasMic: true })).toBe("confirm");
    expect(nextScreen("confirm", { type: "start" })).toBe("confirm");
    expect(nextScreen("confirm", { type: "start", confirmed: false })).toBe("confirm");
    expect(nextScreen("confirm", { type: "start", confirmed: "yes" })).toBe("confirm");
    expect(nextScreen("confirm", { type: "start", confirmed: true })).toBe("call");
    expect(nextScreen("confirm", { type: "back" })).toBe("ready");
  });
  it("gives the final call no way back to practice or ready", () => {
    for (const type of ["practice", "back", "redo", "start", "final"]) {
      expect(nextScreen("call", { type, confirmed: true })).toBe("call");
    }
    expect(nextScreen("done", { type: "practice" })).toBe("done");
  });
  it("needs a valid name to leave the name screen", () => {
    expect(nextScreen("name", { type: "submit", name: "  " })).toBe("name");
    expect(nextScreen("name", { type: "submit" })).toBe("name");
    expect(nextScreen("name", { type: "submit", name: "x".repeat(81) })).toBe("name");
  });
  it("needs the notice tick to leave the brief", () => {
    expect(nextScreen("brief", { type: "accept", noticeTicked: false })).toBe("brief");
    expect(nextScreen("brief", { type: "accept" })).toBe("brief");
    expect(nextScreen("brief", { type: "accept", noticeTicked: "yes" })).toBe("brief");
    expect(nextScreen("brief", { type: "accept", noticeTicked: true })).toBe("mic");
  });
  it("sends a failed upload to retry and a retry back to uploading", () => {
    expect(nextScreen("uploading", { type: "failed" })).toBe("retry");
    expect(nextScreen("retry", { type: "retry" })).toBe("uploading");
    expect(nextScreen("retry", { type: "uploaded" })).toBe("retry");
  });
  it("leaves the screen alone for events that do not apply", () => {
    expect(nextScreen("mic", { type: "start" })).toBe("mic");
    expect(nextScreen("ready", { type: "end" })).toBe("ready");
    expect(nextScreen("call", { type: "uploaded" })).toBe("call");
    expect(nextScreen("done", { type: "retry" })).toBe("done");
    expect(nextScreen("done", { type: "end" })).toBe("done");
  });
  it("ignores unknown screens, unknown events and missing events", () => {
    expect(nextScreen("nowhere", ok)).toBe("nowhere");
    expect(nextScreen("name", { type: "nope" })).toBe("name");
    expect(nextScreen("name", undefined)).toBe("name");
    expect(nextScreen("name", { type: "constructor", name: "Ana" })).toBe("name");
    expect(nextScreen("toString", ok)).toBe("toString");
  });
});

describe("postWithRetry", () => {
  const respond = (status) => ({ status, ok: status >= 200 && status < 300 });
  const form = { marker: "form" };
  const noSleep = () => {
    const waits = [];
    return { waits, sleep: async (ms) => void waits.push(ms) };
  };

  it("returns the first answer when it is not a 5xx", async () => {
    const fetchFn = vi.fn().mockResolvedValue(respond(200));
    const { waits, sleep } = noSleep();
    const response = await postWithRetry(fetchFn, "/x", form, 3, sleep);
    expect(response.status).toBe(200);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith("/x", { method: "POST", body: form });
    expect(waits).toEqual([]);
  });

  it("retries a 503 after 1 s and succeeds", async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(respond(503)).mockResolvedValueOnce(respond(200));
    const { waits, sleep } = noSleep();
    const response = await postWithRetry(fetchFn, "/x", form, 3, sleep);
    expect(response.status).toBe(200);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([1000]);
  });

  it("retries when the host is too busy to pass the request on, but not when the app refuses", async () => {
    const busy = (type) => ({
      ...respond(429),
      headers: new Headers(type ? { "content-type": type } : {}),
    });
    for (const [answer, calls] of [
      [busy("text/html"), 2],
      [busy(null), 2],
      [busy("application/json"), 1],
    ]) {
      const fetchFn = vi.fn().mockResolvedValueOnce(answer).mockResolvedValueOnce(respond(200));
      await postWithRetry(fetchFn, "/x", form, 3, noSleep().sleep);
      expect(fetchFn).toHaveBeenCalledTimes(calls);
    }
  });

  it("retries network errors, waiting 1 s then 2 s", async () => {
    const fetchFn = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(respond(200));
    const { waits, sleep } = noSleep();
    const response = await postWithRetry(fetchFn, "/x", form, 3, sleep);
    expect(response.status).toBe(200);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([1000, 2000]);
  });

  it("returns the last 5xx after the final attempt, without a trailing wait", async () => {
    const fetchFn = vi.fn().mockResolvedValue(respond(502));
    const { waits, sleep } = noSleep();
    const response = await postWithRetry(fetchFn, "/x", form, 3, sleep);
    expect(response.status).toBe(502);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([1000, 2000]);
  });

  it("throws the last network error after the final attempt", async () => {
    const fetchFn = vi.fn().mockRejectedValue(new TypeError("offline"));
    const { waits, sleep } = noSleep();
    await expect(postWithRetry(fetchFn, "/x", form, 3, sleep)).rejects.toThrow("offline");
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([1000, 2000]);
  });

  it("honours the attempts argument", async () => {
    const fetchFn = vi.fn().mockResolvedValue(respond(500));
    const { waits, sleep } = noSleep();
    await postWithRetry(fetchFn, "/x", form, 1, sleep);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(waits).toEqual([]);
  });

  it("defaults to 3 attempts", async () => {
    vi.useFakeTimers();
    try {
      const fetchFn = vi.fn().mockResolvedValue(respond(500));
      const pending = postWithRetry(fetchFn, "/x", form);
      await vi.runAllTimersAsync();
      expect((await pending).status).toBe(500);
      expect(fetchFn).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([400, 409, 413, 422, 499])("does not retry a %i", async (status) => {
    const fetchFn = vi.fn().mockResolvedValue(respond(status));
    const { waits, sleep } = noSleep();
    const response = await postWithRetry(fetchFn, "/x", form, 3, sleep);
    expect(response.status).toBe(status);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(waits).toEqual([]);
  });

  it.each([500, 599])("retries a %i", async (status) => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(respond(status))
      .mockResolvedValueOnce(respond(200));
    const { sleep } = noSleep();
    await postWithRetry(fetchFn, "/x", form, 3, sleep);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

describe("onTurnError", () => {
  it("goes to upload on 409 ended", () => {
    expect(onTurnError(409, { error: "ended" })).toEqual({ action: "upload" });
    expect(onTurnError(409, { error: "ended" }, true)).toEqual({ action: "upload" });
  });
  it("resends the same index once on 409 gap and 409 conflict", () => {
    expect(onTurnError(409, { error: "gap" })).toEqual({ action: "resend" });
    expect(onTurnError(409, { error: "conflict" })).toEqual({ action: "resend" });
  });
  it("says the turn was not saved when a gap or conflict happens again after the resend", () => {
    const notSaved = { action: "lost", message: NOT_SAVED_MESSAGE };
    expect(onTurnError(409, { error: "gap" }, true)).toEqual(notSaved);
    expect(onTurnError(409, { error: "conflict" }, true)).toEqual(notSaved);
  });
  it("says the turn was not saved for any other answer the server refused", () => {
    const notSaved = { action: "lost", message: NOT_SAVED_MESSAGE };
    expect(onTurnError(400, null)).toEqual(notSaved);
    expect(onTurnError(413, { error: "too_large" })).toEqual(notSaved);
    expect(onTurnError(422, { error: "bad_request" })).toEqual(notSaved);
    expect(onTurnError(409, { error: "other" })).toEqual(notSaved);
    expect(onTurnError(409, null)).toEqual(notSaved);
    expect(onTurnError(499, null)).toEqual(notSaved);
  });
  it("shows Connection lost only when the network or the server failed", () => {
    const lost = { action: "lost", message: LOST_MESSAGE };
    expect(onTurnError(0, null)).toEqual(lost);
    expect(onTurnError(399, null)).toEqual(lost);
    expect(onTurnError(503, null)).toEqual(lost);
    expect(onTurnError(429, null)).toEqual(lost);
    expect(onTurnError(200, { error: "gap" })).toEqual(lost);
    expect(onTurnError(500, { error: "ended" })).toEqual(lost);
    expect(NOT_SAVED_MESSAGE).toBe("That turn could not be saved. Press Done to try again.");
  });
  it("words the message as the design says", () => {
    expect(LOST_MESSAGE).toBe(
      "Connection lost. We'll send your answer as soon as it's back. You can also end the call.",
    );
  });
});

describe("formatRemaining", () => {
  it("formats minutes and zero-padded seconds", () => {
    expect(formatRemaining(15 * 60000)).toBe("15:00");
    expect(formatRemaining(9 * 60000 + 5000)).toBe("9:05");
    expect(formatRemaining(59000)).toBe("0:59");
    expect(formatRemaining(60000)).toBe("1:00");
    expect(formatRemaining(61000)).toBe("1:01");
  });
  it("rounds partial seconds up so 0:00 means time is up", () => {
    expect(formatRemaining(1)).toBe("0:01");
    expect(formatRemaining(1000)).toBe("0:01");
    expect(formatRemaining(1001)).toBe("0:02");
    expect(formatRemaining(0)).toBe("0:00");
  });
  it("never shows a negative time", () => {
    expect(formatRemaining(-1)).toBe("0:00");
    expect(formatRemaining(-90000)).toBe("0:00");
  });
  it("does not wrap past 99 minutes", () => {
    expect(formatRemaining(125 * 60000)).toBe("125:00");
  });
});

describe("the typed test path", () => {
  it("skips the microphone only where typed turns are allowed", () => {
    expect(nextScreen("mic", { type: "skip" })).toBe("mic");
    expect(nextScreen("mic", { type: "skip", textAllowed: false })).toBe("mic");
    expect(nextScreen("mic", { type: "skip", textAllowed: "yes" })).toBe("mic");
    expect(nextScreen("mic", { type: "skip", textAllowed: true })).toBe("ready");
  });
  it("never reaches the final call without a microphone", () => {
    expect(nextScreen("ready", { type: "final" })).toBe("ready");
    expect(nextScreen("ready", { type: "final", hasMic: false })).toBe("ready");
    expect(nextScreen("ready", { type: "final", hasMic: "yes" })).toBe("ready");
    expect(nextScreen("ready", { type: "final", hasMic: true })).toBe("confirm");
  });
  it("can go back from ready to the microphone step", () => {
    expect(nextScreen("ready", { type: "mic" })).toBe("mic");
    expect(nextScreen("practice", { type: "mic" })).toBe("practice");
    expect(nextScreen("call", { type: "mic" })).toBe("call");
  });
  it("swaps Speak and Done for Send in a typed practice call, and keeps Redo", () => {
    expect(callControls("practice", true)).toEqual(["send", "redo", "end"]);
    expect(callControls("practice", false)).toEqual(["speak", "done", "redo", "end"]);
  });
  it("gives the final call the same buttons whether or not typed is asked for", () => {
    expect(callControls("call", true)).toEqual(["speak", "done", "end"]);
  });
  it("encodes a typed turn, trimmed", () => {
    expect(new TextDecoder().decode(typedTurnBytes("  who is this  "))).toBe("who is this");
  });
  it("rejects a blank, missing or over-long typed turn", () => {
    expect(typedTurnBytes("   ")).toBeNull();
    expect(typedTurnBytes(undefined)).toBeNull();
    expect(typedTurnBytes("x".repeat(TYPED_TURN_MAX_BYTES))).not.toBeNull();
    expect(typedTurnBytes("x".repeat(TYPED_TURN_MAX_BYTES + 1))).toBeNull();
    // Counted in bytes, not characters: 100 two-byte letters are 200 bytes.
    expect(typedTurnBytes("é".repeat(100))).toBeNull();
    expect(TYPED_TURN_MAX_BYTES).toBeLessThan(200);
  });
});

describe("stepFor", () => {
  it("names five steps in order", () => {
    expect(STEPS).toEqual(["Your name", "Briefing", "Microphone", "Practice", "Final call"]);
  });
  it("places every screen on a step", () => {
    const at = (screen) => stepFor(screen).index;
    expect(["name", "brief", "mic", "ready", "practice"].map(at)).toEqual([0, 1, 2, 3, 3]);
    expect(["confirm", "call", "uploading", "retry", "done"].map(at)).toEqual([4, 4, 4, 4, 4]);
  });
  it("is finished only on the done screen", () => {
    expect(stepFor("done").finished).toBe(true);
    for (const screen of ["name", "ready", "practice", "call", "uploading", "retry"]) {
      expect(stepFor(screen).finished).toBe(false);
    }
  });
  it("puts an unknown screen on the first step", () => {
    expect(stepFor("nowhere")).toEqual({ index: 0, finished: false });
    expect(stepFor("constructor")).toEqual({ index: 0, finished: false });
  });
});

describe("callPhase", () => {
  const none = { finishing: false, busy: false, listening: false, pending: false };
  it("is idle when nothing is happening", () => {
    expect(callPhase(none)).toBe("idle");
  });
  it("is listening while a turn is being recorded", () => {
    expect(callPhase({ ...none, listening: true })).toBe("listening");
  });
  it("asks for a resend when a turn is waiting and nothing is in flight", () => {
    expect(callPhase({ ...none, pending: true })).toBe("resend");
  });
  it("is sending while a request is in flight, even with a turn waiting", () => {
    expect(callPhase({ ...none, busy: true, pending: true })).toBe("sending");
    expect(callPhase({ ...none, busy: true, listening: true })).toBe("sending");
  });
  it("is ending once the call is finishing, whatever else is true", () => {
    expect(callPhase({ finishing: true, busy: true, listening: true, pending: true })).toBe(
      "ending",
    );
  });
});

describe("the sound check", () => {
  it("stays on the microphone step until sound was heard", () => {
    expect(nextScreen("mic", { type: "granted" })).toBe("mic");
    expect(nextScreen("mic", { type: "granted", heard: false })).toBe("mic");
    expect(nextScreen("mic", { type: "granted", heard: "yes" })).toBe("mic");
    expect(nextScreen("mic", { type: "granted", heard: true })).toBe("ready");
  });
  it("measures the peak of the samples in dBFS", () => {
    expect(peakDb(new Float32Array([0, 0, 0]))).toBe(Number.NEGATIVE_INFINITY);
    expect(peakDb([])).toBe(Number.NEGATIVE_INFINITY);
    expect(peakDb([0.1, -1, 0.5])).toBe(0);
    expect(peakDb([0.01, -0.1])).toBeCloseTo(-20, 5);
    expect(peakDb([0.001])).toBeCloseTo(-60, 5);
  });
  it("treats the level of the silent live recording as not heard, and speech as heard", () => {
    // The silent recording of 2026-11-21 peaked at -66.8 dB; quiet speech peaks near -30 dB.
    expect(-66.8 < HEARD_DB).toBe(true);
    expect(-30 >= HEARD_DB).toBe(true);
    expect(HEARD_DB).toBe(-45);
  });
  it("maps a level onto the meter between the floor and full scale", () => {
    expect(METER_FLOOR_DB).toBe(-70);
    expect(meterFraction(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(meterFraction(Number.NaN)).toBe(0);
    expect(meterFraction(-70)).toBe(0);
    expect(meterFraction(-35)).toBeCloseTo(0.5, 5);
    expect(meterFraction(0)).toBe(1);
    expect(meterFraction(6)).toBe(1);
  });
  it("reports listening, then silent after the wait, and heard at any time", () => {
    expect(MIC_CHECK_PATIENCE_MS).toBe(6000);
    expect(micCheck(false, 0)).toBe("listening");
    expect(micCheck(false, 5999)).toBe("listening");
    expect(micCheck(false, 6000)).toBe("silent");
    expect(micCheck(true, 0)).toBe("heard");
    expect(micCheck(true, 60000)).toBe("heard");
  });
});

describe("micConstraints", () => {
  it("asks for the default microphone unless a device id string is given", () => {
    expect(micConstraints()).toEqual({
      audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: true },
    });
    expect(micConstraints("")).toEqual({
      audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: true },
    });
    expect(micConstraints(null)).toEqual({
      audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: true },
    });
  });
  it("ignores a click event passed in by a button handler", () => {
    expect(micConstraints({ type: "click", target: {} })).toEqual({
      audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: true },
    });
    expect(micConstraints(7)).toEqual({
      audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: true },
    });
  });
  it("asks for exactly the chosen microphone", () => {
    expect(micConstraints("abc123")).toEqual({
      audio: {
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: true,
        deviceId: { exact: "abc123" },
      },
    });
  });
});

describe("callCopy", () => {
  it("interviewer copy names the client, role and interviewer, never the mock call", () => {
    const copy = callCopy({
      kind: "interviewer",
      clientName: "Acme Inc",
      role: "Virtual Assistant",
      interviewerName: "Alex",
    });
    expect(copy.heading).toBe("Virtual Assistant interview");
    expect(copy.lead).toContain("Acme Inc");
    expect(copy.lead).toContain("Alex");
    expect(copy.steps.at(-1)).toBe("Interview");
    expect(copy.finalLabel).toBe("Your interview");
    const all = Object.values(copy).flat().join(" ");
    expect(all).not.toMatch(/mock call|prospect|scripted/i);
  });
  it("mock-call copy keeps the prospect language", () => {
    const copy = callCopy({ kind: "mock-call", interviewerName: "John" });
    expect(copy.heading).toBe("Mock call");
    expect(copy.person).toBe("John");
    expect(copy.personRole).toBe("Prospect");
    expect(copy.steps).toEqual(STEPS);
  });
  it("missing definition fields fall back without blanks", () => {
    const copy = callCopy({ kind: "interviewer" });
    expect(copy.heading).toBe("Interview");
    expect(copy.person).toBe("Your interviewer");
    expect(copy.lead).not.toContain("undefined");
  });
});

describe("initials and presenceState", () => {
  it("takes up to two initials", () => {
    expect(initials("Alex")).toBe("A");
    expect(initials("Alex Rivera")).toBe("AR");
    expect(initials("")).toBe("?");
  });
  it("speaking wins over listening, ending wins over all", () => {
    expect(presenceState({ speaking: true, listening: true })).toBe("speaking");
    expect(presenceState({ listening: true, busy: true })).toBe("listening");
    expect(presenceState({ busy: true })).toBe("thinking");
    expect(presenceState({})).toBe("your-turn");
    expect(presenceState({ speaking: true, finishing: true })).toBe("ending");
  });
});

describe("splitSpeechText", () => {
  it("keeps short lines whole and splits a long Gary opening under the cap", () => {
    expect(splitSpeechText("Hello?")).toEqual(["Hello?"]);
    const opening =
      "Hi, thanks for calling the city offices, this is the front desk and I only have a moment between meetings this morning. " +
      "Before we go any further, can you tell me in about thirty seconds what this is about and why you are calling our city specifically today?";
    const chunks = splitSpeechText(opening);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(200);
    expect(chunks.join(" ")).toBe(opening);
  });
});

describe("voice harness core", () => {
  it("endpoints on silence and detects barge-in", async () => {
    const { createEndpointer, harnessCompletion, latencySummary, splitSentences } = await import(
      "./call-core.js"
    );
    const vad = createEndpointer({ silenceMs: 200, minSpeechMs: 100 });
    vad.feed(-30, 0);
    expect(vad.feed(-30, 100)).toBe("speech_start");
    vad.feed(-70, 200);
    expect(vad.feed(-70, 400)).toBe("speech_end");
    const vad2 = createEndpointer();
    // Echo guard: brief or quiet prospect bleed does not barge in.
    expect(vad2.feed(-42, 0, true)).toBe(null);
    expect(vad2.feed(-30, 100, true)).toBe(null);
    vad2.feed(-30, 250, true);
    expect(vad2.feed(-30, 400, true)).toBeNull();
    expect(vad2.feed(-30, 550, true)).toBe("barge_in");
    expect(splitSentences("One. Two? Three")).toEqual(["One.", "Two?", "Three"]);
    expect(latencySummary([100, 200, 300]).p50).toBe(200);
    const manifest = [
      { turnIndex: 1, speaker: "candidate", startMs: 0, endMs: 500 },
      { turnIndex: 0, speaker: "prospect", startMs: 600, endMs: 1200 },
    ];
    expect(
      harnessCompletion({
        finalLinePlayed: true,
        candidateConfirmed: true,
        manifest,
        voiceOutcomes: [{ turnIndex: 0, status: "played" }],
      }).complete,
    ).toBe(true);
    expect(
      harnessCompletion({ finalLinePlayed: true, candidateConfirmed: true, manifest }).complete,
    ).toBe(false);
    expect(
      harnessCompletion({ finalLinePlayed: true, candidateConfirmed: false, manifest }).complete,
    ).toBe(false);
  });
});

describe("silence does not auto-start turns", async () => {
  const { createEndpointer } = await import("./call-core.js");
  it("brief noise and echo tail never start speech", () => {
    const endpointer = createEndpointer();
    expect(endpointer.feed(-30, 0)).toBeNull();
    expect(endpointer.feed(-60, 100)).toBeNull();
    expect(endpointer.feed(-60, 2000)).toBeNull();
  });
  it("sustained candidate speech starts, long pause ends once", () => {
    const endpointer = createEndpointer();
    endpointer.feed(-30, 0);
    expect(endpointer.feed(-30, 100)).toBe("speech_start");
    endpointer.feed(-30, 400);
    expect(endpointer.feed(-60, 1000)).toBeNull();
    expect(endpointer.feed(-60, 1300)).toBeNull();
    expect(endpointer.feed(-60, 1500)).toBe("speech_end");
    expect(endpointer.feed(-60, 5000)).toBeNull();
  });
});

describe("verification fixes Dec 23", () => {
  it("silent or short Done cannot confirm, audible Done can", async () => {
    const { confirmationHeard, HEARD_DB } = await import("./call-core.js");
    expect(
      confirmationHeard({ peakDb: -70, hasAnalyser: true, durationMs: 2000, blobSize: 5000 }),
    ).toBe(false);
    expect(
      confirmationHeard({
        peakDb: HEARD_DB + 5,
        hasAnalyser: true,
        durationMs: 200,
        blobSize: 5000,
      }),
    ).toBe(false);
    expect(
      confirmationHeard({ peakDb: HEARD_DB + 5, hasAnalyser: true, durationMs: 900, blobSize: 0 }),
    ).toBe(false);
    expect(
      confirmationHeard({
        peakDb: HEARD_DB + 5,
        hasAnalyser: true,
        durationMs: 900,
        blobSize: 5000,
      }),
    ).toBe(true);
  });

  it("recording timer returns real start and duration", async () => {
    const { createRecordingTimer } = await import("./call-core.js");
    let now = 10000;
    const timer = createRecordingTimer(() => now);
    expect(timer.startedAt).toBe(10000);
    now = 13400;
    expect(timer.stop()).toBe(3400);
    expect(timer.durationMs).toBe(3400);
    now = 20000;
    expect(timer.stop()).toBe(3400);
  });

  it("barge-in resolves the playback promise as interrupted", async () => {
    const { playInterruptibly } = await import("./call-core.js");
    const audio = new EventTarget();
    audio.play = () => new Promise(() => {});
    let interrupt = null;
    const played = playInterruptibly(audio, (fn) => {
      interrupt = fn;
    });
    expect(typeof interrupt).toBe("function");
    interrupt();
    await expect(played).resolves.toBe("interrupted");
    const audio2 = new EventTarget();
    audio2.play = () => Promise.resolve();
    const ended = playInterruptibly(audio2, () => {});
    audio2.dispatchEvent(new Event("ended"));
    await expect(ended).resolves.toBe("ended");
  });
});

describe("hearing the candidate", async () => {
  const core = await import("./call-core.js");
  const { createEndpointer, createNoiseFloor, turnAfterSpeech, tailWaitMs } = core;

  function run(endpointer, frames, from = 0) {
    const events = [];
    frames.forEach((db, i) => {
      const event = endpointer.feed(db, from + i * 100);
      if (event) events.push([event, from + i * 100]);
    });
    return events;
  }
  const hold = (db, seconds) => Array(Math.round(seconds * 10)).fill(db);
  const speech = (db, seconds) =>
    Array.from({ length: Math.round(seconds * 10) }, (_, i) => (i % 5 === 4 ? db - 22 : db));

  it("hears a quiet speaker in a quiet room", () => {
    const events = run(createEndpointer(), [...hold(-72, 2), ...speech(-47, 2), ...hold(-72, 2)]);
    expect(events.map(([event]) => event)).toEqual(["speech_start", "speech_end"]);
  });

  it("learns a noisy room before the call and does not take the noise for speech", () => {
    const noise = createNoiseFloor();
    hold(-38, 5).forEach((db, i) => {
      noise.feed(db, i * 100);
    });
    const endpointer = createEndpointer({ noise });
    const events = run(endpointer, [...hold(-38, 3), ...speech(-14, 2), ...hold(-38, 2)], 5000);
    expect(events.map(([event]) => event)).toEqual(["speech_start", "speech_end"]);
    expect(events[0][1]).toBeGreaterThanOrEqual(8000);
  });

  it("knows how long someone has talked without a real pause, and only while they are talking", () => {
    const endpointer = createEndpointer();
    run(endpointer, [...hold(-70, 1), ...speech(-20, 30), ...hold(-70, 1), ...speech(-20, 9.8)]);
    expect(endpointer.talkingMs(41_700)).toBeGreaterThan(40_000);
    endpointer.feed(-70, 41_800);
    expect(endpointer.talkingMs(41_800)).toBe(0);
    run(endpointer, [...hold(-70, 3), ...speech(-20, 1)], 41_900);
    expect(endpointer.talkingMs(45_700)).toBeLessThan(1000);
  });

  it("does not take someone who keeps talking for a barge-in until they have gone quiet once", () => {
    const over = (from, frames, endpointer) => {
      const events = [];
      frames.forEach((db, i) => {
        const event = endpointer.feed(db, from + i * 100, true);
        if (event) events.push(event);
      });
      return events;
    };
    const endpointer = createEndpointer();
    run(endpointer, [...hold(-70, 1), ...speech(-20, 5)]);
    endpointer.waitForQuiet();
    endpointer.reset();
    expect(over(6000, hold(-20, 6), endpointer)).toEqual([]);
    expect(over(12_000, [...hold(-70, 1), ...hold(-20, 1)], endpointer)).toEqual(["barge_in"]);

    endpointer.waitForQuiet();
    expect(run(endpointer, speech(-20, 1), 14_000)).toEqual([]);
    endpointer.stopWaiting();
    expect(run(endpointer, speech(-20, 1), 15_000)[0]?.[0]).toBe("speech_start");
  });

  it("waits less after a short answer and longer after a long one", () => {
    const pause = (seconds) => {
      const endpointer = createEndpointer();
      const events = run(endpointer, [...speech(-20, seconds), ...hold(-70, 3)]);
      return events[1][1] - endpointer.lastVoicedAt;
    };
    expect(pause(0.9)).toBe(1000);
    expect(pause(3)).toBe(1200);
    expect(pause(8)).toBe(1600);
  });

  it("sends a one-word yes only when the prospect asked something", () => {
    const [, short] = run(createEndpointer(), [
      ...hold(-70, 1),
      ...hold(-20, 0.3),
      ...hold(-70, 2),
    ]);
    expect(short[0]).toBe("too_short");
    expect(turnAfterSpeech("too_short", "Just to confirm, Thursday at 10am?")).toBe("send");
    expect(turnAfterSpeech("too_short", "Sorry, I didn't catch that. Say that again?")).toBe(
      "discard",
    );
    expect(turnAfterSpeech("too_short", "We already use Xpress.")).toBe("discard");
    expect(turnAfterSpeech("speech_end", "Okay.")).toBe("send");
    expect(turnAfterSpeech(null, "Who is this?")).toBeNull();
  });

  it("waits out the pre-roll after a fast Done, and not after a pause", () => {
    expect(tailWaitMs(1000, 1000)).toBe(550);
    expect(tailWaitMs(1000, 1900)).toBe(0);
    expect(tailWaitMs(null, 1900)).toBe(0);
  });
});

describe("speaking the prospect's lines", async () => {
  const { splitSpeechText, voiceErrorCode, sessionErrorText, silentTurns, missingFromMix } =
    await import("./call-core.js");
  const server = await import("../src/tts/chunk.ts");

  it("splits a line the same way on both sides, first sentence first", () => {
    const lines = [
      "Okay. Go ahead.",
      "We can meet Thursday at 10 a.m. if that works. Who is this?",
      "It costs $5.50 a month. Dr. Lee said so. Is that right?",
      `${"We already use Xpress Bill Pay and residents like it, ".repeat(6)}so why change?`,
      "",
    ];
    for (const line of lines) {
      for (const lead of [true, false]) {
        const parts = splitSpeechText(line, undefined, lead);
        expect(parts).toEqual(server.splitSpeechText(line, undefined, lead));
        expect(parts.join(" ")).toBe(line.trim());
      }
    }
    expect(splitSpeechText(lines[1], undefined, true)).toEqual([
      "We can meet Thursday at 10 a.m. if that works.",
      "Who is this?",
    ]);
  });

  it("names the provider and status, and gives a plain reason a call can't start", () => {
    expect(voiceErrorCode(502, "Deepgram answered 401: no")).toBe("deepgram_401");
    expect(voiceErrorCode(502, "Groq answered 429: slow")).toBe("groq_429");
    expect(voiceErrorCode(502, "TimeoutError")).toBe("tts_502");
    expect(sessionErrorText(409, "final_already_completed")).toContain("already saved");
    expect(sessionErrorText(429, "rate_limited")).toContain("Wait");
  });

  it("finds a line with no sound under it", () => {
    const samples = new Float32Array(8000 * 10);
    samples.fill(0.2, 8000, 8000 * 3);
    const lines = [
      { turnIndex: 0, startMs: 1000, endMs: 3000 },
      { turnIndex: 1, startMs: 6000, endMs: 8000 },
      { turnIndex: 2, startMs: 9000, endMs: 9100 },
    ];
    expect(silentTurns(samples, 8000, lines)).toEqual([1]);
  });

  it("finds prospect lines that only the prospect's own track has, even in a noisy room", () => {
    const prospect = new Float32Array(8000 * 9).fill(0.3);
    const mix = new Float32Array(8000 * 9).fill(0.03);
    mix.fill(0.25, 0, 8000 * 4);
    const lines = [
      { turnIndex: 0, startMs: 1000, endMs: 3000 },
      { turnIndex: 1, startMs: 6000, endMs: 8000 },
    ];
    expect(missingFromMix(mix, prospect, 8000, lines)).toEqual([1]);
    expect(missingFromMix(mix, prospect.fill(0), 8000, lines)).toEqual([]);
  });
});
