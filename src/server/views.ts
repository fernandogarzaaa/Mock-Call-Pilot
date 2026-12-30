import { createHash } from "node:crypto";
import { html, raw } from "hono/html";
import type { ReviewerList } from "../config/reviewers.ts";
import type { RehearsedCall } from "../harness/rehearse.ts";
import type { InterviewDefinition } from "../interviewer/definition.ts";
import type { CompetencyScore, HumanOverride, ScoreCard } from "../interviewer/score.ts";
import type { DraftReview } from "../interviewer/store.ts";
import type { ScriptCall, ScriptGap } from "../scriptcall/script.ts";
import type { SelfCheck } from "../scriptcall/selfcheck.ts";
import type { CallTurn, SessionState, TurnManifestEntry, VoiceOutcome } from "../types/index.ts";
import type { ClientCall } from "./client.ts";
import {
  type CallGlance,
  type CallStatus,
  callGlance,
  type GlanceTone,
  isSilent,
  unfinishedText,
} from "./glance.ts";
import { NO_SCRIPT, plainProblem } from "./plain.ts";

export const DEMO_BANNER = "DEMO: placeholder content, not client-approved";

/** The only values the call page receives. It never carries a caller reply. */
export interface CallPageConfig {
  mode: "live" | "demo";
  /** What kind of call this is. Drives every mode-dependent word on the page. */
  kind: "interviewer" | "mock-call";
  /** Set on interview links. The page sends it back when creating the session. */
  definitionId?: string;
  title?: string;
  /** Definition identity for the briefing card and presence header. Absent on the pilot. */
  clientName?: string;
  role?: string;
  interviewerName?: string;
  interviewerTone?: string;
  /** Interview question count, for the briefing card. Never the questions themselves. */
  questionCount?: number;
  clientDetails: string;
  taskInstructions: string;
  noticeText: string;
  maxCallMinutes: number;
  maxCallMinutesIsDemo: boolean;
  /** Voice harness flag for this definition. Absent means Track 1 flow. */
  voiceHarness?: boolean;
}

const RECORDING_SCRIPT = `
const audio = document.querySelector("audio");
audio.addEventListener("error", () => {
  if (audio.dataset.retried) return;
  audio.dataset.retried = "1";
  audio.src = audio.getAttribute("src").split("?")[0] + "?t=" + Date.now();
});
let latest = 0;
const lengthKnown = () => Number.isFinite(audio.duration);
const findLength = () =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      audio.removeEventListener("durationchange", check);
      audio.removeEventListener("loadedmetadata", probe);
      resolve();
    };
    const check = () => {
      if (lengthKnown()) done();
    };
    const probe = () => {
      if (lengthKnown()) done();
      else audio.currentTime = 1e101;
    };
    const timer = setTimeout(done, 8000);
    audio.addEventListener("durationchange", check);
    if (audio.readyState > 0) probe();
    else audio.addEventListener("loadedmetadata", probe);
  });
const playFrom = async (seconds) => {
  const mine = ++latest;
  audio.play().catch(() => undefined);
  if (!lengthKnown()) {
    audio.pause();
    await findLength();
  }
  if (mine !== latest) return;
  audio.currentTime = seconds;
  audio.play().catch(() => undefined);
};
for (const mark of document.querySelectorAll(".seek")) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "seek";
  button.textContent = mark.textContent;
  button.setAttribute("aria-label", "Play: " + mark.textContent);
  button.addEventListener("click", () => playFrom(Number(mark.dataset.ms) / 1000));
  mark.replaceWith(button);
}
`;

const INGEST_SCRIPT = `
const form = document.querySelector(".ingest-form");
form.addEventListener("submit", () => {
  const button = form.querySelector(".submit-btn");
  button.disabled = true;
  button.textContent = "Generating draft…";
  form.querySelector(".submit-note").textContent =
    "Reading the material and writing the draft. This can take a few minutes.";
});
`;

export const INLINE_SCRIPT_HASHES = [RECORDING_SCRIPT, INGEST_SCRIPT].map(
  (script) => `'sha256-${createHash("sha256").update(script).digest("base64")}'`,
);

function banner(demo: boolean) {
  if (!demo) return "";
  return html`<div class="demo-banner" role="status">${DEMO_BANNER}</div>`;
}

