// Pure logic for the call page. No DOM, so vitest can run it under plain Node.

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const NAME_MAX = 80;
export const LOST_MESSAGE =
  "Connection lost. We'll send your answer as soon as it's back. You can also end the call.";
export const BUSY_MESSAGE = "Too many turns at once. Wait a moment, then press Done again.";
export const NOT_SAVED_MESSAGE = "That turn could not be saved. Press Done to try again.";

// Chrome and Safari record MP4 and its duration is readable; Chrome's WebM has none.
const MIME_PREFERENCE = ["audio/mp4", "audio/webm;codecs=opus", "audio/ogg;codecs=opus"];

const PART_WAY_PREFERENCE = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus"];

export function pickPartWayMimeType(isTypeSupported) {
  return PART_WAY_PREFERENCE.find((type) => isTypeSupported(type)) ?? null;
}

const EXTENSIONS = { "audio/mp4": "mp4", "audio/webm": "webm", "audio/ogg": "ogg" };

/** The first supported recording type, or null when the browser supports none of them. */
export function pickMimeType(isTypeSupported) {
  for (const type of MIME_PREFERENCE) {
    if (isTypeSupported(type)) return type;
  }
  return null;
}

/** File extension for a recorded type; parameters such as ";codecs=opus" are ignored. */
export function recordingExtension(mime) {
  const base = String(mime).split(";")[0].trim().toLowerCase();
  return EXTENSIONS[base] ?? "bin";
}

/** True for a name the server accepts: 1 to 80 characters after trimming. */
export function validName(name) {
  if (typeof name !== "string") return false;
  const length = [...name.trim()].length;
  return length >= 1 && length <= NAME_MAX;
}

export function tooLargeToUpload(bytes) {
  return bytes > MAX_UPLOAD_BYTES;
}

// screen -> event type -> next screen. Guards for the events that need input are in nextScreen.
const TRANSITIONS = {
  name: { submit: "brief" },
  brief: { accept: "mic" },
  mic: { granted: "ready", skip: "ready" },
  ready: { practice: "practice", final: "confirm", mic: "mic" },
  practice: { end: "ready" },
  confirm: { start: "call", back: "ready" },
  call: { end: "uploading" },
  uploading: { uploaded: "done", failed: "retry" },
  retry: { retry: "uploading" },
  done: {},
};

/**
 * The screen order is name, brief, mic, ready, confirm, call, uploading, done, plus uploading
 * to retry. From ready the candidate can also run practice calls and come back to ready.
 * An event that does not apply, or whose guard fails, leaves the screen unchanged.
 */
export function nextScreen(screen, event) {
  const type = event?.type;
  const row = Object.hasOwn(TRANSITIONS, screen) ? TRANSITIONS[screen] : {};
  const next = Object.hasOwn(row, type) ? row[type] : undefined;
  if (next === undefined) return screen;
  if (screen === "name" && !validName(event.name)) return screen;
  if (screen === "brief" && event.noticeTicked !== true) return screen;
  // Skipping the microphone is a test path: only where the page says typed turns are allowed.
  if (screen === "mic" && type === "skip" && event.textAllowed !== true) return screen;
  // A silent microphone would make a silent graded recording, so sound must be heard first.
  if (screen === "mic" && type === "granted" && event.heard !== true) return screen;
  // The final call is recorded, so it cannot be reached without a microphone.
  if (screen === "ready" && type === "final" && event.hasMic !== true) return screen;
  // The final call starts only from the confirm screen, after the candidate ticks the box.
  if (screen === "confirm" && type === "start" && event.confirmed !== true) return screen;
  return next;
}

/**
 * The buttons on a call screen. Practice can be redone; the final call is one attempt.
 * A practice call without a microphone (the typed test path) swaps Speak and Done for Send.
 */
