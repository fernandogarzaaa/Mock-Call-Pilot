import {
  CUT_IN_AFTER_MS,
  callControls,
  callCopy,
  callPhase,
  confirmationHeard,
  coversSpeech,
  createEndpointer,
  createNoiseFloor,
  createRecordingTimer,
  earlyDue,
  earlyHolds,
  fetchWithin,
  formatRemaining,
  HEARD_DB,
  hostTurnedAway,
  initials,
  lineWaitCapMs,
  meterFraction,
  micCheck,
  micConstraints,
  missingFromMix,
  NAME_MAX,
  nextScreen,
  onTurnError,
  PREROLL_MS,
  PRESENCE_WORDS,
  peakDb,
  pickMimeType,
  pickPartWayMimeType,
  playInterruptibly,
  postWithRetry,
  presenceState,
  recordingExtension,
  SILENCE_AFTER_MS,
  sessionErrorText,
  silentTurns,
  splitSpeechText,
  stepFor,
  tailWaitMs,
  tooLargeToUpload,
  turnAfterSpeech,
  typedTurnBytes,
  uploadTrack,
  voiceErrorCode,
} from "./call-core.js";

const AUDIO_BITS_PER_SECOND = 32000;
// After the last line finishes playing, keep recording this long so the tail is kept.
const SPEECH_TAIL_MS = 350;
// Hard cap on waiting for a line to fetch and play before finishing anyway. A hung
// vendor must not trap the candidate; the outcome is recorded as failed/timeout.
const TURN_TIMEOUT_MS = 40_000;
const CHECK_IN_MS = 2000;
const PART_WAY_SLICE_MS = 200;
const EARLY_TIMEOUT_MS = 10_000;
const LINE_GAP_MS = 5000;
const RETRY_CAP_MS = 30_000;
const SAVE_TIMEOUT_MS = 120_000;
const BUSY_WAIT_MS = 20_000;
const SPEECH_TRIES = 4;
const QUIET_TURN = "We did not hear you in that turn. Check that your microphone is not muted.";
const LOST_PRACTICE = "Connection lost. Press Done to send that turn again, or Redo to start over.";
const LOST_TYPED = "Connection lost. Press Send to send that turn again, or Redo to start over.";
const cfg = JSON.parse(document.getElementById("cfg").textContent);
const copy = callCopy(cfg);
const app = document.getElementById("app");
const params = new URLSearchParams(location.search);
const code = params.get("code") ?? "";
// Typed practice turns are a test path: demo mode only, and only when the link asks for it.
// The demo transcriber echoes typed text; a real one would not understand it.
const textAllowed = cfg.mode === "demo" && params.get("text") === "1";

const state = {
  screen: "name",
  name: "",
  ticked: false,
  error: "",
  status: "",
  stream: null,
  mimeType: null,
  partWayMimeType: null,
  id: null,
  limitMs: 0,
  startedAt: 0,
  full: null,
  turn: null,
  pending: null,
  turnIndex: 0,
  lines: [],
  busy: null,
  finishing: false,
  reason: "candidate_ended",
  timer: null,
  blob: null,
  tooLarge: false,
  refused: false,
  link: "",
  // Practice calls live only in this page; the server sends the state back each turn.
  practiceState: null,
  practiceNote: "",
  confirmTicked: false,
  // Bumped by Redo and by the end of a practice call, so late answers to an old call are dropped.
  callGen: 0,
  // The prospect's voice: the Audio element now playing, if any.
  voice: null,
  // Which prospect voice the candidate chose on the Ready screen. Male is the default.
  voiceChoice: "male",
  // Sound check: the level meter runs from the moment the microphone is granted.
  audioCtx: null,
  analyser: null,
  // The full-call recording mixes the microphone and the prospect's voice. The mix
  // destination takes the mic and every prospect line; its stream is what the final
  // call records, so the recording has both voices. Per-turn recordings stay mic-only.
  mixDest: null,
  mixStream: null,
  meterTimer: null,
  micPhase: "ask",
  micLabel: "",
  micId: "",
  devices: [],
  heard: false,
  checkStart: 0,
  turnPeak: Number.NEGATIVE_INFINITY,
  // Interview question position from the server, for the progress bar.
  progress: null,
  speaking: false,
  // Current speech fetch/playback: { promise } resolving to the line outcome, or null.
  // Finish paths await it; Speak stays locked while it is set.
  speech: null,
  // Per-line voice outcomes for the recording page. Zero silent text-only turns.
  voiceLog: [],
  manifest: [],
  endpointer: null,
  timing: null,
  noise: createNoiseFloor(),
  turnStream: null,
  micTargets: [],
  warning: "",
  stopped: false,
  harnessInterrupted: false,
  lineLost: false,
  lineGap: false,
  failedAts: [],
  checkedAt: 0,
  countFrom: 0,
  outage: false,
  redo: false,
  checking: false,
  pinger: null,
  retryAt: null,
  failedAt: 0,
  retries: 0,
  cutIn: null,
  cuttingIn: null,
  noticesSilence: false,
  quietSince: null,
  quietAsk: null,
  silences: 0,
  prospectDest: null,
  prospectFull: null,
  prospectBlob: null,
  trackCheck: null,
};
let ui = {};

// Bumped per prospect line, so a slow voice answer to an old line never plays over a newer one.
let speechSeq = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Text always goes in through textContent, so config text can never be parsed as markup.
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key in el) el[key] = value;
    else el.setAttribute(key, value);
  }
  el.append(...children);
  return el;
}

function limitLabel() {
  const minutes = `${cfg.maxCallMinutes} minutes`;
  return cfg.maxCallMinutesIsDemo ? `${minutes} (demo limit)` : minutes;
}

function go(event) {
  const next = nextScreen(state.screen, event);
  if (next === state.screen) return false;
  state.screen = next;
  render();
  return true;
}

function render() {
  ui = {};
  app.replaceChildren(stepBar(), views[state.screen]());
}

// The five steps are a real sequence, so they are numbered. Practice and final call get their
// own colours here too, matching the call screens.
function stepBar() {
  const { index, finished } = stepFor(state.screen);
  const items = copy.steps.map((label, i) => {
    let stage = "todo";
    if (i < index || finished) stage = "done";
    else if (i === index) stage = "current";
    const item = h("li", { className: `step step-${stage}` }, label);
    if (stage === "current") item.setAttribute("aria-current", "step");
    return item;
  });
  const now = finished
    ? "All steps done"
    : `Step ${index + 1} of ${copy.steps.length}: ${copy.steps[index]}`;
  return h(
    "nav",
    { className: `steps steps-at-${index}`, "aria-label": "Progress" },
    h("p", { className: "steps-now" }, now),
    h("ol", {}, ...items),
  );
}

function errorLine() {
  return h("p", { className: "error", role: "alert" }, state.error);
}