function page(title: string, demo: boolean, body: unknown) {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="stylesheet" href="/static/call.css">
</head>
<body>
${banner(demo)}
${body}
</body>
</html>`;
}

export async function callShell(cfg: CallPageConfig): Promise<string> {
  // html`` would escape the JSON and break it, so it goes in raw with "<" neutralised.
  const json = JSON.stringify(cfg).replace(/</g, "\\u003c");
  const body = html`<main id="app"></main>
<script type="application/json" id="cfg">${raw(json)}</script>
<script type="module" src="/static/call.js"></script>`;
  return String(await page(cfg.title ?? "Mock call", cfg.mode === "demo", body));
}

export async function messagePage(
  title: string,
  text: string,
  demo: boolean,
  link?: { href: string; text: string },
): Promise<string> {
  const body = html`<main><h1>${title}</h1><p>${text}</p>${link ? html`<p><a href="${link.href}">${link.text}</a></p>` : ""}</main>`;
  return String(await page(title, demo, body));
}

function causeAttr(cause: string | undefined) {
  if (cause === undefined) return "";
  return html` data-cause="${cause}"`;
}

function replyBox(reply: string | undefined) {
  // Placeholder approved replies are internal gaps; never show them to a reviewer,
  // including on recordings stored before this guard existed.
  if (reply === undefined || /placeholder|not client-approved/i.test(reply)) return "";
  return html`<div class="approved-reply">
<strong>Approved reply (for reviewer)</strong>
<p>${reply}</p>
</div>`;
}

function voiceBadge(outcome: VoiceOutcome | undefined) {
  if (outcome === undefined) return "";
  if (outcome.status === "failed") {
    return html`<p class="voice voice-failed">Voice failed for this line${outcome.reason ? ` (${outcome.reason})` : ""}. The candidate saw it as text only.</p>`;
  }
  const parts = [
    outcome.fetchMs !== undefined ? `voice ready in ${String(outcome.fetchMs)} ms` : "",
    outcome.playMs !== undefined ? `played ${String(outcome.playMs)} ms` : "",
    outcome.chunks > 1 ? `${String(outcome.chunks)} chunks` : "",
  ].filter((part) => part !== "");
  return parts.length === 0 ? "" : html`<p class="voice voice-played">${parts.join(", ")}.</p>`;
}

type StartOf = (turnIndex: number, speaker: TurnManifestEntry["speaker"]) => number | undefined;

function seekMark(ms: number | undefined, lead = "") {
  if (ms === undefined) return "";
  return html` <span class="seek" data-ms="${String(ms)}">${lead}${clock(ms)}</span>`;
}

function turnView(turn: CallTurn, voice: VoiceOutcome | undefined, startOf: StartOf) {
  let candidate = turn.candidateText;
  const greeting = turn.index === 0 && candidate === "" && turn.fallbackCause === undefined;
  if (candidate === "" && isSilent(turn)) candidate = "[said nothing]";
  if (candidate === "") candidate = `[not understood: ${turn.fallbackCause ?? "empty"}]`;
  return html`<li class="turn" data-index="${String(turn.index)}"${causeAttr(turn.fallbackCause)}>
${greeting ? "" : html`<p class="candidate"><strong>Candidate:</strong> ${candidate}${seekMark(startOf(turn.index, "candidate"))}</p>`}
<p class="prospect"><strong>Interviewer / prospect:</strong> ${turn.prospect.text}${seekMark(startOf(turn.index, "prospect"))}</p>
${voiceBadge(voice)}
${replyBox(turn.prospect.callerReply)}
</li>`;
}

const clock = (ms: number): string =>
  `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;

const OUTCOME_TONE: Record<GlanceTone, string> = {
  good: "score-advance",
  part: "score-hold",
  none: "pill-draft",
};

function outcomeChip(glance: CallGlance) {
  if (glance.headline === null) return "";
  return html`<span class="score outcome ${OUTCOME_TONE[glance.tone]}">${glance.headline}</span>`;
}

function unheardText({ unheard, answers }: CallGlance): string {
  return `We did not hear ${unheard} of ${answers} ${answers === 1 ? "answer" : "answers"}`;
}

function emptyText({ empty, answers }: CallGlance): string {
  return `Nothing was heard in ${empty} of ${answers} ${answers === 1 ? "answer" : "answers"}`;
}

function quotes({ evidence, evidenceTimestampsMs: times = [] }: CompetencyScore) {
  const paired = times.length === evidence.length;
  return html`${evidence.map((quote, i) => html`<blockquote>${quote}${paired ? seekMark(times[i], "Heard at ") : ""}</blockquote>`)}
${paired ? "" : html`<p class="cell-muted">${times.map((ms) => seekMark(ms, "Heard at "))}</p>`}`;
}

function meetingView(meeting: ScoreCard["meeting"]) {
  if (meeting === undefined) return "";
  if (meeting === null) return html`<p>We could not tell whether a meeting was booked.</p>`;
  const { booked, when, prospectWords, reason, from, recordDiffers } = meeting;
  return html`<h3>${booked ? `Meeting booked${when ? `: ${when}` : ""}` : "No meeting booked"}</h3>
${reason ? html`<p>${reason}</p>` : ""}
${prospectWords.map((words) => html`<blockquote>Prospect: ${words}</blockquote>`)}
${from === "record" ? html`<p class="field-hint">This comes from the app's own notes of the call, not from a reading of what was said.</p>` : ""}
${recordDiffers ? html`<p class="field-hint">The app's own notes of the call say the opposite, so listen before deciding.</p>` : ""}`;
}

export function scoreCardView(card: ScoreCard | null, admin = false) {
  if (card === null) return "";
  if (card.status === "unavailable") {
    return card.unavailableReason === undefined
      ? ""
      : html`<p class="field-hint">Detail: ${card.unavailableReason}</p>`;
  }
  const rows = card.competencies.map(
    (c) => html`<li>
<strong>${c.label}: ${c.notObserved ? "not observed, not counted" : `${c.level} (${String(c.score)}/10)`}</strong>
${c.missed ? html`<p>The call reached this point and the candidate did not do it.</p>` : ""}
<p>${c.rationale}</p>
${c.unsure ? html`<p><strong>The AI isn't sure about this one.</strong></p>` : ""}
${quotes(c)}
</li>`,
  );
  const list = (items: string[]) =>
    items.length === 0 ? "" : html`<ul>${items.map((item) => html`<li>${item}</li>`)}</ul>`;
  return html`<section class="scorecard">
<h2>Scorecard (machine)</h2>
<p class="scorecard-head">${scoreChip(card.overallScore, card.recommendation)}
<span class="cell-muted">Coverage ${String(Math.round(card.coverage * 100))}% of questions answered.${admin && card.scoredBy ? ` Scored by ${card.scoredBy}.` : ""}</span></p>
${card.heldFor === "no_meeting" ? html`<p><strong>Held because no meeting was booked.</strong> The score alone would say advance.</p>` : ""}
${card.heldFor === "made_up_claim" ? html`<p><strong>Held because of a claim the script does not back up.</strong> The score alone would say advance.</p>` : ""}
<p>${card.summary}</p>
${meetingView(card.meeting)}
${card.wholeCall?.outcome === "cut_short" ? html`<p><strong>The call was cut off before it was over.</strong> ${card.wholeCall.why}</p>` : ""}
${card.invented && card.invented.length > 0 ? html`<div class="problems"><strong>Said something the script does not back up:</strong><ul>${card.invented.map((item) => html`<li>${item}</li>`)}</ul></div>` : ""}
${card.unsure && card.unsure.length > 0 ? html`<div class="problems"><strong>Listen to these yourself:</strong><ul>${card.unsure.map((item) => html`<li>${item}</li>`)}</ul></div>` : ""}
<ol>${rows}</ol>
<h3>Strengths</h3>
${list(card.strengths)}
<h3>Gaps</h3>
${list(card.gaps)}
</section>`;
}

const INCOMPLETE_REASONS: Record<string, string> = {
  final_line_not_played: "The prospect's last line did not play to the end.",
  final_line_too_short: "The prospect's last line was cut short.",
  candidate_confirmation_missing: "The candidate's spoken yes to the time was not recorded.",
  candidate_voice_missing: "The candidate was not heard on the recording.",
  prospect_voice_missing: "The prospect was not heard on the recording.",
  prospect_dual_track_missing: "The separate prospect track was not saved.",
  prospect_cut_off:
    "Most of the prospect's lines were cut off within a second. The microphone was picking up other sound, or the candidate talked over them.",
  prospect_line_missing_outcome: "The playback report is missing for at least one line.",
  prospect_line_missing_recording: "At least one prospect line is missing from the recording.",
  prospect_line_silent_in_recording: "At least one prospect line is silent on the recording.",
  prospect_line_missing_from_main_recording:
    "At least one prospect line is missing from the main recording.",
  line_not_heard: "At least one prospect line failed to play.",
  media_too_small: "The recording file is too small to hold a call.",
  media_corrupt_or_unsupported: "The recording file is damaged or in a format we don't take.",
  media_truncated: "The recording file is cut off.",
  transcription_failed: "Speech-to-text stopped working, so the call could not go on.",
  prospect_unavailable:
    "The AI playing the prospect stopped answering, so the call could not go on.",
  duplicate_event: "The call log lists the same line twice.",
  nonpositive_interval: "The call log has a line with no length.",
};

function incompleteView(state: SessionState) {
  if (state.harnessComplete !== false) return "";
  const reasons = state.harnessIncompleteReasons ?? [];
  const lines = reasons.length > 0 ? reasons : ["verification failed"];
  return html`<section class="voice voice-failed" role="status">
<h2>Recording incomplete</h2>
<p>This call does not count as the candidate's final and was not scored.</p>
<ul>${lines.map((reason) => html`<li>${INCOMPLETE_REASONS[reason] ?? reason} <code>${reason}</code></li>`)}</ul>
</section>`;
}

function trackCheckView(state: SessionState) {
  const check = state.recordingCheck;
  if (check === undefined) return "";
  const text =
    check.decodedBy === "server"
      ? "The server decoded the recording."
      : check.decodedBy === "browser"
        ? "The candidate's browser decoded the recording. The server did not."
        : "Nobody has decoded the recording. Listen before relying on it.";
  return html`<p class="field-hint">Audio check: ${text}</p>`;
}

function overrideView(card: ScoreCard | null, admin: boolean) {
  const history = card?.overrideHistory ?? (card?.humanOverride ? [card.humanOverride] : []);
  if (history.length === 0) return "";
  const latest = history[history.length - 1];
  return html`<section class="override">
<h2>Reviewer's decision</h2>
<p>${decisionChip(latest?.recommendation ?? "")}</p>
${admin ? decisionHistory(history) : ""}
</section>`;
}

function decisionHistory(history: HumanOverride[]) {
  return html`<ol>${history.map((entry) => html`<li><strong>${recommendationText(entry.recommendation)}</strong> by ${entry.by}${entry.at ? `, ${humanDate(entry.at)}` : ""}: ${entry.note}</li>`)}</ol>`;
}

function reviewerTools(state: SessionState, card: ScoreCard | null, finished: boolean) {
  const nameAndNote = (
    prefix: string,
    note: string,
  ) => html`<label for="${prefix}-by">Your name</label>
<input id="${prefix}-by" name="by" required maxlength="80">
<label for="${prefix}-note">${note}</label>
<input id="${prefix}-note" name="note" required maxlength="500">`;
  return html`<section class="reviewer-tools">
<h2>Reviewer actions</h2>
<form method="post" action="/admin/sessions/${state.id}/override">
<h3>Record your decision</h3>
<label for="ov-rec">Decision</label>
<select id="ov-rec" name="recommendation"><option value="advance">Advance</option><option value="hold">Hold</option><option value="pass">Not recommended</option></select>
${nameAndNote("ov", "Reason")}
<button type="submit">Save decision</button>
</form>
${finished ? finishedTools(state, card, nameAndNote) : ""}
</section>`;
}

function finishedTools(
  state: SessionState,
  card: ScoreCard | null,
  nameAndNote: (prefix: string, note: string) => unknown,
) {
  return html`${
    state.interview && card?.status !== "scored"
      ? html`<form method="post" action="/admin/sessions/${state.id}/score"><button type="submit">Score this call</button></form>`
      : ""
  }
<form method="post" action="/admin/sessions/${state.id}/retake">
<h3>Allow a retake</h3>
${nameAndNote("rt", "Reason")}
<button type="submit">Allow retake</button>
</form>
${linkForm(state)}`;
}

function linkForm(state: SessionState) {
  return html`<form method="post" action="/admin/sessions/${state.id}/grant">
<h3>Make a review link</h3>
<label for="gr-by">Who the link is for</label>
<input id="gr-by" name="by" required maxlength="80">
<label for="gr-days">Days it works</label>
<input id="gr-days" name="days" type="number" min="1" max="30" value="7">
<button type="submit">Make link</button>
</form>`;
}

export interface PageContext {
  status?: CallStatus;
  sameNameId?: string | null;
  unscored?: string | null;
}

export async function recordingPage(
  state: SessionState,
  demo: boolean,
  scoreCard: ScoreCard | null = null,
  signedIn: "admin" | "reviewer" = "reviewer",
  { status = "finished", sameNameId = null, unscored = null }: PageContext = {},
): Promise<string> {
  const finished = status === "finished";
  const glance = callGlance(state);
  const voiceByTurn = new Map((state.voice ?? []).map((outcome) => [outcome.turnIndex, outcome]));
  const startOf: StartOf = (turnIndex, speaker) =>
    state.manifest?.find((entry) => entry.turnIndex === turnIndex && entry.speaker === speaker)
      ?.startMs;
  const turns = state.turns.map((turn) => turnView(turn, voiceByTurn.get(turn.index), startOf));
  const body = html`<main class="recording">
${signedIn === "reviewer" ? html`<p><a href="/admin">All calls</a></p>` : ""}
<h1>${finished ? (state.interview ? "Interview recording" : "Mock call recording") : "Unfinished call"}</h1>
<p>${finished ? outcomeChip(glance) : `${unfinishedText(status, glance.answers)}. There is no recording and no score, only the text below.`}</p>
<dl>
<dt>Candidate</dt><dd>${state.name}</dd>
<dt>Started</dt><dd>${humanDate(state.startedAt)}</dd>
${glance.lengthMs === null ? "" : html`<dt>Length</dt><dd>${clock(glance.lengthMs)}</dd>`}
${glance.facts.map((fact) => html`<dt>${fact.label}</dt><dd>${fact.value}</dd>`)}
${glance.ended === null ? "" : html`<dt>How it ended</dt><dd>${glance.ended}</dd>`}
${glance.unheard === 0 ? "" : html`<dt>Not heard</dt><dd>${unheardText(glance)}. That is our side, not the candidate, so listen before deciding.</dd>`}
${glance.empty === 0 ? "" : html`<dt>No words</dt><dd>${emptyText(glance)}: too quiet, no speech, or a microphone problem</dd>`}
${glance.silent === 0 ? "" : html`<dt>Silent</dt><dd>${String(glance.silent)} ${glance.silent === 1 ? "turn" : "turns"} where the candidate said nothing</dd>`}
${state.attempt && state.attempt > 1 ? html`<dt>Attempt</dt><dd>${String(state.attempt)}, counting finals started and left</dd>` : ""}
</dl>
${finished ? html`<div class="player" role="group" aria-label="Full call"><audio controls src="/r/${state.id}/audio"></audio></div>` : ""}
${state.prospectAudio ? html`<p>Prospect track only</p><audio class="prospect-track" controls preload="none" src="/r/${state.id}/prospect-audio" aria-label="Prospect track only"></audio>` : ""}
${trackCheckView(state)}
${incompleteView(state)}
${state.duplicateFinal ? html`<p class="voice voice-failed">A finished call already had this name, so this one was kept but not scored. Check whether it is the same person.${sameNameId ? html` <a href="/r/${sameNameId}">Open the other call</a>` : ""}</p>` : ""}
${overrideView(scoreCard, signedIn === "admin")}
${finished && unscored !== null ? html`<h2>Scorecard</h2><p>${unscored}.</p>` : ""}
${scoreCardView(scoreCard, signedIn === "admin")}
${signedIn === "admin" ? reviewerTools(state, scoreCard, finished) : ""}
${signedIn === "reviewer" && finished ? html`<section class="reviewer-tools">${linkForm(state)}</section>` : ""}
<ol class="turns">${turns}</ol>
${finished ? html`<script>${raw(RECORDING_SCRIPT)}</script>` : ""}
</main>`;
  return String(await page("Mock call recording", demo, body));
}

/** The page a review link opens: the recording and the words. Staff get recordingPage. */
export async function clientPage(call: ClientCall, demo: boolean): Promise<string> {
  const other = call.interviewer ? "Interviewer" : "Prospect";
  const title = call.interviewer ? "Interview recording" : "Mock call recording";
  const line = (turnIndex: number, speaker: "candidate" | "prospect", text: string) => {
    if (text === "") return "";
    const at = call.marks.find((m) => m.turnIndex === turnIndex && m.speaker === speaker);
    return html`<p class="${speaker}"><strong>${speaker === "candidate" ? "Candidate" : other}:</strong> ${text}${seekMark(at?.startMs)}</p>`;
  };
  const body = html`<main class="recording">
<h1>${title}</h1>
<dl>
<dt>Candidate</dt><dd>${call.name}</dd>
<dt>Started</dt><dd>${humanDate(call.startedAt)}</dd>
${call.lengthMs === null ? "" : html`<dt>Length</dt><dd>${clock(call.lengthMs)}</dd>`}
</dl>
<div class="player" role="group" aria-label="Full call"><audio controls src="/r/${call.id}/audio"></audio></div>
<h2>Transcript</h2>
<ol class="turns">${call.turns.map(
    (turn) => html`<li class="turn">
${line(turn.index, "candidate", turn.candidateText)}
${line(turn.index, "prospect", turn.prospect.text)}
</li>`,
  )}</ol>
<script>${raw(RECORDING_SCRIPT)}</script>
</main>`;
  return String(await page(title, demo, body));
}

export async function adminLoginPage(
  demo: boolean,
  wrong = false,
  { reviewers = false, next = null }: { reviewers?: boolean; next?: string | null } = {},
): Promise<string> {
  const title = reviewers ? "Sign in" : "Admin sign in";
  const body = html`<h1>${title}</h1>
${wrong ? html`<p class="problems" role="alert">That code did not work.</p>` : ""}
<form method="post" action="/admin/login">
${next ? html`<input type="hidden" name="next" value="${next}">` : ""}
<label for="adminCode">${reviewers ? "Your code" : "Admin code"}</label>
<input id="adminCode" name="adminCode" type="password" autocomplete="current-password" required>
<button type="submit">Sign in</button>
</form>`;
  return String(await adminPage(title, demo, body));
}

export interface SessionSummary {
  id: string;
  name: string;
  startedAt: string;
  endedAt?: string;
  definitionId?: string;
  mode: string;
  overallScore: number | null;
  recommendation: string | null;
  unscored: string | null;
  decision?: HumanOverride;
  status: CallStatus;
  attempt: number;
  sameName: number;
  glance: CallGlance;
}

export interface SessionList {
  sessions: SessionSummary[];
  total: number;
}

export interface DefinitionSummary {
  id: string;
  clientName: string;
  role: string;
  mode: string;
  status: string;
  source: "repo" | "storage";
}

function adminPage(title: string, demo: boolean, body: unknown) {
  return page(title, demo, html`<main class="admin">${body}</main>`);
}

/** "9 Dec 2026, 02:35" from an ISO timestamp, in the timestamp's own zone. */
export function humanDate(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  if (!match) return iso;
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const [, year, month, day, hour, minute] = match;
  return `${Number(day)} ${months[Number(month) - 1]} ${year}, ${hour}:${minute}`;
}

function statusPill(status: string) {
  const tone = status === "active" ? "pill-active" : "pill-draft";
  return html`<span class="pill ${tone}">${status}</span>`;
}

const modeLabel = (mode: string): string =>
  mode === "interviewer" ? "AI interviewer" : mode === "mock-call" ? "Mock call" : mode;

function modeChip(mode: string) {
  return html`<span class="chip chip-${mode}">${modeLabel(mode)}</span>`;
}

/** Score with its recommendation, coloured by the call the scorecard made.
 * The stored band "pass" means pass on the candidate, so the chip spells it
 * out. A bare "2/10 · pass" reads as a passing grade. */
function scoreChip(score: number | null, recommendation: string | null) {
  if (score === null) return html`<span class="score score-none">unscored</span>`;
  return html`<span class="score ${toneOf(recommendation)}">${machineText(score, recommendation)}</span>`;
}

const toneOf = (recommendation: string | null): string =>
  recommendation === "advance"
    ? "score-advance"
    : recommendation === "pass"
      ? "score-pass"
      : "score-hold";

const recommendationText = (recommendation: string): string =>
  recommendation === "pass" ? "not recommended" : recommendation;

const machineText = (score: number, recommendation: string | null): string =>
  `${score}/10${recommendation ? ` · ${recommendationText(recommendation)}` : ""}`;

function decisionChip(recommendation: string) {
  return html`<span class="score ${toneOf(recommendation)}">${recommendationText(recommendation)}</span>`;
}

function result({ decision, overallScore, recommendation, unscored }: SessionSummary) {
  if (decision === undefined) {
    return overallScore === null && unscored
      ? html`<span class="cell-muted">${unscored}</span>`
      : scoreChip(overallScore, recommendation);
  }
  return html`${decisionChip(decision.recommendation)}
${decision.by === "" ? "" : html`<span class="cell-sub">decided by ${decision.by}</span>`}
${overallScore === null ? "" : html`<span class="cell-sub">machine: ${machineText(overallScore, recommendation)}</span>`}`;
}

function happened({ status, glance }: SessionSummary) {
  if (status === "live") return html`<span class="cell-muted">in progress</span>`;
  if (status !== "finished") return unfinishedText(status, glance.answers);
  return html`${outcomeChip(glance)}
${glance.ended === null ? "" : html`<span class="cell-sub">${glance.ended}</span>`}
${glance.unheard === 0 ? "" : html`<span class="cell-sub cell-warn">${unheardText(glance)}</span>`}
${glance.empty === 0 ? "" : html`<span class="cell-sub">${emptyText(glance)}</span>`}
${glance.silent === 0 ? "" : html`<span class="cell-sub">Candidate silent: ${String(glance.silent)}</span>`}`;
}

function reviewLink({ id, status }: SessionSummary) {
  if (status === "live") return "";
  const text = status === "finished" ? "Recording and scorecard" : "Text of the call";
  return html`<a href="/r/${id}">${text}</a>`;
}

function sessionRows({ sessions, total }: SessionList) {
  if (sessions.length === 0) return html`<p>No sessions yet.</p>`;
  return html`<table>
<thead><tr><th>Candidate</th><th>Date</th><th>Definition</th><th>What happened</th><th>Result</th><th>Review</th></tr></thead>
<tbody>
${sessions.map(
  (s) => html`<tr>
<td><span class="cell-main">${s.name}</span>
${s.attempt > 1 ? html`<span class="cell-sub">attempt ${String(s.attempt)}</span>` : ""}
${s.sameName > 1 ? html`<span class="cell-sub cell-warn">${String(s.sameName)} finished calls under this name</span>` : ""}</td>
<td class="cell-muted">${humanDate(s.startedAt)}${s.glance.lengthMs === null ? "" : html`<span class="cell-sub">${clock(s.glance.lengthMs)} long</span>`}</td>
<td class="cell-muted">${s.definitionId ?? "mock-call pilot"}<span class="cell-sub">${modeLabel(s.mode)}</span></td>
<td>${happened(s)}</td>
<td>${s.status === "finished" || s.decision ? result(s) : ""}</td>
<td>${reviewLink(s)}</td>
</tr>`,
)}
</tbody>
</table>
${total > sessions.length ? html`<p class="field-hint">Showing the newest ${String(sessions.length)} of ${String(total)} calls.</p>` : ""}`;
}

const signOutForm = html`<form method="post" action="/admin/logout"><button type="submit" class="button-quiet">Sign out</button></form>`;

export async function reviewerDashboardPage(
  demo: boolean,
  name: string,
  { sessions, total }: SessionList,
): Promise<string> {
  const shown = sessions.map((session) =>
    session.decision
      ? { ...session, decision: { ...session.decision, by: "", note: "" } }
      : session,
  );
  const body = html`<div class="admin-head">
<div>
<h1>Mock calls</h1>
<p class="admin-sub">Signed in as ${name}. Open a call to listen, read it, or make a link for a client.</p>
</div>
${signOutForm}
</div>
${sessionRows({ sessions: shown, total })}`;
  return String(await adminPage("Mock calls", demo, body));
}

export async function adminDashboardPage(
  demo: boolean,
  definitions: DefinitionSummary[],
  broken: { id: string; problems: string[] }[],
  sessions: SessionList,
  { reviewers, problems }: ReviewerList = { reviewers: [], problems: [] },
): Promise<string> {
  const body = html`<div class="admin-head">
<div>
<h1>Agency dashboard</h1>
<p class="admin-sub">Every client's interviewer and mock calls, and how candidates scored.</p>
</div>
<a class="button-link" href="/admin/new">Ingest a new client</a>
${signOutForm}
</div>
<h2>Clients</h2>
<table>
<thead><tr><th>Client</th><th>Mode</th><th>Status</th><th>Source</th></tr></thead>
<tbody>
${definitions.map(
  (d) => html`<tr>
<td><a class="cell-main" href="/admin/definitions/${d.id}">${d.clientName}</a>
<span class="cell-sub">${d.role} · ${d.id}</span></td>
<td>${modeChip(d.mode)}</td><td>${statusPill(d.status)}</td><td class="cell-muted">${d.source}</td>
</tr>`,
)}
</tbody>
</table>
${broken.map(
  (b) => html`<div class="problems"><strong>${b.id} is stored but invalid:</strong>
<ul>${b.problems.map((p) => html`<li>${p}</li>`)}</ul></div>`,
)}
${
  reviewers.length + problems.length === 0
    ? ""
    : html`<h2>Reviewers</h2>
<p>${reviewers.length === 0 ? "Nobody can sign in as a reviewer." : `Can sign in to listen and make review links: ${reviewers.map(({ name }) => name).join(", ")}.`}</p>
${problems.map((problem) => html`<p class="problems">${problem}</p>`)}`
}
<h2>Recent sessions</h2>
${sessionRows(sessions)}`;
  return String(await adminPage("Agency dashboard", demo, body));
}

export async function adminNewPage(demo: boolean, problems: string[] = []): Promise<string> {
  const body = html`<p><a href="/admin">Back to dashboard</a></p>
<h1>Ingest a client</h1>
<p class="admin-sub">Paste the client material. The platform generates a draft definition;
nothing is candidate-facing until you review and activate it.</p>
${problems.length === 0 ? "" : html`<div class="problems"><strong>Generation was rejected. Nothing was stored.</strong><ul>${problems.map((p) => html`<li>${plainProblem(p)}</li>`)}</ul></div>`}
<form method="post" action="/admin/definitions" class="ingest-form">
<div class="form-grid">
<div>
<label for="clientName">Client name</label>
<input id="clientName" name="clientName" required placeholder="Acme Inc">
<p class="field-hint">Shown to candidates on the briefing card.</p>
</div>
<div>
<label for="clientSlug">Client slug</label>
<input id="clientSlug" name="clientSlug" required pattern="[a-z0-9]+(-[a-z0-9]+)*" placeholder="acme">
<p class="field-hint">Lowercase words with hyphens. Part of the definition id.</p>
</div>
<div>
<label for="role">Role</label>
<input id="role" name="role" required placeholder="Virtual Assistant">
<p class="field-hint">The job candidates are applying for.</p>
</div>
<div>
<label for="mode">Mode</label>
<select id="mode" name="mode">
<option value="interviewer">AI interviewer</option>
<option value="mock-call">Mock call (AI prospect)</option>
</select>
<p class="field-hint">Interviewer asks structured questions. Mock call plays a prospect.</p>
</div>
</div>
<label for="candidateCode">Candidate access code</label>
<input id="candidateCode" name="candidateCode" autocomplete="off" placeholder="Leave blank to generate one">
<p class="field-hint">Opens this client's candidate link. Shown once after generation if generated.</p>
<label for="material">Client material</label>
<textarea id="material" name="material" rows="16" required placeholder="Job description, client brief, existing questions, candidate-facing texts. The more real material, the better the generated questions and rubric."></textarea>
<p class="field-hint">Stored with the draft in private storage. Never written to the public repo.</p>
<button type="submit" class="submit-btn">Generate draft definition</button>
<p class="field-hint submit-note" role="status"></p>
</form>
<script>${raw(INGEST_SCRIPT)}</script>
<h2>Or import a finished definition</h2>
<form method="post" action="/admin/definitions/import">
<label for="import-id">Definition id</label>
<input id="import-id" name="id" required placeholder="client-name-role">
<label for="import-code">Candidate access code</label>
<input id="import-code" name="candidateCode" autocomplete="off">
<p class="field-hint">Blank keeps the current code, or makes one for a new client. A code typed here replaces the old one.</p>
<label for="import-json">Definition JSON</label>
<textarea id="import-json" name="definition" rows="10" required></textarea>
<button type="submit">Import definition</button>
</form>
`;
  return String(await adminPage("Ingest a client", demo, body));
}

export interface MockCallChecks {
  hasScript: boolean;
  errors: string[];
  warnings: string[];
  rehearsal: RehearsedCall[];
}

const plainList = (problems: string[]) =>
  html`<ul>${problems.map((problem) => html`<li>${plainProblem(problem)}</li>`)}</ul>`;

function reviewView({ problems, openQuestions, refusedScript }: DraftReview) {
  return html`${
    problems.length === 0
      ? ""
      : html`<div class="problems"><strong>${refusedScript ? "The generated script could not be used, so this draft has none:" : "The generated script still has problems:"}</strong>${plainList(problems)}</div>`
  }
${
  openQuestions.length === 0
    ? ""
    : html`<h3>What the brief didn't say</h3>
<p class="field-hint">Answer these with the client, then change the definition. Until then the prospect doesn't know, or the draft made a choice.</p>
<ul>${openQuestions.map((question) => html`<li>${question}</li>`)}</ul>`
}
${refusedScript ? html`<details><summary>The script that was refused</summary><pre>${JSON.stringify(refusedScript, null, 2)}</pre></details>` : ""}`;
}

function rehearsalView(calls: RehearsedCall[]) {
  if (calls.length === 0) return "";
  return html`<h3>Quick rehearsal</h3>
<p class="field-hint">Scripted callers against this script, with no live model and no voice. A failed one is a warning. It does not stop activation.</p>
${calls.map(
  (call) => html`<details>
<summary><strong>${call.passed ? "Passed" : "Failed"}:</strong> ${call.title}. ${call.outcome}</summary>
<ol>${call.lines.map((line) => html`<li><strong>${line.who}:</strong> ${line.text}</li>`)}</ol>
</details>`,
)}`;
}

function checksView(id: string, voiceHarness: boolean, checks: MockCallChecks) {
  const { hasScript, errors, warnings, rehearsal } = checks;
  const notes = hasScript ? warnings : [];
  return html`<section>
<h2>Is this mock call ready?</h2>
${errors.length > 0 ? html`<div class="problems"><strong>Fix these before it can be activated:</strong>${plainList(errors)}</div>` : ""}
${hasScript ? "" : html`<div class="problems"><strong>No script.</strong> ${NO_SCRIPT}</div>`}
${voiceHarness ? "" : html`<div class="problems"><strong>Voice harness is off for this client on this server.</strong> Candidates get the older call, which reads out the questions in order and does not use the script. To turn it on, someone with access to the server settings adds <code>${id}</code> to <code>VOICE_HARNESS_DEFINITIONS</code> and restarts it.</div>`}
${notes.length > 0 ? html`<p><strong>Worth fixing:</strong></p>${plainList(notes)}` : ""}
${rehearsalView(rehearsal)}
</section>`;
}

export interface ScriptCallView {
  script: ScriptCall;
  on: boolean;
  check: SelfCheck | null;
}

function readingView({ concerns, missing, notes }: ScriptCall) {
  const needed = missing.filter((gap) => gap.needed);
  const helpful = missing.filter((gap) => !gap.needed);
  const gaps = (list: ScriptGap[]) =>
    html`<ul>${list.map((gap) => html`<li>${gap.what} <span class="cell-muted">${gap.why}</span></li>`)}</ul>`;
  return html`${
    needed.length > 0
      ? html`<div class="problems"><strong>The script has to say this before anyone can call:</strong>${gaps(needed)}</div>`
      : ""
  }
<h3>What the prospect pushes back on</h3>
<ul>${concerns.map(
    (concern) =>
      html`<li>${concern.line} <span class="cell-muted">${concern.need === "required" ? "Every call." : "Only sometimes."} ${concern.goodAnswer ? `Settled by: ${concern.goodAnswer}` : ""}</span></li>`,
  )}</ul>
${helpful.length > 0 ? html`<h3>What the script doesn't say</h3><p class="field-hint">The prospect stays vague about these. Add the answer to the script to change that.</p>${gaps(helpful)}` : ""}
${notes.length > 0 ? html`<h3>What it learned from its practice calls</h3><ul>${notes.map((note) => html`<li>${note}</li>`)}</ul>` : ""}`;
}

const CALLER_NAMES: Record<string, string> = {
  capable: "Capable caller",
  struggling: "Struggling caller",
  wandering: "Wandering caller",
  setup: "Setup",
};
const OUTCOMES = {
  booked: "got there",
  ended_without: "ended without it",
  still_going: "never finished",
};

function selfCheckView(check: SelfCheck | null) {
  if (!check) return html`<p>The AI has not tested this setup yet.</p>`;
  if (check.status === "running") {
    return html`<p><strong>The AI is testing its setup now</strong> with three made-up callers. Reload this page in a few minutes.</p>`;
  }
  const last = check.rounds[check.rounds.length - 1];
  return html`<p><strong>${check.ready ? "Passed." : check.status === "failed" ? "Not finished." : "Look at this before you activate it."}</strong> ${check.error ?? ""}</p>
${check.rounds.map(
  (round, at) => html`<details${at === check.rounds.length - 1 ? raw(" open") : ""}>
<summary>Round ${String(at + 1)}: ${round.calls.map((call) => `${CALLER_NAMES[call.caller]} ${OUTCOMES[call.outcome]}`).join(", ")}</summary>
${round.problems.length > 0 ? html`<p>It found:</p><ul>${round.problems.map((problem) => html`<li>${CALLER_NAMES[problem.caller] ?? problem.caller}: ${problem.what}</li>`)}</ul>` : html`<p>It found nothing to correct.</p>`}
${round.changed.length > 0 ? html`<p>It corrected:</p><ul>${round.changed.map((change) => html`<li>${change}</li>`)}</ul>` : ""}
</details>`,
)}
${(last?.calls ?? []).map(
  (call) => html`<details><summary>${CALLER_NAMES[call.caller]}: the whole call</summary>
<ol>${call.lines.map((line) => html`<li><strong>${line.who}:</strong> ${line.text}</li>`)}</ol></details>`,
)}`;
}

function scriptCallView(id: string, { script, on, check }: ScriptCallView) {
  return html`<section>
<h2>How the AI reads this script</h2>
${on ? "" : html`<div class="problems"><strong>AI calls are off for this client on this server.</strong> To turn them on, someone with access to the server settings adds <code>${id}</code> to <code>AI_CALLS</code> and restarts it.</div>`}
${readingView(script)}
<h2>Its own test calls</h2>
${selfCheckView(check)}
<h2>The script</h2>
<form method="post" action="/admin/definitions/${id}/script">
<label for="script-text">Change anything here in plain words, then save.</label>
<textarea id="script-text" name="material" rows="16" required>${script.text}</textarea>
<button type="submit">Save and let the AI set it up again</button>
</form>
</section>`;
}

export async function adminScriptReadyPage(
  demo: boolean,
  definition: InterviewDefinition,
  candidateCode: string,
): Promise<string> {
  const { id, script } = definition;
  const blocked = script?.missing.some((gap) => gap.needed);
  const body = html`<h1>${blocked ? "The script leaves something out" : "The call is set up"}</h1>
<p class="admin-sub">${id}</p>
<p>${blocked ? "Add what is missing to the script on the next page. The AI does not make it up." : "The AI is now testing it with three made-up callers and corrects its own setup. That takes a few minutes. Then you can activate it."}</p>
<div class="code-card">
<span>Candidate access code, shown once</span>
<strong>${candidateCode}</strong>
</div>
${script ? readingView(script) : ""}
<p><a class="button-link" href="/admin/definitions/${id}">Open this call</a></p>`;
  return String(await adminPage("Call set up", demo, body));
}

export async function adminDefinitionPage(
  demo: boolean,
  summary: DefinitionSummary,
  definitionJson: string,
  candidateLink: string | null,
  sessions: SessionList,
  voiceHarness: boolean,
  checks: MockCallChecks | null,
  review: DraftReview | null,
  revision: string,
  notice?: string,
  scriptCall: ScriptCallView | null = null,
): Promise<string> {
  const off = summary.status !== "active";
  const blocked = off && (checks?.errors.length ?? 0) > 0;
  const refused = off && review?.refusedScript !== undefined;
  const toggle = blocked
    ? html`<p>This can be activated once the problems above are fixed.</p>`
    : summary.source === "storage"
      ? html`<form method="post" action="/admin/definitions/${summary.id}/${summary.status === "active" ? "deactivate" : "activate"}">
${
  refused
    ? html`<p>The generated script was refused, so this draft has none. Fix the script below and save, or tick the box to go on without one.</p>
<label><input type="checkbox" name="withoutScript" value="1" required> Activate without a script</label>`
    : ""
}
<button type="submit">${summary.status === "active" ? "Deactivate" : "Activate"} definition</button>
</form>`
      : html`<p>Repo definition. It is always active and uses the shared access code.</p>`;
  const body = html`<p><a href="/admin">Back to dashboard</a></p>
<h1>${summary.clientName}</h1>
<p class="admin-sub">${summary.role} · ${summary.id}</p>
<p>${modeChip(summary.mode)} ${statusPill(summary.status)}</p>
${notice ? html`<p class="note" role="status">${notice}</p>` : ""}
<dl class="admin-dl">
<dt>Candidate link</dt><dd>${candidateLink ?? "Activate the definition, then send the link with its candidate code."}</dd>
<dt>Voice harness on this server</dt><dd>${voiceHarness ? "On" : "Off"}</dd>
</dl>
${scriptCall ? scriptCallView(summary.id, scriptCall) : checks ? checksView(summary.id, voiceHarness, checks) : ""}
${review ? reviewView(review) : ""}
${toggle}
<h2>Sessions</h2>
${sessionRows(sessions)}
<h2>Definition</h2>
<pre>${definitionJson}</pre>
${
  summary.source === "storage"
    ? html`<h2>Change this definition or its code</h2>
<form method="post" action="/admin/definitions/import">
<input type="hidden" name="id" value="${summary.id}">
<input type="hidden" name="shown" value="${revision}">
<label for="import-json">New definition JSON</label>
<textarea id="import-json" name="definition" rows="10" required>${definitionJson}</textarea>
<label for="import-code">New candidate access code</label>
<input id="import-code" name="candidateCode" autocomplete="off">
<p class="field-hint">Leave the code blank to keep the current one. A new code replaces it: the old one stops opening this call. The status stays as it is. A copy of the old definition is kept in storage. New calls use the new one at once.</p>
<button type="submit">Save changes</button>
</form>`
    : ""
}`;
  return String(await adminPage(summary.id, demo, body));
}

export async function adminIngestedPage(
  demo: boolean,
  id: string,
  candidateCode: string,
  review: DraftReview = { problems: [], openQuestions: [] },
): Promise<string> {
  const body = html`<h1>Draft created</h1>
<p class="admin-sub">${id}</p>
<p>The definition is stored as a draft. Review the questions and rubric, then activate it
before sending candidates the link.</p>
<div class="code-card">
<span>Candidate access code, shown once</span>
<strong>${candidateCode}</strong>
</div>
${reviewView(review)}
<p><a class="button-link" href="/admin/definitions/${id}">Review the draft</a></p>`;
  return String(await adminPage("Draft created", demo, body));
}