export function callControls(screen, typed = false) {
  if (screen === "practice" && typed) return ["send", "redo", "end"];
  if (screen === "practice") return ["speak", "done", "redo", "end"];
  if (screen === "call") return ["speak", "done", "end"];
  return [];
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** True for a 5xx, or for the host's own 429: the app answers its refusals in JSON. */
export function hostTurnedAway(response) {
  if (response.status >= 500) return true;
  const type = response.headers?.get?.("content-type") ?? "";
  return response.status === 429 && !type.includes("json");
}

/**
 * POSTs the form, retrying only network errors, a busy host and 5xx answers, waiting 1 s then 2 s.
 * Returns the last response (a 5xx one if every attempt got a 5xx) or throws the last network error.
 */
export async function postWithRetry(fetchFn, url, form, attempts = 3, sleep = defaultSleep) {
  for (let attempt = 1; ; attempt++) {
    let response;
    try {
      response = await fetchFn(url, { method: "POST", body: form });
    } catch (error) {
      if (attempt >= attempts) throw error;
      await sleep(1000 * 2 ** (attempt - 1));
      continue;
    }
    if (!hostTurnedAway(response) || attempt >= attempts) return response;
    await sleep(1000 * 2 ** (attempt - 1));
  }
}

/**
 * What the page does after a failed turn request. Status 0 means the network failed.
 * A gap or conflict is resent once with the same index; `resent` says that already happened.
 */
export function onTurnError(status, body, resent = false) {
  if (status === 409 && body?.error === "ended") return { action: "upload" };
  const retryable = body?.error === "gap" || body?.error === "conflict";
  if (status === 409 && retryable && !resent) return { action: "resend" };
  // The server answered, so the connection is fine: say the turn was not saved.
  if (status === 429 && body?.error) return { action: "lost", message: BUSY_MESSAGE };
  if (status >= 400 && status < 500 && status !== 429) {
    return { action: "lost", message: NOT_SAVED_MESSAGE };
  }
  return { action: "lost", message: LOST_MESSAGE };
}

// A working microphone picks up speech far above this; a muted or wrong input stays below it.
export const HEARD_DB = -45;
export const METER_FLOOR_DB = -70;
export const MIC_CHECK_PATIENCE_MS = 6000;

/**
 * What to ask the browser for: the default microphone, or one chosen in the picker.
 * Anything that is not a device id (a click event, say) means the default.
 */
export function micConstraints(deviceId) {
  const audio = { echoCancellation: true, noiseSuppression: false, autoGainControl: true };
  if (typeof deviceId !== "string" || deviceId === "") return { audio };
  return { audio: { ...audio, deviceId: { exact: deviceId } } };
}

/** Peak level of time-domain samples (-1..1) in dBFS; -Infinity for digital silence. */
export function peakDb(samples) {
  let peak = 0;
  for (const sample of samples) {
    const size = Math.abs(sample);
    if (size > peak) peak = size;
  }
  return peak === 0 ? Number.NEGATIVE_INFINITY : 20 * Math.log10(peak);
}

/** Where a level sits on the meter: 0 at the floor or below, 1 at full scale. */
export function meterFraction(db) {
  if (!(db > METER_FLOOR_DB)) return 0;
  return Math.min(1, (db - METER_FLOOR_DB) / -METER_FLOOR_DB);
}

/** The sound check: "heard" once any sound passed the threshold, "silent" after a patient wait. */
export function micCheck(heard, elapsedMs) {
  if (heard) return "heard";
  return elapsedMs >= MIC_CHECK_PATIENCE_MS ? "silent" : "listening";
}

/** "m:ss", rounded up so the clock shows 0:00 only once time has run out. */
export function formatRemaining(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return `${minutes}:${seconds}`;
}

export const STEPS = ["Your name", "Briefing", "Microphone", "Practice", "Final call"];

const STEP_OF = {
  name: 0,
  brief: 1,
  mic: 2,
  ready: 3,
  practice: 3,
  confirm: 4,
  call: 4,
  uploading: 4,
  retry: 4,
  done: 4,
};

/** Where a screen sits in the five steps: its 0-based index, and whether the flow is finished. */
export function stepFor(screen) {
  const index = Object.hasOwn(STEP_OF, screen) ? STEP_OF[screen] : 0;
  return { index, finished: screen === "done" };
}

// The demo transcriber echoes a turn only when it is under 200 bytes, so typed turns stay below.
export const TYPED_TURN_MAX_BYTES = 190;

/** The bytes of a typed practice turn, or null when it is blank or too long to be echoed. */
export function typedTurnBytes(text) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (trimmed === "") return null;
  const bytes = new TextEncoder().encode(trimmed);
  return bytes.byteLength > TYPED_TURN_MAX_BYTES ? null : bytes;
}