const views = {
  name() {
    const input = h("input", {
      id: "name",
      type: "text",
      maxLength: NAME_MAX,
      autocomplete: "name",
      value: state.name,
    });
    const form = h(
      "form",
      {
        onsubmit(event) {
          event.preventDefault();
          state.name = input.value;
          state.error = "";
          if (!go({ type: "submit", name: state.name })) {
            state.error = `Enter your name (1 to ${NAME_MAX} characters).`;
            render();
          }
        },
      },
      h("label", { htmlFor: "name" }, "Your name"),
      input,
      errorLine(),
      h("button", { type: "submit", className: "primary" }, "Continue"),
    );
    queueMicrotask(() => input.focus());
    return h(
      "section",
      {},
      ...(cfg.clientName ? [h("p", { className: "eyebrow" }, cfg.clientName)] : []),
      h("h1", {}, copy.heading),
      h("p", { className: "lead" }, copy.lead),
      form,
    );
  },

  brief() {
    const next = h(
      "button",
      {
        type: "button",
        className: "primary",
        disabled: !state.ticked,
        onclick: () => go({ type: "accept", noticeTicked: state.ticked }),
      },
      "Continue",
    );
    const tick = h("input", {
      id: "notice-tick",
      type: "checkbox",
      checked: state.ticked,
      onchange(event) {
        state.ticked = event.target.checked;
        next.disabled = !state.ticked;
      },
    });
    const facts = [
      h("li", {}, h("span", {}, "Time limit"), h("strong", {}, limitLabel())),
      ...(cfg.questionCount
        ? [h("li", {}, h("span", {}, "Questions"), h("strong", {}, String(cfg.questionCount)))]
        : []),
      h(
        "li",
        {},
        h("span", {}, copy.kind === "interviewer" ? "Interviewer" : "Prospect"),
        h("strong", {}, copy.person),
      ),
      h("li", {}, h("span", {}, "Practice"), h("strong", {}, "Unlimited, not recorded")),
    ];
    return h(
      "section",
      {},
      ...(cfg.clientName ? [h("p", { className: "eyebrow" }, cfg.clientName)] : []),
      h("h1", {}, "Before you start"),
      h(
        "div",
        { className: "brief-card" },
        h("h2", {}, copy.briefClientHeading),
        h("p", { className: "text" }, cfg.clientDetails),
        h("h2", {}, copy.briefTaskHeading),
        h("p", { className: "text" }, cfg.taskInstructions),
        h("ul", { className: "brief-facts" }, ...facts),
      ),
      h("h2", {}, "Recording notice"),
      h("p", { className: "text notice" }, cfg.noticeText),
      h(
        "div",
        { className: "tick" },
        tick,
        h("label", { htmlFor: "notice-tick" }, copy.recordedTick),
      ),
      next,
    );
  },

  mic() {
    if (state.micPhase === "check") return micCheckView();
    return h(
      "section",
      {},
      h("h1", {}, "Microphone"),
      h("p", {}, "Allow the microphone so the call can be recorded."),
      h(
        "p",
        { className: "hint" },
        "Your browser asks for permission after you press the button. Choose Allow.",
      ),
      errorLine(),
      h(
        "div",
        { className: "actions" },
        h(
          "button",
          { type: "button", className: "primary", onclick: () => requestMic() },
          "Allow microphone",
        ),
        ...(textAllowed
          ? [
              h(
                "button",
                {
                  type: "button",
                  onclick() {
                    state.error = "";
                    go({ type: "skip", textAllowed });
                  },
                },
                "Continue without a microphone (typed test)",
              ),
            ]
          : []),
      ),
    );
  },

  ready() {
    const hasMic = state.stream !== null;
    const practice = h(
      "button",
      { type: "button", className: "practice", onclick: startPractice },
      copy.startPractice,
    );
    ui.start = practice;
    const children = [
      h("h1", {}, copy.readyHeading),
      h(
        "p",
        {},
        hasMic
          ? cfg.voiceHarness
            ? "Talk as you would on the phone. Pause when you finish, or use Speak and Done."
            : "Press Speak to talk and Done when you finish each turn."
          : "Typed test: type each turn and press Send. Nothing is recorded.",
      ),
      h("p", {}, `Time limit: ${limitLabel()}.`),
      h(
        "div",
        { className: "voice-choice" },
        h("p", {}, copy.voiceLabel),
        h(
          "button",
          {
            type: "button",
            className: state.voiceChoice === "male" ? "voice selected" : "voice",
            onclick: () => {
              state.voiceChoice = "male";
              render();
            },
          },
          "Male",
        ),
        h(
          "button",
          {
            type: "button",
            className: state.voiceChoice === "female" ? "voice selected" : "voice",
            onclick: () => {
              state.voiceChoice = "female";
              render();
            },
          },
          "Female",
        ),
      ),
    ];
    if (state.practiceNote) {
      children.push(h("p", { className: "note", role: "status" }, state.practiceNote));
    }
    const finalCard = hasMic
      ? [
          h("p", {}, copy.gradedLine),
          h(
            "button",
            {
              type: "button",
              className: "final",
              onclick: () => go({ type: "final", hasMic }),
            },
            copy.startFinal,
          ),
        ]
      : [
          h("p", {}, `${copy.gradedLine} It needs a microphone.`),
          h("button", { type: "button", onclick: () => go({ type: "mic" }) }, "Allow microphone"),
        ];
    children.push(
      errorLine(),
      h(
        "div",
        { className: "choices" },
        h(
          "div",
          { className: "choice practice-choice" },
          h("h2", {}, h("span", { className: "dot", "aria-hidden": "true" }), copy.practiceLabel),
          h(
            "p",
            {},
            "Practice as many times as you like. Practice is not recorded, not saved and not graded.",
          ),
          practice,
        ),
        h(
          "div",
          { className: "choice final-choice" },
          h("h2", {}, h("span", { className: "dot", "aria-hidden": "true" }), copy.finalLabel),
          ...finalCard,
        ),
      ),
    );
    return h("section", {}, ...children);
  },

  confirm() {
    const start = h(
      "button",
      { type: "button", className: "final", disabled: !state.confirmTicked, onclick: startCall },
      copy.confirmStart,
    );
    ui.start = start;
    const tick = h("input", {
      id: "final-tick",
      type: "checkbox",
      checked: state.confirmTicked,
      onchange(event) {
        state.confirmTicked = event.target.checked;
        start.disabled = !state.confirmTicked;
      },
    });
    const back = h(
      "button",
      {
        type: "button",
        onclick() {
          state.confirmTicked = false;
          go({ type: "back" });
        },
      },
      copy.confirmBack,
    );
    return h(
      "section",
      {},
      h("h1", {}, copy.confirmHeading),
      h(
        "ul",
        {},
        h(
          "li",
          {},
          copy.kind === "interviewer"
            ? "This interview is recorded and reviewed by the hiring team."
            : "This call is recorded and graded.",
        ),
        h("li", {}, "You get one attempt. There is no redo."),
        h(
          "li",
          {},
          copy.kind === "interviewer"
            ? "When it ends you get a link to keep for your records."
            : "When it ends you get the link for your Paid Test document.",
        ),
      ),
      h(
        "div",
        { className: "tick" },
        tick,
        h("label", { htmlFor: "final-tick" }, copy.confirmTick),
      ),
      errorLine(),
      h("div", { className: "actions" }, start, back),
    );
  },

  practice() {
    return callView("practice");
  },

  call() {
    return callView("call");
  },

  uploading() {
    return h(
      "section",
      { className: "state state-busy" },
      h("div", { className: "progress", role: "progressbar", "aria-label": "Uploading" }),
      h("h1", {}, "Uploading"),
      h("p", {}, "Keep this page open."),
    );
  },

  retry() {
    const children = [h("h1", {}, state.tooLarge ? "Recording too large" : "Upload failed")];
    if (state.tooLarge) {
      children.push(
        h(
          "p",
          {},
          "The recording is too large to upload. Download it and send it to the hiring team.",
        ),
        h(
          "button",
          { type: "button", className: "primary", onclick: downloadRecording },
          "Download recording",
        ),
      );
    } else {
      children.push(
        errorLine(),
        h("button", { type: "button", className: "primary", onclick: retryUpload }, "Retry upload"),
      );
    }
    return h("section", {}, ...children);
  },

  done() {
    const link = h("input", {
      type: "text",
      readOnly: true,
      value: state.link,
      "aria-label": "Recording link",
    });
    const copyButton = h(
      "button",
      { type: "button", className: "primary", onclick: () => copyLink(copyButton, link) },
      "Copy",
    );
    return h(
      "section",
      {},
      ...(state.stopped
        ? [
            h("h1", {}, "The call had to stop"),
            h(
              "p",
              { role: "alert" },
              "Our system can't turn speech into text right now. It's not you or your microphone, and this call doesn't count as your final. Please come back later and start it again.",
            ),
            h(
              "p",
              {},
              "We saved what you did. Keep this link in case the hiring team asks for it.",
            ),
          ]
        : state.redo
          ? [
              h("h1", {}, "Your connection dropped"),
              h(
                "p",
                { role: "alert" },
                "This call won't be scored and doesn't count as your final. When your connection is steady, start it again.",
              ),
              h(
                "button",
                { type: "button", className: "primary", onclick: () => location.reload() },
                "Take the call again",
              ),
              h(
                "p",
                {},
                "We saved what you did. Keep this link in case the hiring team asks for it.",
              ),
            ]
          : state.checking
            ? [
                h("h1", {}, "Your call was saved"),
                h(
                  "p",
                  { role: "alert" },
                  "It looks like something went wrong with the connection. The hiring team will listen and tell you if you need to take the call again.",
                ),
              ]
            : [
                h("div", { className: "tick-mark", "aria-hidden": "true" }),
                h("h1", {}, copy.doneHeading),
                h("p", {}, copy.doneLine),
              ]),
      ...(state.warning ? [h("p", { className: "error", role: "alert" }, state.warning)] : []),
      h("div", { className: "link-row" }, link, copyButton),
    );
  },
};