/**
 * What the candidate is doing on a call screen, which decides the one main button shown:
 * Speak when idle, Done while listening or when a turn must be sent again, none while busy.
 */
export function callPhase({ finishing, busy, listening, pending }) {
  if (finishing) return "ending";
  if (busy) return "sending";
  if (listening) return "listening";
  if (pending) return "resend";
  return "idle";
}

/**
 * Every candidate-facing word that depends on what kind of call this is. The page config
 * carries kind ("interviewer" or "mock-call"), clientName, role and interviewerName; the
 * pilot mock call has none of the definition fields and keeps its original copy. Pure, so
 * the copy for each mode is pinned by tests and the page never hardcodes mock-call text on
 * an interview.
 */
export function callCopy(cfg = {}) {
  const interview = cfg.kind === "interviewer";
  const person = cfg.interviewerName || (interview ? "Your interviewer" : "John");
  const client = cfg.clientName || "";
  const role = cfg.role || "";
  if (!interview) {
    return {
      kind: "mock-call",
      person,
      personRole: "Prospect",
      heading: "Mock call",
      lead: "You will practise a sales call with a prospect, then make one recorded final call.",
      steps: STEPS,
      briefClientHeading: "The client",
      briefTaskHeading: "Your task",
      readyHeading: "Practice, then make your final call",
      practiceLabel: "Practice call",
      finalLabel: "Final call",
      startPractice: "Start practice call",
      startFinal: "Make my final call",
      voiceLabel: "Prospect voice: pick the one you are most comfortable with.",
      confirmHeading: "Start your final call?",
      confirmTick: "I am ready to make my final call",
      confirmStart: "Start final call",
      confirmBack: "Back to practice",
      gradedLine: "Recorded and graded. One attempt, with no redo.",
      recordedTick: "I understand my final call is recorded",
      openingHint: "Press Speak and say your opening line.",
      typedHint: "Type your opening line and press Send.",
      speakingLine: `${person} is speaking…`,
      doneHeading: "Call complete",
      doneLine: "Paste this link into your Paid Test document.",
      endPractice: "End practice",
      endFinal: "End Call",
      practiceFootnote:
        "Your speech is still sent to the speech-to-text and AI services so the prospect can answer.",
    };
  }
  const forRole = role ? ` for the ${role} role` : "";
  const atClient = client ? ` with ${client}` : "";
  return {
    kind: "interviewer",
    person,
    personRole: "AI interviewer",
    heading: role ? `${role} interview` : "Interview",
    lead: `A short voice interview${forRole}${atClient}. ${person} will ask the questions; answer out loud, in your own words.`,
    steps: ["Your name", "Briefing", "Microphone", "Practice", "Interview"],
    briefClientHeading: client ? `About ${client}` : "About the client",
    briefTaskHeading: "How it works",
    readyHeading: "Practice first, then your interview",
    practiceLabel: "Practice interview",
    finalLabel: "Your interview",
    startPractice: "Start practice interview",
    startFinal: "Start my interview",
    voiceLabel: `${person}'s voice: pick the one you are most comfortable with.`,
    confirmHeading: "Start your interview?",
    confirmTick: "I am ready to start my interview",
    confirmStart: "Start interview",
    confirmBack: "Back to practice",
    gradedLine: "Recorded and reviewed by the hiring team. One attempt, with no redo.",
    recordedTick: "I understand my interview is recorded",
    openingHint: `${person} will open the interview. Press Speak when it is your turn.`,
    typedHint: "Type your answer and press Send.",
    speakingLine: `${person} is speaking…`,
    doneHeading: "Interview complete",
    doneLine:
      "Thank you. The hiring team will review your interview and be in touch about next steps. Keep this link for your records.",
    endPractice: "End practice",
    endFinal: "End interview",
    practiceFootnote:
      "Your speech is still sent to the speech-to-text and AI services so the interviewer can respond.",
  };
}