// The practice and final call screens share one layout, built like a phone call: who is on the
// line and whether it is recorded at the top, the prospect's latest line in the middle, and one
// main button at the bottom.
function callView(screen) {
  const practice = screen === "practice";
  const typed = practice && state.stream === null;
  ui.clock = h("span", { className: "clock" }, formatRemaining(state.limitMs));
  ui.elapsed = h("span", { className: "elapsed" }, "0:00");
  ui.lines = h("ol", { className: "prospect-lines", "aria-live": "polite" });
  ui.empty = h("p", { className: "opening" }, typed ? copy.typedHint : copy.openingHint);
  ui.status = h("p", { className: "status", role: "status" }, state.status);
  ui.speak = h(
    "button",
    { type: "button", className: "speak-btn", onclick: () => onSpeak() },
    "Speak",
  );
  ui.done = h("button", { type: "button", className: "done-btn", onclick: onDone }, "Done");
  ui.redo = h("button", { type: "button", className: "quiet", onclick: onRedo }, "Redo");
  ui.end = h(
    "button",
    { type: "button", className: "quiet danger", onclick: onEndCall },
    practice ? copy.endPractice : copy.endFinal,
  );
  ui.say = h("input", {
    type: "text",
    id: "typed-turn",
    autocomplete: "off",
    "aria-label": "Your line",
    placeholder: "Type what you would say",
  });
  ui.send = h("button", { type: "submit", className: "primary" }, "Send");
  for (const text of state.lines) addLine(text);
  queueMicrotask(updateControls);

  const names = callControls(screen, typed);
  const side = names.filter((name) => name === "redo" || name === "end").map((name) => ui[name]);
  const main = typed
    ? h(
        "form",
        {
          className: "typed-row",
          onsubmit(event) {
            event.preventDefault();
            onSend();
          },
        },
        ui.say,
        ui.send,
      )
    : h("div", { className: "talk-row" }, ui.speak, ui.done);

  // Presence: who is on the line, with a state word the turn machinery keeps current.
  ui.presenceState = h("span", { className: "presence-state" }, PRESENCE_WORDS["your-turn"]);
  const presence = h(
    "div",
    { className: "presence" },
    h("span", { className: "avatar", "aria-hidden": "true" }, initials(copy.person)),
    h(
      "div",
      { className: "presence-who" },
      h("strong", {}, copy.person),
      h("span", { className: "presence-role" }, copy.personRole),
    ),
    ui.presenceState,
  );

  // Question progress, interviews only. The server sends the position; the bar never
  // guesses from turn counts, so follow-ups do not move it.
  ui.progressLabel = h("span", { className: "qprogress-label" }, "");
  ui.progressFill = h("div", { className: "qprogress-fill" });
  const progress = h(
    "div",
    { className: "qprogress", hidden: copy.kind !== "interviewer" },
    ui.progressLabel,
    h(
      "div",
      {
        className: "qprogress-track",
        role: "progressbar",
        "aria-label": "Interview progress",
        "aria-valuemin": "0",
        "aria-valuemax": "100",
      },
      ui.progressFill,
    ),
  );
  ui.progressTrack = progress.querySelector(".qprogress-track");
  queueMicrotask(updateProgress);

  const top = h(
    "header",
    { className: "call-top", role: "status" },
    h(
      "div",
      { className: "call-state" },
      h("span", { className: practice ? "dot" : "dot rec-dot", "aria-hidden": "true" }),
      h("strong", {}, practice ? copy.practiceLabel : copy.finalLabel),
      h(
        "span",
        { className: "call-sub" },
        practice ? "Not recorded, not saved, does not count." : "Recording. One attempt.",
      ),
    ),
    h(
      "div",
      { className: "call-time" },
      ui.clock,
      h("span", {}, cfg.maxCallMinutesIsDemo ? "Time left (demo limit)" : "Time left"),
      h("span", { className: "elapsed-wrap" }, ui.elapsed, " elapsed"),
    ),
  );
  const children = [
    top,
    presence,
    progress,
    h("div", { className: "prospect" }, ui.empty, ui.lines),
    h(
      "div",
      { className: "controls" },
      ...(typed
        ? []
        : [h("div", { className: "meter call-meter", "aria-hidden": "true" }, meterFill())]),
      ui.status,
      main,
      h("div", { className: "side-row" }, ...side),
    ),
  ];
  if (practice && !typed) {
    children.push(h("p", { className: "footnote" }, copy.practiceFootnote));
  }
  ui.section = h(
    "section",
    { className: `call ${practice ? "call-practice" : "call-final"}` },
    ...children,
  );
  return ui.section;
}

function updateProgress() {
  if (!ui.progressLabel || copy.kind !== "interviewer") return;
  const p = state.progress;
  if (!p?.total) {
    ui.progressLabel.textContent = "";
    ui.progressFill.style.width = "0%";
    return;
  }
  ui.progressLabel.textContent = `Question ${p.question} of ${p.total}`;
  const pct = Math.round((p.question / p.total) * 100);
  ui.progressFill.style.width = `${pct}%`;
  ui.progressTrack?.setAttribute("aria-valuenow", String(pct));
}

function updatePresence() {
  if (!ui.presenceState) return;
  const word = presenceState({
    speaking: state.speaking,
    listening: state.turn !== null,
    busy: state.busy !== null,
    finishing: state.finishing,
  });
  ui.presenceState.textContent = PRESENCE_WORDS[word];
  if (ui.section) ui.section.dataset.presence = word;
}

async function copyLink(button, input) {
  try {
    await navigator.clipboard.writeText(state.link);
    button.textContent = "Copied";
  } catch {
    input.select();
    button.textContent = "Select and copy";
  }
}

const MIC_STATUS = {
  listening: "Listening for your voice.",
  heard: "We can hear you.",
  silent:
    "No sound from this microphone yet. Check that it is not muted and its input volume is up.",
  silentPick:
    "No sound from this microphone yet. Check that it is not muted, or choose another microphone below.",
};

// The sound check: the candidate sees the level move before any call can start, so a muted or
// wrong microphone is caught here and not in a silent graded recording.
function micCheckView() {
  ui.meterFill = h("div", { className: "meter-fill" });
  ui.micStatus = h("p", { className: "mic-status", role: "status" }, MIC_STATUS.listening);
  ui.micContinue = h(
    "button",
    {
      type: "button",
      className: "primary",
      disabled: !state.heard,
      onclick: () => go({ type: "granted", heard: state.heard }),
    },
    "Continue",
  );
  const picker = h("select", {
    id: "mic-pick",
    onchange: (event) => requestMic(event.target.value),
  });
  for (const device of state.devices) {
    const option = h("option", { value: device.deviceId }, device.label || "Microphone");
    option.selected = device.deviceId === state.micId;
    picker.append(option);
  }
  return h(
    "section",
    {},
    h("h1", {}, "Microphone"),
    h("p", {}, "Say a few words out loud. The bar moves when the microphone hears you."),
    h("div", { className: "meter", "aria-hidden": "true" }, ui.meterFill),
    ui.micStatus,
    h(
      "div",
      { className: "field" },
      h("label", { htmlFor: "mic-pick" }, "Microphone in use"),
      state.devices.length > 0 ? picker : h("p", { className: "hint" }, state.micLabel),
    ),
    errorLine(),
    h("div", { className: "actions" }, ui.micContinue),
  );
}

// Runs for as long as the microphone is open. It moves whichever meter is on screen, settles
// the sound check, and keeps the loudest level of the turn being recorded.
function readMeter() {
  const samples = new Float32Array(state.analyser.fftSize);
  state.analyser.getFloatTimeDomainData(samples);
  const db = peakDb(samples);
  if (state.turn && db > state.turnPeak) state.turnPeak = db;
  const inCall = state.screen === "practice" || state.screen === "call";
  if (cfg.voiceHarness && state.endpointer && inCall) hearCandidate(db);
  else state.noise.feed(db, performance.now());
  if (ui.meterFill) ui.meterFill.style.width = `${Math.round(meterFraction(db) * 100)}%`;
  if (state.screen !== "mic" || state.micPhase !== "check") return;
  if (db >= HEARD_DB) state.heard = true;
  const result = micCheck(state.heard, performance.now() - state.checkStart);
  if (ui.micStatus) {
    const pick = result === "silent" && state.devices.length > 1;
    ui.micStatus.textContent = MIC_STATUS[pick ? "silentPick" : result];
    ui.micStatus.dataset.result = result;
  }
  if (ui.micContinue) ui.micContinue.disabled = !state.heard;
}

async function askIfStillThere() {
  const gen = state.callGen;
  const index = state.turnIndex;
  const practice = state.screen === "practice";
  const asked = {};
  state.quietAsk = asked;
  state.silences++;
  const form = new FormData();
  form.append("silent", "1");
  form.append("clientMs", String(Math.round(performance.now() - state.startedAt)));
  form.append("voice", state.voiceChoice);
  if (practice) {
    form.append("code", code);
    form.append("state", JSON.stringify(state.practiceState));
  } else form.append("turnIndex", String(index));
  const url = practice ? "/api/practice/turn" : `/api/s/${state.id}/turn`;
  const body = await fetchWithin(TURN_TIMEOUT_MS)(url, { method: "POST", body: form })
    .then((response) => (response.ok ? response.json() : null))
    .catch(() => null);
  if (gen !== state.callGen || state.quietAsk !== asked) return;
  state.quietAsk = null;
  const talking = performance.now() - (state.endpointer.lastVoicedAt ?? 0) < PREROLL_MS;
  if (!body?.text || state.finishing || talking) return;
  if (body.state) state.practiceState = body.state;
  state.turnIndex = index + 1;
  prepareCutIn(body.cutIn);
  state.lines.push(body.text);
  addLine(body.text);
  speakLine(body.text, body.speechToken, index);
  if (!body.ended) return;
  if (practice) finishPractice(body.stopped ?? body.endReason);
  else beginFinish("candidate_ended");
}

function noticeSilence(now) {
  const waiting =
    state.noticesSilence &&
    !(state.finishing || state.turn || state.busy || state.pending) &&
    !(state.speech || state.cuttingIn || state.quietAsk);
  if (!waiting) {
    state.quietSince = null;
    return;
  }
  state.quietSince ??= now;
  const since = Math.max(state.quietSince, state.endpointer.lastVoicedAt ?? 0);
  if (state.silences < 2 && now - since >= SILENCE_AFTER_MS) askIfStillThere();
}

function hearCandidate(db) {
  const now = performance.now();
  if (!state.busy && !state.speech && !state.cuttingIn) state.endpointer.stopWaiting();
  const event = state.endpointer.feed(db, now, state.speech !== null || state.cuttingIn !== null);
  if (state.finishing || state.cuttingIn) return;
  if (event === "barge_in" && state.speech) {
    state.harnessInterrupted = true;
    stopVoice();
    state.speech = null;
    setSpeaking(false);
    onSpeak(db);
    return;
  }
  if (event === "speech_start") {
    onSpeak(db);
    return;
  }
  noticeSilence(now);
  if (!state.turn || state.busy) return;
  if (state.cutIn?.blob && state.endpointer.talkingMs(now) >= CUT_IN_AFTER_MS) {
    cutInOnCandidate();
    return;
  }
  const asked = state.silences > 0 ? "Hello?" : state.lines[state.lines.length - 1];
  if (earlyDue(state.turn, state.endpointer)) startEarly(state.turn);
  const next = turnAfterSpeech(event, asked);
  if (next === "send") onDone();
  else if (next === "discard") {
    state.turn.stop();
    state.turn = null;
    setStatus("");
    updateControls();
  }
}

function stopMic() {
  clearInterval(state.meterTimer);
  state.meterTimer = null;
  if (state.stream) for (const track of state.stream.getTracks()) track.stop();
}

function connectMic(stream) {
  const mic = state.audioCtx.createMediaStreamSource(stream);
  for (const target of state.micTargets) mic.connect(target);
}

function watchMic(stream) {
  stream.getAudioTracks()[0]?.addEventListener("ended", () => {
    if (state.stream !== stream || !state.audioCtx) return;
    setStatus("Your microphone was disconnected. Plug it back in, or we'll use another one.");
    reopenMic(stream);
  });
}

async function reopenMic(lost) {
  while (state.stream === lost && ["ready", "confirm", "practice", "call"].includes(state.screen)) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia(micConstraints());
      state.stream = stream;
      connectMic(stream);
      watchMic(stream);
      setStatus("Your microphone is back. Go on.");
      return;
    } catch {
      await sleep(2000);
    }
  }
}

async function requestMic(deviceId) {
  const constraints = micConstraints(deviceId);
  const chosen = constraints.audio !== true;
  state.error = "";
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    state.error = "This browser cannot record audio. Open the link in Chrome, Safari or Firefox.";
    render();
    return;
  }
  // Made inside the click, before any wait, so the browser lets it run.
  const AudioCtx = window.AudioContext ?? window.webkitAudioContext;
  if (!state.audioCtx && AudioCtx) state.audioCtx = new AudioCtx();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch {
    state.error = chosen
      ? "That microphone could not be opened. Choose another one."
      : "Microphone access was blocked. Allow it in the browser and try again.";
    render();
    return;
  }
  stopMic();
  state.stream = stream;
  state.mimeType = pickMimeType((type) => MediaRecorder.isTypeSupported(type));
  state.partWayMimeType = pickPartWayMimeType((type) => MediaRecorder.isTypeSupported(type));
  const track = stream.getAudioTracks()[0];
  watchMic(stream);
  state.micLabel = track?.label || "Microphone";
  state.micId = track?.getSettings?.().deviceId ?? "";
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    state.devices = all.filter((device) => device.kind === "audioinput" && device.deviceId);
  } catch {
    state.devices = [];
  }
  state.heard = false;
  state.checkStart = performance.now();
  state.micPhase = "check";
  if (!state.audioCtx) {
    // No way to measure sound in this browser: do not lock the candidate out.
    state.heard = true;
  } else {
    await state.audioCtx.resume().catch(() => {});
    state.analyser = state.audioCtx.createAnalyser();
    // Mix the mic into the full-call recording. The prospect's voice joins the same
    // destination in speakLine, so the recording has both voices on one track.
    state.mixDest = state.audioCtx.createMediaStreamDestination();
    state.mixStream = state.mixDest.stream;
    state.prospectDest = state.audioCtx.createMediaStreamDestination();
    // A recorder skips time while nothing feeds its stream, which slides later lines out of place.
    const steady = state.audioCtx.createConstantSource();
    steady.offset.value = 0;
    steady.connect(state.prospectDest);
    steady.start();
    const preroll = state.audioCtx.createDelay(1);
    preroll.delayTime.value = PREROLL_MS / 1000;
    const turnDest = state.audioCtx.createMediaStreamDestination();
    preroll.connect(turnDest);
    state.turnStream = turnDest.stream;
    state.micTargets = [state.analyser, state.mixDest, preroll];
    connectMic(stream);
    state.meterTimer = setInterval(readMeter, 100);
  }
  render();
}

// Each recording is a complete file: no timeslice, one chunk at stop.
// The stream defaults to the microphone. The final call passes the mixed stream
// (mic plus prospect voice) so the recording has both voices; a turn passes nothing
// and stays mic-only, so the prospect's voice never reaches the transcriber.
function record(stream, timesliceMs, mimeType = state.mimeType) {
  const options = { audioBitsPerSecond: AUDIO_BITS_PER_SECOND };
  if (mimeType) options.mimeType = mimeType;
  const recorder = new MediaRecorder(stream ?? state.stream, options);
  const chunks = [];
  recorder.addEventListener("dataavailable", (event) => {
    if (event.data.size > 0) chunks.push(event.data);
  });
  const recorded = () => new Blob(chunks, { type: recorder.mimeType || mimeType || "" });
  const stopped = new Promise((resolve) => {
    const finish = () => resolve(recorded());
    recorder.addEventListener("stop", finish, { once: true });
    recorder.addEventListener("error", finish, { once: true });
  });
  const timer = createRecordingTimer();
  recorder.start(timesliceMs);
  return {
    startedAt: timer.startedAt,
    get durationMs() {
      return timer.durationMs;
    },
    soFar() {
      return new Promise((resolve) => {
        recorder.addEventListener("dataavailable", () => resolve(recorded()), { once: true });
        recorder.requestData();
      });
    },
    stop() {
      timer.stop();
      if (recorder.state !== "inactive") recorder.stop();
      return stopped;
    },
  };
}

async function startCall() {
  ui.start.disabled = true;
  state.error = "";
  let response = null;
  try {
    response = await fetch("/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code,
        name: state.name.trim(),
        definitionId: cfg.definitionId,
        voice: state.voiceChoice,
      }),
    });
  } catch {
    state.error = "Could not reach the server. Try again.";
  }
  if (response && !response.ok) {
    const { error } = await response.json().catch(() => ({}));
    state.error = sessionErrorText(response.status, error);
  }
  const session = response?.ok ? await response.json().catch(() => null) : null;
  if (!session?.id) {
    state.error ||= "Could not start the call. Try again.";
    render();
    return;
  }
  state.id = session.id;
  state.limitMs = session.maxCallMinutes * 60000;
  resetCall();
  state.progress = session.progress ?? null;
  prepareCutIn(session.cutIn);
  state.noticesSilence = session.silence === true;
  state.full = record(state.mixStream ?? state.stream, 5000);
  state.prospectFull =
    cfg.voiceHarness && state.prospectDest ? record(state.prospectDest.stream, 5000) : null;
  state.startedAt = performance.now();
  state.timer = setInterval(tick, 250);
  startCheckIns();
  go({ type: "start", confirmed: state.confirmTicked });
  // The prospect picks up first: speak the opening greeting, then the candidate answers.
  if (session.openingText) {
    state.turnIndex = 1;
    state.lines.push(session.openingText);
    addLine(session.openingText);
    speakLine(session.openingText, undefined, 0);
  }
}