/** Up to two initials for the presence avatar, from a display name. */
export function initials(name) {
  const words = String(name ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return "?";
  return words
    .slice(0, 2)
    .map((word) => [...word][0].toUpperCase())
    .join("");
}

/**
 * What the person on the line is doing, for the presence header. Speaking wins, then the
 * candidate talking, then the wait for the reply, then the candidate's turn.
 */
export function presenceState({ speaking, listening, busy, finishing }) {
  if (finishing) return "ending";
  if (speaking) return "speaking";
  if (listening) return "listening";
  if (busy) return "thinking";
  return "your-turn";
}

export const PRESENCE_WORDS = {
  speaking: "Speaking",
  listening: "Listening to you",
  thinking: "Thinking",
  "your-turn": "Your turn",
  ending: "Wrapping up",
};

/**
 * Split a spoken line into chunks under the TTS vendor cap (200 characters).
 * Mirrors src/tts/chunk.ts so the page knows how many chunks to fetch and play in
 * sequence; the server splits authoritatively. Nothing is truncated.
 */
export const MAX_SPEECH_CHUNK_CHARS = 200;

const ALWAYS_JOINED = /(?:^|\s)(?:mr|mrs|ms|dr|st|jr|sr)\.$/i;
const MAYBE_JOINED = /(?:^|\s|\d)(?:[ap]\.m|e\.g|i\.e|u\.s|etc|vs|no)\.$/i;

export function splitSentences(text) {
  const clean = String(text ?? "")
    .trim()
    .replace(/\s+/g, " ");
  const sentences = [];
  let start = 0;
  for (const match of clean.matchAll(/[.!?…]+["')\]]*(?=\s|$)/g)) {
    const end = match.index + match[0].length;
    const sentence = clean.slice(start, end).trim();
    const rest = clean.slice(end).trim();
    if (rest !== "" && ALWAYS_JOINED.test(sentence)) continue;
    if (/^[a-z]/.test(rest) && MAYBE_JOINED.test(sentence)) continue;
    if (sentence !== "") sentences.push(sentence);
    start = end;
  }
  const tail = clean.slice(start).trim();
  if (tail !== "") sentences.push(tail);
  return sentences;
}

const LEAD_MIN_CHARS = 25;

export function splitSpeechText(text, maxChars = MAX_SPEECH_CHUNK_CHARS, lead = false) {
  if (lead) {
    const sentences = splitSentences(text);
    let first = sentences.shift() ?? "";
    while (first.length < LEAD_MIN_CHARS && sentences.length > 0) {
      first = `${first} ${sentences.shift()}`;
    }
    return [first, sentences.join(" ")].flatMap((part) => splitSpeechText(part, maxChars));
  }
  const clean = String(text ?? "")
    .trim()
    .replace(/\s+/g, " ");
  if (clean === "") return [];
  if (clean.length <= maxChars) return [clean];
  const sentences = splitSentences(clean);
  const pieces = [];
  for (const sentence of sentences) {
    const trimmed = sentence.trim();
    if (trimmed === "") continue;
    if (trimmed.length <= maxChars) {
      pieces.push(trimmed);
      continue;
    }
    let rest = trimmed;
    while (rest.length > maxChars) {
      const window = rest.slice(0, maxChars + 1);
      let cut = Math.max(
        window.lastIndexOf(", "),
        window.lastIndexOf("; "),
        window.lastIndexOf(": "),
        window.lastIndexOf(" — "),
        window.lastIndexOf(" - "),
      );
      if (cut >= maxChars * 0.4) {
        cut += 1;
      } else {
        cut = window.lastIndexOf(" ");
        if (cut < maxChars * 0.4) cut = maxChars;
      }
      pieces.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest !== "") pieces.push(rest);
  }
  const chunks = [];
  for (const piece of pieces) {
    const last = chunks[chunks.length - 1];
    if (last !== undefined && last.length + 1 + piece.length <= maxChars) {
      chunks[chunks.length - 1] = `${last} ${piece}`;
    } else {
      chunks.push(piece);
    }
  }
  return chunks;
}

/** Voice harness: energy VAD endpointer. Pure state machine fed peak dB samples.
 *  Speech start while prospect speaks is barge-in. Silence after speech is endpoint.
 *  Push-to-talk remains the fallback when harness is off or VAD never fires. */
export const QUIET_THRESHOLD_DB = -50;
export const LOUD_THRESHOLD_DB = -30;
export const PREROLL_MS = 500;

export function createNoiseFloor(startDb = -52) {
  const mins = Array(6).fill(startDb);
  let current = startDb;
  let bucketEnd = null;
  return {
    feed(db, nowMs) {
      bucketEnd ??= nowMs + 500;
      if (nowMs >= bucketEnd) {
        mins.shift();
        mins.push(current);
        current = Number.isFinite(db) ? db : -100;
        bucketEnd = nowMs + 500;
      } else current = Math.min(current, Number.isFinite(db) ? db : -100);
    },
    get db() {
      return Math.min(...mins, Math.max(current, startDb));
    },
  };
}

export const CUT_IN_AFTER_MS = 40_000;
export const SILENCE_AFTER_MS = 9000;
export const EARLY_AFTER_MS = 700;
const EARLY_PER_TURN = 5;
const QUIET_MARGIN_DB = 3;
const GONE_QUIET_MS = 800;
const HEARD_LATELY_MS = 5000;

export function createEndpointer({
  marginDb = 10,
  silenceMs = 1200,
  minSpeechMs = 400,
  noise = createNoiseFloor(),
} = {}) {
  let inSpeech = false;
  let bargeMs = 0;
  let speechMs = 0;
  let silenceMsRun = 0;
  let lastAt = null;
  let lastVoicedAt = null;
  let speakingSince = null;
  let quietMs = null;
  const lately = [];
  const pauseFor = (spokenMs) => {
    if (spokenMs > 4000) return silenceMs + 400;
    return spokenMs < 1500 ? Math.min(silenceMs, 1000) : silenceMs;
  };
  return {
    get lastVoicedAt() {
      return lastVoicedAt;
    },
    loudestSince(time) {
      return Math.max(...lately.filter((heard) => heard.at > time).map((heard) => heard.db));
    },
    get thresholdDb() {
      return Math.min(LOUD_THRESHOLD_DB, Math.max(QUIET_THRESHOLD_DB, noise.db + marginDb));
    },
    get pausedMs() {
      return inSpeech && speechMs >= minSpeechMs ? silenceMsRun : 0;
    },
    talkingMs(nowMs) {
      return inSpeech && lastVoicedAt === nowMs ? nowMs - speakingSince : 0;
    },
    waitForQuiet() {
      quietMs = 0;
    },
    stopWaiting() {
      if (quietMs === null) return;
      quietMs = null;
      this.reset();
    },
    reset() {
      inSpeech = false;
      bargeMs = 0;
      speechMs = 0;
      silenceMsRun = 0;
    },
    feed(db, nowMs, prospectSpeaking = false) {
      const dt = lastAt === null ? 100 : Math.max(0, nowMs - lastAt);
      lastAt = nowMs;
      lately.push({ at: nowMs, db });
      while (lately[0].at < nowMs - HEARD_LATELY_MS) lately.shift();
      noise.feed(db, nowMs);
      const threshold = this.thresholdDb;
      if (quietMs !== null) {
        quietMs = db < threshold + (prospectSpeaking ? 10 : 0) ? quietMs + dt : 0;
        if (quietMs >= GONE_QUIET_MS) this.stopWaiting();
        return null;
      }
      if (prospectSpeaking && !inSpeech) {
        if (db < threshold + 10) {
          bargeMs = 0;
          return null;
        }
        bargeMs += dt;
        if (bargeMs < 450) return null;
        inSpeech = true;
        speakingSince = nowMs;
        lastVoicedAt = nowMs;
        speechMs = bargeMs;
        silenceMsRun = 0;
        bargeMs = 0;
        return "barge_in";
      }
      if (db >= threshold) {
        lastVoicedAt = nowMs;
        speechMs += dt;
        silenceMsRun = 0;
        if (inSpeech || speechMs < 200) return null;
        inSpeech = true;
        speakingSince = nowMs;
        return "speech_start";
      }
      if (!inSpeech) {
        speechMs = 0;
        return null;
      }
      silenceMsRun += dt;
      if (silenceMsRun < pauseFor(speechMs)) return null;
      const spokenMs = speechMs;
      this.reset();
      return spokenMs >= minSpeechMs ? "speech_end" : "too_short";
    },
  };
}

export function earlyDue(turn, endpointer) {
  if (!turn.partWay || turn.cutIn || (turn.earlyTries ?? 0) >= EARLY_PER_TURN) return false;
  if (endpointer.pausedMs < EARLY_AFTER_MS) return false;
  return turn.early?.voicedAt !== endpointer.lastVoicedAt;
}

export function earlyHolds(early, endpointer) {
  if (!early?.sent) return false;
  if (early.voicedAt !== endpointer.lastVoicedAt) return false;
  return endpointer.loudestSince(early.heardUntil) < endpointer.thresholdDb - QUIET_MARGIN_DB;
}

export function coversSpeech(audioMs, startedAt, voicedAt) {
  return audioMs >= voicedAt - startedAt + PREROLL_MS;
}

export function lineWaitCapMs(text) {
  return 15_000 + 100 * String(text ?? "").length;
}

export function fetchWithin(ms, fetchFn = (url, init) => fetch(url, init)) {
  return async (url, init) => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), ms);
    try {
      return await fetchFn(url, { ...init, signal: abort.signal });
    } finally {
      clearTimeout(timer);
    }
  };
}