// Fresh per-call page state, shared by the final call, a practice call and Redo.
function resetCall() {
  state.callGen++;
  clearInterval(state.timer);
  stopVoice();
  state.turn?.stop();
  state.turn = null;
  state.pending = null;
  state.busy = null;
  state.finishing = false;
  state.turnIndex = 0;
  state.progress = null;
  state.speaking = false;
  state.speech = null;
  state.voiceLog = [];
  state.manifest = [];
  state.endpointer = cfg.voiceHarness ? createEndpointer({ noise: state.noise }) : null;
  state.timing = null;
  state.warning = "";
  state.harnessInterrupted = false;
  state.lineLost = false;
  state.lineGap = false;
  state.failedAts = [];
  state.outage = false;
  state.retryAt = null;
  state.retries = 0;
  state.redo = false;
  state.checking = false;
  state.cutIn = null;
  state.cuttingIn = null;
  state.noticesSilence = false;
  state.quietSince = null;
  state.quietAsk = null;
  state.silences = 0;
  state.lines = [];
  state.status = "";
}

async function startPractice() {
  if (ui.start) ui.start.disabled = true;
  state.error = "";
  let body = null;
  try {
    const response = await fetch("/api/practice", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, definitionId: cfg.definitionId, voice: state.voiceChoice }),
    });
    body = await response.json().catch(() => null);
    if (!response.ok) state.error = sessionErrorText(response.status, body?.error);
  } catch {
    state.error = "Could not reach the server. Try again.";
  }
  if (!body?.state) {
    state.error ||= "Could not start the practice call. Try again.";
    render();
    return;
  }
  resetCall();
  state.progress = body.progress ?? null;
  prepareCutIn(body.cutIn);
  state.practiceState = body.state;
  state.noticesSilence = body.silence === true;
  state.practiceNote = "";
  state.limitMs = body.maxCallMinutes * 60000;
  state.startedAt = performance.now();
  state.timer = setInterval(tick, 250);
  // Redo starts a practice call while already on the practice screen, so render directly.
  if (!go({ type: "practice" })) render();
  // The prospect picks up first: speak the opening greeting, then the candidate answers.
  if (body.openingText) {
    state.turnIndex = 1;
    state.lines.push(body.openingText);
    addLine(body.openingText);
    speakLine(body.openingText, undefined, 0);
  }
}

const REASON_WORDS = {
  booked: "the prospect booked the meeting",
  interview_complete:
    copy.kind === "interviewer" ? "you reached the end" : "the prospect booked the meeting",
  prospect_ended: "the call was ended for you",
  limit_reached: "the time ran out",
  candidate_ended: "you ended it",
};

// Ends a practice call: nothing to upload, the microphone stays open for the next call.
async function finishPractice(reason) {
  if (state.finishing) return;
  state.finishing = true;
  const gen = state.callGen;
  clearInterval(state.timer);
  updateControls();
  if (state.busy) await state.busy;
  await awaitSpeech();
  if (gen !== state.callGen) return;
  resetCall();
  state.practiceState = null;
  state.practiceNote =
    reason === "prospect_unavailable"
      ? "Practice had to stop, because the AI prospect isn't answering right now. It's not you. Please come back later."
      : reason === "transcription_failed"
        ? "Practice had to stop, because our system can't turn speech into text right now. It's not you or your microphone. Please come back later."
        : `Practice over: ${REASON_WORDS[reason] ?? "it ended"}. Practice again or ${copy.kind === "interviewer" ? "start your interview" : "make your final call"}.`;
  go({ type: "end" });
}

function tick() {
  const elapsed = performance.now() - state.startedAt;
  const left = state.limitMs - elapsed;
  if (ui.clock) ui.clock.textContent = formatRemaining(left);
  if (ui.elapsed) ui.elapsed.textContent = formatRemaining(elapsed);
  if (left > 0) return;
  if (state.screen === "practice") finishPractice("limit_reached");
  else beginFinish("limit_reached");
}

function setStatus(text) {
  state.status = text;
  if (ui.status) ui.status.textContent = text;
}

// The prospect's voice. Registered, never fire-and-forget: speakLine stores a
// completion promise in state.speech, Speak stays locked while it runs, and every
// finish path awaits it plus a short tail before the recorder stops. Long lines are
// fetched and played in chunks under the vendor cap, in order, with the next chunk
// prefetched while the current one plays. Every line records a voice outcome.
function speakLine(text, token, turnIndex, ready = null) {
  if (!text) return Promise.resolve(null);
  const gen = state.callGen;
  const seq = ++speechSeq;
  const startedAt = performance.now();
  const outcome = {
    turnIndex: turnIndex ?? state.turnIndex,
    status: "failed",
    chunks: splitSpeechText(text, undefined, Boolean(cfg.voiceHarness)).length,
  };
  state.endpointer?.reset();
  setSpeaking(true);
  updateControls();
  const timing = state.timing;
  state.timing = null;
  let firstAudioAt = null;
  let partStartedAt = null;
  let heardMs = 0;
  let interrupted = false;
  let interruptPlayback = null;
  let wakeInterrupt;
  const interruptWake = new Promise((resolve) => {
    wakeInterrupt = resolve;
  });
  const interrupt = () => {
    interrupted = true;
    interruptPlayback?.();
    wakeInterrupt();
  };

  if (ready) outcome.chunks = ready.chunks;
  const fetchChunk = async (index) => {
    const { blob, chunks } = await fetchSpeech(text, token, index);
    outcome.chunks = chunks || outcome.chunks;
    return blob;
  };
  const playing = () => {
    partStartedAt ??= performance.now();
    firstAudioAt ??= partStartedAt;
  };

  const run = (async () => {
    try {
      let nextFetch = ready ? Promise.resolve(ready.blob) : fetchChunk(0);
      // Avoid an unhandled rejection if playback of an earlier chunk fails first.
      nextFetch.catch(() => {});
      for (let index = 0; index < outcome.chunks; index++) {
        const blob = await Promise.race([nextFetch, interruptWake.then(() => null)]);
        if (interrupted || blob === null) {
          interrupted = true;
          break;
        }
        if (gen !== state.callGen || seq !== speechSeq) throw new Error("superseded");
        if (index === 0) outcome.fetchMs = Math.round(performance.now() - startedAt);
        if (index + 1 < outcome.chunks) {
          nextFetch = fetchChunk(index + 1);
          nextFetch.catch(() => {});
        }
        if (state.cuttingIn) await Promise.race([state.cuttingIn.promise, interruptWake]);
        if (interrupted) break;
        const playback = await playBlob(blob, playing, (fn) => {
          interruptPlayback = fn;
        });
        if (partStartedAt !== null) heardMs += performance.now() - partStartedAt;
        partStartedAt = null;
        if (playback === "interrupted" || interrupted) {
          interrupted = true;
          break;
        }
        if (gen !== state.callGen || seq !== speechSeq) throw new Error("superseded");
      }
      outcome.playMs = Math.round(heardMs);
      if (interrupted) {
        outcome.status = "interrupted";
        outcome.reason = "barge_in";
      } else {
        outcome.status = "played";
      }
    } catch (error) {
      outcome.reason = error instanceof Error ? error.message : "unknown";
      outcome.status = "failed";
      if (outcome.reason !== "superseded" && gen === state.callGen) {
        setStatus(`Voice unavailable for that line (${outcome.reason}). Please read it above.`);
      }
    }
    if (gen === state.callGen) {
      logVoice(outcome);
      state.manifest.push({
        turnIndex: outcome.turnIndex,
        speaker: "prospect",
        text,
        startMs: Math.round((firstAudioAt ?? startedAt) - state.startedAt),
        endMs: Math.round(performance.now() - state.startedAt),
        interrupted: interrupted || state.harnessInterrupted || undefined,
        latency: {
          ...(timing ? timing.parts : {}),
          ...(firstAudioAt === null ? {} : { voiceMs: Math.round(firstAudioAt - startedAt) }),
          ...(timing && firstAudioAt !== null
            ? { speechEndToFirstAudioMs: Math.round(firstAudioAt - timing.speechEndAt) }
            : {}),
        },
        cost: {},
      });
      state.harnessInterrupted = false;
    }
    if (seq === speechSeq) {
      state.speech = null;
      setSpeaking(false);
      updateControls();
    }
    return outcome;
  })();
  state.speech = { promise: run, interrupt };
  return run;
}

function readyVoice(voice) {
  if (!voice?.audio) return null;
  const bytes = Uint8Array.from(atob(voice.audio), (char) => char.charCodeAt(0));
  return { blob: new Blob([bytes], { type: voice.mime }), chunks: voice.chunks };
}

async function fetchSpeech(text, token, index) {
  const form = new FormData();
  form.append("code", code);
  form.append("text", text);
  if (token) form.append("token", token);
  form.append("voice", state.voiceChoice);
  form.append("chunk", String(index));
  if (state.screen === "call" && state.id) form.append("session", state.id);
  if (cfg.voiceHarness) form.append("lead", "1");
  if (cfg.definitionId) form.append("definition", cfg.definitionId);
  for (let attempt = 1; ; attempt++) {
    const { failure, lasting, ...line } = await askForSpeech(form);
    if (!failure) return line;
    if (lasting || attempt === SPEECH_TRIES) throw new Error(failure);
    await sleep(500 * attempt);
  }
}

async function askForSpeech(form) {
  try {
    const response = await fetchWithin(TURN_TIMEOUT_MS)("/api/speech", {
      method: "POST",
      body: form,
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      return {
        failure: voiceErrorCode(response.status, body?.detail),
        lasting: !hostTurnedAway(response),
      };
    }
    const blob = await response.blob().catch(() => null);
    if (!blob || blob.size === 0) return { failure: "empty_audio" };
    return { blob, chunks: Number(response.headers.get("x-speech-chunks")) };
  } catch {
    return { failure: "network" };
  }
}

async function playBlob(blob, onPlaying, onInterrupt) {
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);
  state.voice = audio;
  audio.addEventListener("playing", onPlaying);
  // Route through the audio graph when one exists: speakers plus the mix
  // destination, so the final-call recording has the prospect's voice.
  if (state.audioCtx && state.mixDest) {
    try {
      await state.audioCtx.resume().catch(() => {});
      if (state.audioCtx.state !== "running") throw new Error("audio_context_suspended");
      const source = state.audioCtx.createMediaElementSource(audio);
      state.voiceSource = source;
      source.connect(state.audioCtx.destination);
      source.connect(state.mixDest);
      if (state.prospectDest) source.connect(state.prospectDest);
    } catch (error) {
      if (error?.message === "audio_context_suspended") throw error;
      throw new Error("recording_graph_failed");
    }
  }
  try {
    return await playInterruptibly(audio, onInterrupt);
  } finally {
    onInterrupt(null);
    if (state.voice === audio) state.voice = null;
    state.voiceSource = null;
    URL.revokeObjectURL(url);
  }
}

function logVoice(outcome) {
  const at = state.voiceLog.findIndex((entry) => entry.turnIndex === outcome.turnIndex);
  if (at < 0) state.voiceLog.push(outcome);
  else if (state.voiceLog[at].status === "played") state.voiceLog[at] = outcome;
}

function prepareCutIn(offer) {
  if (offer && offer.text === state.cutIn?.text) return;
  const next = offer ? { text: offer.text, blob: null } : null;
  state.cutIn = next;
  if (!next) return;
  fetchSpeech(offer.text, offer.token, 0).then(
    ({ blob }) => {
      next.blob = blob;
    },
    () => {
      if (state.cutIn === next) state.cutIn = null;
    },
  );
}

function cutInOnCandidate() {
  const { text, blob } = state.cutIn;
  const gen = state.callGen;
  const turnIndex = state.turnIndex;
  const calledAt = performance.now();
  let playingAt = null;
  let interrupt = null;
  state.cutIn = null;
  state.turn.cutIn = text;
  state.endpointer.waitForQuiet();
  state.lines.push(text);
  addLine(text);
  setSpeaking(true);
  const play = async () => {
    let failure = null;
    const playing = () => {
      playingAt ??= performance.now();
    };
    const played = await playBlob(blob, playing, (fn) => {
      interrupt = fn;
    }).catch((error) => {
      failure = error;
    });
    if (gen !== state.callGen) return;
    const endAt = performance.now();
    logVoice({
      turnIndex,
      status: failure ? "failed" : played === "interrupted" ? "interrupted" : "played",
      chunks: 1,
      playMs: playingAt === null ? 0 : Math.round(endAt - playingAt),
      ...(failure ? { reason: failure.message } : {}),
    });
    state.manifest.push({
      turnIndex,
      speaker: "prospect",
      text,
      startMs: Math.round((playingAt ?? calledAt) - state.startedAt),
      endMs: Math.round(endAt - state.startedAt),
      latency: {},
      cost: { brainUsd: 0 },
    });
    state.cuttingIn = null;
    if (!state.speech) setSpeaking(false);
  };
  state.cuttingIn = { promise: play(), interrupt: () => interrupt?.() };
  onDone();
}

// Wait for the current line to finish fetching and playing, plus a short tail so the
// recording keeps its end. Capped: after SPEECH_WAIT_CAP_MS the call finishes anyway
// and the line is recorded as failed/timeout rather than trapping the candidate.
async function awaitSpeech() {
  const current = state.speech;
  if (!current) return;
  const outcome = await Promise.race([
    current.promise,
    sleep(lineWaitCapMs(state.lines[state.lines.length - 1])).then(() => null),
  ]);
  if (outcome === null) {
    stopVoice();
    state.speech = null;
    setSpeaking(false);
  }
  await sleep(SPEECH_TAIL_MS);
}

function stopVoice() {
  state.speech?.interrupt?.();
  state.cuttingIn?.interrupt();
  if (state.voice) {
    state.voice.pause();
    state.voice = null;
  }
  state.voiceSource = null;
  setSpeaking(false);
}

function setSpeaking(on) {
  state.speaking = on;
  if (ui.section) ui.section.dataset.speaking = on ? "true" : "false";
  updatePresence();
  if (!ui.status) return;
  if (on) ui.status.textContent = copy.speakingLine;
  else if (ui.status.textContent === copy.speakingLine) ui.status.textContent = "";
}

function updateControls() {
  if (!ui.speak) return;
  const locked = state.finishing || state.busy !== null;
  const speechLocked = locked || state.speech !== null;
  // The phase picks the one main button the stylesheet shows: Speak, or Done.
  ui.section.dataset.phase = callPhase({
    finishing: state.finishing,
    busy: state.busy !== null,
    listening: state.turn !== null,
    pending: state.pending !== null,
  });
  ui.say.disabled = speechLocked;
  ui.send.disabled = speechLocked;
  ui.speak.disabled = speechLocked || state.turn !== null || state.pending !== null;
  ui.done.disabled = locked || (state.turn === null && state.pending === null);
  ui.end.disabled = state.finishing;
  ui.redo.disabled = state.finishing || state.speech !== null;
  updatePresence();
}

function meterFill() {
  ui.meterFill = h("div", { className: "meter-fill" });
  return ui.meterFill;
}

function addLine(text) {
  ui.empty.hidden = true;
  for (const old of ui.lines.querySelectorAll(".latest")) old.classList.remove("latest");
  ui.lines.append(h("li", { className: "latest" }, text));
  ui.lines.lastElementChild.scrollIntoView?.({ block: "nearest" });
}

function onSpeak(heardDb = Number.NEGATIVE_INFINITY) {
  if (state.finishing || state.busy || state.speech || state.turn || state.pending) return;
  state.quietAsk = null;
  state.turnPeak = heardDb;
  const partWay = cfg.voiceHarness && state.turnStream ? state.partWayMimeType : null;
  state.turn = partWay
    ? record(state.turnStream, PART_WAY_SLICE_MS, partWay)
    : record(state.turnStream);
  state.turn.partWay = partWay !== null;
  setStatus(
    cfg.voiceHarness
      ? "Listening. Pause when you finish, or press Done."
      : "Listening. Press Done when you finish.",
  );
  updateControls();
}