export function turnAfterSpeech(event, prospectLine) {
  if (event === "speech_end") return "send";
  if (event !== "too_short") return null;
  const line = prospectLine ?? "";
  if (
    /didn'?t catch|cut out|line dropped|missed that|breaking up|check your microphone/i.test(line)
  ) {
    return "discard";
  }
  return /\?["')\]]*\s*$/.test(line) ? "send" : "discard";
}

export function tailWaitMs(lastVoicedAt, nowMs) {
  if (lastVoicedAt === null) return 0;
  return Math.max(0, Math.min(PREROLL_MS, PREROLL_MS - (nowMs - lastVoicedAt)) + 50);
}

export function voiceErrorCode(status, detail) {
  const vendor = /\b(Groq|Deepgram) answered (\d+)/.exec(String(detail ?? ""));
  if (vendor) return `${vendor[1].toLowerCase()}_${vendor[2]}`;
  return `tts_${status || "network"}`;
}

export function sessionErrorText(status, error) {
  if (error === "final_already_completed") {
    return "A final under this name is already saved. Ask the hiring team if you need another try.";
  }
  if (status === 403) return "The access code in this link was not accepted.";
  if (status === 422) return "Your name must be 1 to 80 characters.";
  if (error === "practice_paused") return "Practice is paused for today. Try again later.";
  if (status === 429)
    return "Too many tries from this connection. Wait ten minutes, then try again.";
  return "Could not start the call. Try again.";
}

export function silentTurns(samples, sampleRate, entries, offsetMs = 0) {
  const silent = [];
  for (const entry of entries) {
    if (entry.endMs - entry.startMs < 300) continue;
    const from = Math.max(0, Math.floor(((entry.startMs - offsetMs - 400) / 1000) * sampleRate));
    const to = Math.ceil(((entry.endMs - offsetMs + 400) / 1000) * sampleRate);
    if (peakDb(samples.subarray(from, to)) < QUIET_THRESHOLD_DB) silent.push(entry.turnIndex);
  }
  return silent;
}

const MIX_MARGIN_DB = 12;

export function missingFromMix(mix, prospect, sampleRate, entries, offsetMs = 0) {
  const level = (samples, entry) => {
    const from = Math.max(0, Math.floor(((entry.startMs - offsetMs) / 1000) * sampleRate));
    const to = Math.ceil(((entry.endMs - offsetMs) / 1000) * sampleRate);
    return peakDb(samples.subarray(from, to));
  };
  return entries
    .filter((entry) => entry.endMs - entry.startMs >= 300)
    .filter((entry) => level(prospect, entry) >= QUIET_THRESHOLD_DB)
    .filter((entry) => level(mix, entry) < level(prospect, entry) - MIX_MARGIN_DB)
    .map((entry) => entry.turnIndex);
}

const CHUNK_BYTES = 256 * 1024;

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function uploadTrack(fetchFn, blob, uploadId, code, sleep = defaultSleep) {
  const url = `/api/uploads/${uploadId}`;
  const total = Math.max(1, Math.ceil(blob.size / CHUNK_BYTES));
  let missing = Array.from({ length: total }, (_, index) => index);
  const known = await fetchFn(url, { headers: { "x-access-code": code } }).catch(() => null);
  if (known?.ok) missing = (await known.json()).missing;
  for (const index of missing) {
    const slice = blob.slice(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES);
    const bytes = await slice.arrayBuffer();
    const headers = {
      "x-access-code": code,
      "x-total-chunks": String(total),
      "x-chunk-sha256": await sha256Hex(bytes),
    };
    for (let attempt = 1; ; attempt++) {
      const response = await fetchFn(`${url}/chunks/${index}`, {
        method: "POST",
        headers,
        body: bytes,
      }).catch(() => null);
      if (response?.ok) break;
      const lasting = response && response.status < 500 && response.status !== 429;
      if (lasting || attempt >= 4) throw new Error(`chunk_${response?.status ?? "network"}`);
      await sleep(1000 * 2 ** (attempt - 1));
    }
  }
  return total;
}

export function harnessCompletion({
  finalLinePlayed,
  candidateConfirmed,
  manifest,
  voiceOutcomes,
}) {
  const reasons = [];
  if (!finalLinePlayed) reasons.push("final_line_not_played");
  if (!candidateConfirmed) reasons.push("candidate_confirmation_missing");
  if (!manifest.some((entry) => entry.speaker === "candidate" && entry.endMs > entry.startMs)) {
    reasons.push("candidate_voice_missing");
  }
  if (!manifest.some((entry) => entry.speaker === "prospect" && entry.endMs > entry.startMs)) {
    reasons.push("prospect_voice_missing");
  }
  const outcomes = voiceOutcomes ?? [];
  const prospectTurns = manifest
    .filter((entry) => entry.speaker === "prospect")
    .map((entry) => entry.turnIndex);
  if (
    outcomes.length < prospectTurns.length ||
    prospectTurns.some((turnIndex) => !outcomes.some((o) => o.turnIndex === turnIndex))
  ) {
    reasons.push("prospect_line_missing_outcome");
  }
  return { complete: reasons.length === 0, reasons };
}

/** A confirmation counts only when it was audible: real audio bytes, at
 *  least 400 ms (the gate's candidate floor), and a peak above the heard
 *  threshold when an analyser exists. A silent Done never confirms. */
export function confirmationHeard({ peakDb, hasAnalyser, durationMs, blobSize }) {
  if (!(blobSize > 0)) return false;
  if (!(durationMs >= 400)) return false;
  if (hasAnalyser && !(peakDb >= HEARD_DB)) return false;
  return true;
}

/** Real recording timing. stop() freezes the duration; later stops keep it. */
export function createRecordingTimer(nowFn = () => performance.now()) {
  const startedAt = nowFn();
  let durationMs = 0;
  let stopped = false;
  return {
    startedAt,
    get durationMs() {
      return stopped ? durationMs : Math.round(nowFn() - startedAt);
    },
    stop() {
      if (!stopped) {
        stopped = true;
        durationMs = Math.max(0, Math.round(nowFn() - startedAt));
      }
      return durationMs;
    },
  };
}

/** Play an Audio element, resolving "ended" or "interrupted". Pause alone
 *  fires neither ended nor error, so barge-in must resolve this promise
 *  through the interrupt callback or playback wedges forever. */
export function playInterruptibly(audio, onInterrupt) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      onInterrupt?.(null);
      fn(value);
    };
    audio.addEventListener("ended", () => done(resolve, "ended"), { once: true });
    audio.addEventListener("error", () => done(reject, new Error("playback_error")), {
      once: true,
    });
    onInterrupt?.(() => done(resolve, "interrupted"));
    const playing = audio.play();
    if (playing?.catch) playing.catch(() => done(reject, new Error("autoplay")));
  });
}

export function latencySummary(values) {
  const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return { p50: null, p95: null, count: 0 };
  const pick = (p) =>
    sorted[Math.min(sorted.length - 1, Math.round((p / 100) * (sorted.length - 1)))];
  return { p50: pick(50), p95: pick(95), count: sorted.length };
}