// The typed test path: the line travels in the turn's audio field, which the demo transcriber
// echoes back. A turn that failed to send is kept and sent again.
function onSend() {
  if (state.finishing || state.busy || state.speech || state.screen !== "practice") return;
  if (!state.pending) {
    const bytes = typedTurnBytes(ui.say.value);
    if (!bytes) {
      setStatus(
        ui.say.value.trim() === "" ? "Type a line first." : "That line is too long. Shorten it.",
      );
      return;
    }
    const clientMs = Math.round(performance.now() - state.startedAt);
    const blob = new Blob([bytes], { type: "text/plain" });
    state.pending = { index: state.turnIndex, clientMs, blob, resent: false };
    ui.say.value = "";
  }
  onDone();
}

function onDone() {
  if (state.busy) return;
  const gen = state.callGen;
  state.busy = doDone().finally(() => {
    if (gen !== state.callGen) return;
    state.busy = null;
    updateControls();
  });
  updateControls();
}

async function takeTurn() {
  const doneAt = performance.now();
  const clientMs = Math.round(doneAt - state.startedAt);
  const voicedAt = state.endpointer?.lastVoicedAt ?? null;
  if (state.turnStream) await sleep(tailWaitMs(voicedAt, doneAt));
  const recording = state.turn;
  const blob = await recording.stop();
  state.turn = null;
  const quiet = state.analyser !== null && state.turnPeak < HEARD_DB;
  const heard = confirmationHeard({
    peakDb: state.turnPeak,
    hasAnalyser: state.analyser !== null,
    durationMs: recording.durationMs ?? 0,
    blobSize: blob.size,
  });
  if (cfg.voiceHarness && !heard) return null;
  state.silences = 0;
  const lead = state.turnStream ? PREROLL_MS : 0;
  const startMs = Math.max(0, Math.round(recording.startedAt - state.startedAt - lead));
  const spokeUntil = voicedAt !== null && voicedAt > recording.startedAt ? voicedAt : doneAt;
  state.manifest.push({
    turnIndex: state.turnIndex,
    speaker: "candidate",
    text: "",
    startMs,
    endMs: Math.max(startMs + 1, Math.round(spokeUntil - state.startedAt)),
    latency: {},
    cost: {},
  });
  const { cutIn } = recording;
  const early = !cutIn && earlyHolds(recording.early, state.endpointer) ? recording.early.id : null;
  const turn = { index: state.turnIndex, clientMs, blob, resent: false, quiet, early };
  return cutIn ? { ...turn, cutIn } : { ...turn, spokeUntil };
}

function turnForm(turn) {
  const form = new FormData();
  const type = turn.blob.type;
  form.append("audio", turn.blob, `turn-${turn.index}.${recordingExtension(type)}`);
  form.append("mime", type);
  form.append("turnIndex", String(turn.index));
  form.append("clientMs", String(turn.clientMs));
  form.append("voice", state.voiceChoice);
  if (turn.cutIn) form.append("cutIn", turn.cutIn);
  if (turn.early) form.append("early", turn.early);
  return form;
}

function practiceForm(turn) {
  const form = turnForm(turn);
  form.append("code", code);
  form.append("state", JSON.stringify(state.practiceState));
  return form;
}

async function audioLengthMs(blob) {
  const audio = await state.audioCtx.decodeAudioData(await blob.arrayBuffer());
  return audio.duration * 1000;
}

async function startEarly(recording) {
  const voicedAt = state.endpointer.lastVoicedAt;
  const early = { id: crypto.randomUUID(), voicedAt, heardUntil: voicedAt };
  recording.early = early;
  recording.earlyTries = (recording.earlyTries ?? 0) + 1;
  try {
    const blob = await recording.soFar();
    const lengthMs = await audioLengthMs(blob);
    if (!coversSpeech(lengthMs, recording.startedAt, voicedAt)) return;
    early.heardUntil = Math.min(performance.now(), recording.startedAt + lengthMs) - PREROLL_MS;
    if (state.turn !== recording || state.endpointer.lastVoicedAt !== voicedAt) return;
    const clientMs = Math.round(performance.now() - state.startedAt);
    const turn = { index: state.turnIndex, clientMs, blob, early: early.id };
    const practice = state.screen === "practice";
    const url = practice ? "/api/practice/early" : `/api/s/${state.id}/early`;
    const body = practice ? practiceForm(turn) : turnForm(turn);
    early.sent = true;
    await fetchWithin(EARLY_TIMEOUT_MS)(url, { method: "POST", body });
  } catch {
    if (!early.sent) recording.partWay = false;
  }
}

async function doDone() {
  if (state.turn) {
    state.pending = await takeTurn();
    if (!state.pending) {
      setStatus(QUIET_TURN);
      updateControls();
      return;
    }
  }
  if (state.pending && !state.finishing) {
    await (state.screen === "practice" ? submitPractice() : submitPending());
  }
}

function noteTiming(turn, sentAt, server) {
  if (typeof turn.spokeUntil !== "number") return;
  state.timing = {
    speechEndAt: turn.spokeUntil,
    parts: {
      endpointMs: Math.round(sentAt - turn.spokeUntil),
      turnMs: Math.round(performance.now() - sentAt),
      ...(server ?? {}),
    },
  };
}

async function submitPractice() {
  const turn = state.pending;
  const gen = state.callGen;
  setStatus("Sending.");
  const form = practiceForm(turn);

  const sentAt = performance.now();
  let body = null;
  let status = 0;
  try {
    const response = await postWithRetry(fetchWithin(TURN_TIMEOUT_MS), "/api/practice/turn", form);
    status = response.status;
    body = await response.json().catch(() => null);
  } catch {
    // Reported below.
  }
  if (gen !== state.callGen) return;
  if (typeof body?.text !== "string" || !body.state) {
    if (status === 429) setStatus(sessionErrorText(status, body?.error));
    else setStatus(state.stream === null ? LOST_TYPED : LOST_PRACTICE);
    return;
  }
  state.pending = null;
  if (body.progress) state.progress = body.progress;
  updateProgress();
  state.practiceState = body.state;
  state.turnIndex = turn.index + 1;
  prepareCutIn(body.cutIn);
  if (body.text !== "") {
    state.lines.push(body.text);
    addLine(body.text);
  }
  noteTiming(turn, sentAt, body.timing);
  speakLine(body.text, body.speechToken, turn.index, readyVoice(body.voice));
  if (turn.quiet) setStatus(QUIET_TURN);
  if (body.ended) finishPractice(body.stopped ?? body.endReason);
}

async function submitPending() {
  const turn = state.pending;
  setStatus("Sending.");
  const form = turnForm(turn);
  const sentAt = performance.now();
  let status = 0;
  let body = null;
  try {
    const response = await postWithRetry(
      fetchWithin(TURN_TIMEOUT_MS),
      `/api/s/${state.id}/turn`,
      form,
    );
    status = response.status;
    body = await response.json().catch(() => null);
  } catch {
    // A network failure after every retry is handled as status 0 below.
  }

  if (status === 200 && typeof body?.text === "string") {
    state.pending = null;
    state.lineLost = false;
    state.lineGap = false;
    state.outage = false;
    state.retryAt = null;
    state.retries = 0;
    if (body.progress) state.progress = body.progress;
    updateProgress();
    state.turnIndex = turn.index + 1;
    prepareCutIn(body.cutIn);
    if (body.text !== "") {
      state.lines.push(body.text);
      addLine(body.text);
    }
    noteTiming(turn, sentAt, body.timing);
    speakLine(body.text, body.speechToken, turn.index, readyVoice(body.voice));
    if (turn.quiet) setStatus(QUIET_TURN);
    if (body.ended) beginFinish("candidate_ended");
    return;
  }
  const next = onTurnError(status, body, turn.resent);
  if (next.action === "upload") {
    state.pending = null;
    state.lineLost = false;
    state.lineGap = false;
    setStatus("");
    beginFinish("candidate_ended");
  } else if (next.action === "resend") {
    turn.resent = true;
    await submitPending();
  } else {
    state.lineLost = true;
    state.outage = status < 400 || status >= 500 || (status === 429 && !body?.error);
    if (state.outage) retryLater();
    else state.retryAt = null;
    setStatus(next.message);
  }
}

function onEndCall() {
  if (state.screen === "practice") {
    finishPractice("candidate_ended");
    return;
  }
  // A lost call ends at the first press: some browsers never show the question.
  if (state.outage) {
    beginFinish("candidate_ended");
    return;
  }
  const warning = state.speech
    ? "End the call now? The current line will finish first so the recording keeps it."
    : "End the call now?";
  if (!window.confirm(warning)) return;
  beginFinish("candidate_ended");
}

// Only the practice screen has a Redo button (callControls); the final call is one attempt.
function onRedo() {
  if (state.screen !== "practice" || state.finishing || state.speech) return;
  startPractice();
}

// The first caller wins; later ones (timer, button, last line) are ignored.
async function sendLastWords() {
  const turn = state.pending ?? (await takeTurn());
  state.pending = null;
  if (!turn || !cfg.voiceHarness) return;
  const form = turnForm(turn);
  form.append("last", "1");
  const response = await postWithRetry(
    fetchWithin(TURN_TIMEOUT_MS),
    `/api/s/${state.id}/turn`,
    form,
    2,
  ).catch(() => null);
  if (!response || hostTurnedAway(response)) state.lineLost = true;
}

async function beginFinish(reason) {
  if (state.finishing) return;
  state.finishing = true;
  state.reason = reason;
  clearInterval(state.timer);
  updateControls();
  if (state.busy) await Promise.race([state.busy, sleep(BUSY_WAIT_MS)]);
  await awaitSpeech();
  if (state.turn || state.pending) await sendLastWords();
  state.blob = await state.full.stop();
  if (state.prospectFull) state.prospectBlob = await state.prospectFull.stop();
  stopMic();
  if (go({ type: "end" })) await upload();
}

async function decodeTrack(blob) {
  const Offline = window.OfflineAudioContext ?? window.webkitOfflineAudioContext;
  const decoder = new Offline(1, 1, 8000);
  const audio = await decoder.decodeAudioData(await blob.arrayBuffer());
  return { samples: audio.getChannelData(0), durationMs: Math.round(audio.duration * 1000) };
}

async function checkRecording() {
  try {
    const lines = (speaker) =>
      state.manifest.filter((entry) => entry.speaker === speaker && !entry.interrupted);
    const offset = state.full.startedAt - state.startedAt;
    const track = await decodeTrack(state.prospectBlob);
    const silent = silentTurns(track.samples, 8000, lines("prospect"), offset);
    const mix = await decodeTrack(state.blob);
    const unheard = silentTurns(mix.samples, 8000, lines("candidate"), offset);
    return {
      decoded: true,
      durationMs: mix.durationMs,
      silentTurns: silent,
      missingProspectTurns: missingFromMix(
        mix.samples,
        track.samples,
        8000,
        lines("prospect"),
        offset,
      ),
      silentCandidateTurns: unheard,
    };
  } catch (error) {
    return { decoded: false, reason: error instanceof Error ? error.name : "unknown" };
  }
}

async function sendTracksInChunks() {
  try {
    await uploadTrack(fetchWithin(TURN_TIMEOUT_MS), state.blob, state.id, code);
    if (state.prospectBlob) {
      await uploadTrack(
        fetchWithin(TURN_TIMEOUT_MS),
        state.prospectBlob,
        `${state.id}.prospect`,
        code,
      );
    }
    return true;
  } catch {
    return false;
  }
}

function endForm(chunked) {
  const type = state.blob.type;
  const form = new FormData();
  form.append("mime", type);
  form.append("reason", state.reason);
  form.append("line", state.lineLost ? "dropped" : state.lineGap ? "gap" : "held");
  form.append("voice", JSON.stringify(state.voiceLog));
  form.append("manifest", JSON.stringify(state.manifest));
  if (state.trackCheck) form.append("trackCheck", JSON.stringify(state.trackCheck));
  if (chunked) {
    form.append("chunked", "true");
    return form;
  }
  form.append("audio", state.blob, `call.${recordingExtension(type)}`);
  if (state.prospectBlob) {
    form.append("prospectAudio", state.prospectBlob, `prospect.${recordingExtension(type)}`);
  }
  return form;
}

function retryLater() {
  state.failedAt = performance.now();
  state.retryAt = state.failedAt + Math.min(RETRY_CAP_MS, CHECK_IN_MS * 2 ** state.retries);
  state.retries++;
}

function pickUpAgain(sentAt) {
  if (state.retryAt === null || performance.now() < state.retryAt || sentAt < state.failedAt)
    return;
  if (state.screen === "retry") {
    state.retryAt = null;
    retryUpload();
  } else if (state.screen === "call" && state.pending && !state.busy && !state.finishing) {
    state.retryAt = null;
    onDone();
  }
}

// Only failed check-ins sent while the page was awake count as a lost line. A phone that slept or a
// tab the browser held back sends none, and a slow server still answers.
function noteLine(sentAt, reached) {
  if (sentAt < state.countFrom) return;
  if (reached) {
    state.countFrom = sentAt;
    state.failedAts = state.failedAts.filter((at) => at > sentAt);
    return;
  }
  state.failedAts.push(sentAt);
  if (Math.max(...state.failedAts) - Math.min(...state.failedAts) >= LINE_GAP_MS) {
    state.lineGap = true;
  }
}

function checkIn() {
  const sentAt = performance.now();
  if (sentAt - state.checkedAt > CHECK_IN_MS * 2) {
    state.countFrom = sentAt;
    state.failedAts = [];
  }
  state.checkedAt = sentAt;
  const calling = !state.finishing;
  fetchWithin(TURN_TIMEOUT_MS)(`/api/s/${state.id}/here`, { method: "POST" })
    .then((response) => {
      if (calling) noteLine(sentAt, true);
      if (response.ok) pickUpAgain(sentAt);
    })
    .catch(() => {
      if (calling) noteLine(sentAt, false);
    });
}

function startCheckIns() {
  clearInterval(state.pinger);
  state.checkedAt = performance.now();
  state.countFrom = state.checkedAt;
  state.pinger = setInterval(checkIn, CHECK_IN_MS);
}

async function upload() {
  state.retryAt = null;
  await sendRecording();
  if (state.screen === "retry" && !state.tooLarge && !state.refused) {
    retryLater();
    startCheckIns();
  } else {
    clearInterval(state.pinger);
  }
}

async function sendRecording() {
  state.error = "";
  if (cfg.voiceHarness && state.prospectBlob) state.trackCheck ??= await checkRecording();
  const chunked = Boolean(cfg.voiceHarness) && (await sendTracksInChunks());
  state.tooLarge = !chunked && tooLargeToUpload(state.blob.size);
  if (state.tooLarge) {
    go({ type: "failed" });
    return;
  }
  const send = (inChunks) =>
    postWithRetry(fetchWithin(SAVE_TIMEOUT_MS), `/api/s/${state.id}/end`, endForm(inChunks)).catch(
      () => null,
    );
  let response = await send(chunked);
  if (chunked && response && !response.ok && !tooLargeToUpload(state.blob.size)) {
    response = await send(false);
  }
  const result = response?.ok ? await response.json().catch(() => null) : null;
  if (typeof result?.url === "string") {
    state.link = result.url;
    state.redo = result.redo === true;
    state.checking = result.checking === true;
    state.stopped = Boolean(
      result.incompleteReasons?.some((reason) =>
        ["transcription_failed", "prospect_unavailable"].includes(reason),
      ),
    );
    state.warning =
      result.receipt === "incomplete" && !state.stopped && !state.redo && !state.checking
        ? result.incompleteReasons?.includes("prospect_cut_off")
          ? "This call doesn't count as your final, because the prospect kept being cut off. That happens when you talk over them or your microphone picks up other sound. Let them finish, use headphones or a quieter room, then open the link and start again."
          : "Your call was saved, but part of the sound is missing. Tell the hiring team, because you may need to do it again."
        : "";
    go({ type: "uploaded" });
    return;
  }
  state.tooLarge = response?.status === 413;
  state.refused =
    response?.status >= 400 && response.status < 500 && ![409, 429].includes(response.status);
  state.error = state.refused
    ? "The upload did not go through. Try again, and tell the hiring team if it keeps failing."
    : "The upload did not go through. Keep this page open and we'll try again when the connection is back.";
  go({ type: "failed" });
}

function retryUpload() {
  if (go({ type: "retry" })) upload();
}

function downloadRecording() {
  const url = URL.createObjectURL(state.blob);
  const link = h("a", { href: url, download: `mock-call.${recordingExtension(state.blob.type)}` });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// Nothing is saved until End, so closing the tab mid-call loses the audio.
window.addEventListener("beforeunload", (event) => {
  if (["call", "uploading", "retry"].includes(state.screen)) event.preventDefault();
});

render();

// Resumable chunked upload. Acknowledged chunks persist server-side, so reload,
// network loss or backgrounding resumes from the missing list. Duplicate End
// is safe because chunk puts are idempotent by digest.

// Tab-switch integrity signal. Disclosed in preflight copy. Count only,
// never a competence proxy.
let tabSwitches = 0;
document.addEventListener("visibilitychange", () => {
  if (document.hidden) tabSwitches++;
});
window.mockCallTabSwitches = () => tabSwitches;
