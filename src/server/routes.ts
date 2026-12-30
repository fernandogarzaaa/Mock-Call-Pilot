import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Reviewer, ReviewerList } from "../config/reviewers.ts";
import { transcriptionOutage } from "../harness/conversation.ts";
import {
  appendAuditDurable,
  assembleUpload,
  claimFinal,
  countStart,
  discardUpload,
  enqueueScoringDurable,
  finalClaim,
  loadUpload,
  putChunkDurable,
  releaseFinal,
  sameNameKey,
  uploadMissing,
  verifyRecordingMedia,
} from "../harness/durable.ts";
import { completionGate, harnessEnabled, parseManifest } from "../harness/gate.ts";
import { estimateManifestCost, summarizeManifest } from "../harness/metrics.ts";
import { validateFeedback } from "../harness/patterns.ts";
import { rehearse } from "../harness/rehearse.ts";
import {
  signReviewerGrant,
  validateManifestEvents,
  verifyReviewerGrant,
} from "../harness/reliability.ts";
import { lintDefinition } from "../harness/router.ts";

import type { InterviewDefinition } from "../interviewer/definition.ts";
import { definitionLines, definitionRevision, parseDefinition } from "../interviewer/definition.ts";
import type { Interviewer } from "../interviewer/engine.ts";
import { FakeInterviewer, freshInterviewState, interviewTurnStep } from "../interviewer/engine.ts";
import type { DefinitionGenerator, GeneratedDraft } from "../interviewer/generate.ts";
import {
  GenerationUnavailable,
  generateDefinition,
  type IngestInput,
  slugify,
  UnavailableGenerator,
} from "../interviewer/generate.ts";
import {
  MAX_SILENCES,
  nextCutIn,
  recordCutIn,
  replyText,
  scriptedLines,
  silenceLines,
  silentStep,
  withoutUnplayedSilence,
} from "../interviewer/interject.ts";
import { CALL_RULES, mustRedo, needsPerson, usesUpFinal } from "../interviewer/rules.ts";
import type { HumanOverride, ScoreCard, Scorer } from "../interviewer/score.ts";
import { UnavailableScorer } from "../interviewer/score.ts";
import type { ResolvedDefinition } from "../interviewer/store.ts";
import { DefinitionRegistry, DefinitionStore } from "../interviewer/store.ts";
import { limitPassed, turnStep } from "../script/machine.ts";
import type { AskAi } from "../scriptcall/ai.ts";
import { prospectOutage, scriptTurn, startScriptCall } from "../scriptcall/turn.ts";
import { LEAD_MIN_CHARS, speechChunks, splitSpeechText } from "../tts/chunk.ts";
import { callLines, warmVoice } from "../tts/warm.ts";
import type {
  BuildStamp,
  CallTurn,
  EndReason,
  LinePicker,
  RecordingCheck,
  ResolvedConfig,
  SessionState,
  Storage,
  Synthesizer,
  Transcriber,
  Transcript,
  TurnInput,
  TurnManifestEntry,
  VoiceChoice,
  VoiceOutcome,
} from "../types/index.ts";
import {
  ConfigError,
  PreconditionFailed,
  SynthesizeError,
  TranscribeError,
} from "../types/index.ts";
import {
  endAdminSession,
  hasAdminSession,
  rememberedGrant,
  rememberGrant,
  reviewerSession,
  type Staff,
  sameOrigin,
  startAdminSession,
  startReviewerSession,
} from "./access.ts";
import { clientCall, clientTranscript } from "./client.ts";
import { type CallStatus, callGlance, callStatus, unscoredReason } from "./glance.ts";
import { HeadStarts } from "./headStarts.ts";
import { clientIp, RequestLimits } from "./limits.ts";
import { LINE_GAP_MS, LineWatch } from "./line.ts";
import {
  asSession,
  freshPractice,
  openingTurn,
  parsePracticeState,
  toPractice,
} from "./practice.ts";
import { RecentCalls } from "./recentCalls.ts";
import { type PreparedScript, ScriptSetup } from "./scriptSetup.ts";
import {
  Maintenance,
  PILOT_SCOPE,
  ScoringWorker,
  SessionDefinitions,
  scopeOf,
  scoreCardKey,
  shouldScore,
  stateKey,
} from "./services.ts";
import type { DefinitionSummary, MockCallChecks, SessionList } from "./views.ts";
import {
  adminDashboardPage,
  adminDefinitionPage,
  adminIngestedPage,
  adminLoginPage,
  adminNewPage,
  adminScriptReadyPage,
  callShell,
  clientPage,
  INLINE_SCRIPT_HASHES,
  messagePage,
  recordingPage,
  reviewerDashboardPage,
} from "./views.ts";

export interface AppDeps {
  config: ResolvedConfig;
  storage: Storage;
  transcriber: Transcriber;
  synthesizer: Synthesizer;
  picker: LinePicker;
  speechSecret: string;
  now: () => Date;
  /** Client interview definitions by id. Empty runs the mock call only. */
  definitions?: Map<string, InterviewDefinition>;
  voiceHarnessDefinitions?: string;
  ai?: AskAi;
  aiCalls?: string;
  interviewer?: Interviewer;
  scorer?: Scorer;
  /** Gates ingestion, activation and the dashboard. Unset disables admin routes. */
  adminCode?: string;
  generator?: DefinitionGenerator;
  reviewerSecret?: string;
  reviewers?: ReviewerList;
  requireRecordingAuth?: boolean;
  practiceTurnsPerDay?: number;
  readinessProblems?: string[];
  build?: BuildStamp;
  onServices?: (services: { maintenance: Maintenance; worker: ScoringWorker }) => void;
}

/** The two extra methods FsStorage offers for serving its own signed URLs. */
interface FileStore {
  verify(key: string, exp: string, sig: string): boolean;
  read(key: string): Promise<{ bytes: Uint8Array; mime: string } | null>;
}

const SAVED_NOTICES: Record<string, string> = {
  "new-code":
    "Saved with a new candidate code. The old code no longer opens this call, so send candidates the new one. Final calls already under way carry on. Practice calls have to start again with the new code.",
  "same-code": "Saved. The candidate code is the same as before.",
  script:
    "The new script is saved and switched off while the AI tests it with practice callers. Activate it again when that is done.",
  active: "Activated. Candidates with the code can open the link now.",
};

type Viewer = Staff | { role: "guest"; name: string } | { role: "anyone" };
type TurnTiming = { sttMs: number; replyMs: number } & Pick<
  NonNullable<TurnManifestEntry["latency"]>,
  "headStartMs" | "firstWordsMs" | "saveMs" | "voiceWaitMs" | "serverMs"
>;

interface HeardTurn {
  input: TurnInput;
  step: { state: SessionState; displayText: string; ended: boolean };
  timing: TurnTiming;
  clip: Promise<Clip | null>;
}

interface Clip {
  audio: string;
  mime: string;
  chunks: number;
}

interface TurnResult {
  text: string;
  ended: boolean;
  stopped?: "transcription_failed" | "prospect_unavailable";
  /** Interview question position after this turn, for the progress bar. Interviewer only. */
  progress?: { question: number; total: number };
  endReason?: EndReason;
  /** Authorizes /api/speech to speak this text when it is generated, not a script line. */
  speechToken?: string;
  /** Voice harness: prospect sentences for pipelined TTS queue. */
  timing?: TurnTiming;
  cutIn?: { text: string; token: string } | null;
  voice?: Clip;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const MEGABYTE = 1024 * 1024;
const TURN_BODY_LIMIT = 2 * MEGABYTE;
const END_BODY_LIMIT = 25 * MEGABYTE;
const SPEECH_BODY_LIMIT = 4 * 1024;
const ADMIN_BODY_LIMIT = 256 * 1024;
const MAX_MATERIAL_LENGTH = 100_000;
const SESSION_LIST_CAP = 200;
const HEAD_START_ID = /^[\w-]{8,64}$/;
const headStartId = (given: unknown): string | null =>
  typeof given === "string" && HEAD_START_ID.test(given) ? given : null;
const VOICE_WAIT_MS = 1500;
const LIST_READS_AT_ONCE = 24;
const MAX_UPLOAD_CHUNKS = 100;
const CHUNK_BODY_LIMIT = 512 * 1024;
const SCORE_WAIT_MS = 1500;
const CALL_PATH = /^\/r\/[A-Za-z0-9_-]{22}$/;
const callPath = (given: unknown): string | null =>
  typeof given === "string" && CALL_PATH.test(given) ? given : null;
const GRANT_TENANT = "rhino";
const GRANT_REVISION = "r1";
const AUDIO_URL_TTL_SEC = 3600;
const MAX_NAME_LENGTH = 80;
const AUDIO_EXTENSIONS = new Map([
  ["audio/mp4", "mp4"],
  ["audio/webm", "webm"],
  ["audio/ogg", "ogg"],
]);

/** Question position for the candidate progress bar. Undefined outside interviewer mode. */
function interviewProgress(
  def: InterviewDefinition | undefined,
  state: SessionState,
): { question: number; total: number } | undefined {
  if (def?.mode !== "interviewer" || !state.interview) return undefined;
  const total = def.questions.length;
  return { question: Math.min(state.interview.questionIndex + 1, total), total };
}

const transcriptKey = (id: string) => `sessions/${id}/transcript.json`;

function codeMatches(expected: string, given: unknown): boolean {
  if (typeof given !== "string" || expected === "") return false;
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(given).digest();
  return timingSafeEqual(a, b);
}

/** Links follow the scheme the client used; Cloud Run reports it in X-Forwarded-Proto. */
function publicOrigin(c: Context): string {
  const url = new URL(c.req.url);
  const forwarded = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const scheme = forwarded === "https" || forwarded === "http" ? forwarded : url.protocol;
  return `${scheme.replace(":", "")}://${url.host}`;
}

const recordingUrl = (c: Context, id: string): string => `${publicOrigin(c)}/r/${id}`;

/** The MIME type without parameters, so "audio/webm;codecs=opus" becomes "audio/webm". */
function baseMime(mime: string): string {
  return (mime.split(";")[0] ?? "").trim().toLowerCase();
}

function voiceOf(value: unknown): VoiceChoice | null {
  return value === "male" || value === "female" ? value : null;
}

function nonNegativeNumber(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d+(\.\d+)?$/.test(value)) return null;
  return Number(value);
}

function turnIndexOf(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const index = Number(value);
  return Number.isSafeInteger(index) ? index : null;
}

const inTime = <T>(work: Promise<T>, ms: number): Promise<T | null> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

async function inParallel<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  const queue = items.entries();
  const lane = async () => {
    for (const [index, item] of queue) results[index] = await work(item);
  };
  await Promise.all(Array.from({ length: LIST_READS_AT_ONCE }, lane));
  return results;
}

async function readForm(c: Context): Promise<Record<string, unknown>> {
  try {
    return await c.req.parseBody();
  } catch (error) {
    // A malformed body is the client's mistake; anything else, such as the size limit, is not.
    if (error instanceof TypeError) return {};
    throw error;
  }
}

async function audioBytes(
  form: Record<string, unknown>,
  field = "audio",
): Promise<Uint8Array | null> {
  const file = form[field];
  if (!(file instanceof File)) return null;
  return new Uint8Array(await file.arrayBuffer());
}

function recordLastWords(
  state: SessionState,
  index: number,
  clientMs: number,
  input: TurnInput,
): { state: SessionState; displayText: string; ended: boolean } {
  const candidateText = "text" in input ? input.text : "";
  const turn: CallTurn = { index, clientMs, candidateText, prospect: { lineId: null, text: "" } };
  if (candidateText === "") {
    turn.fallbackCause = "text" in input ? "empty" : input.sttError;
  }
  return { state: { ...state, turns: [...state.turns, turn] }, displayText: "", ended: true };
}

function turnTimer(): (heardAt: number) => { sttMs: number; replyMs: number } {
  const startedAt = Date.now();
  return (heardAt) => ({ sttMs: heardAt - startedAt, replyMs: Date.now() - heardAt });
}

async function transcribe(t: Transcriber, audio: Uint8Array, mime: string): Promise<TurnInput> {
  try {
    return { text: await t.transcribe(audio, mime) };
  } catch (error) {
    const known = error instanceof TranscribeError;
    const detail = known ? error.detail : String(error);
    console.warn(JSON.stringify({ event: "stt_failed", detail }));
    return { sttError: known ? error.kind : "stt_error" };
  }
}

/** What an already-stored turn answered, for a resent turn. Must match what the first
 *  answer carried: the speech token for generated text, and ended/endReason when this
 *  turn ended the call, script line or generated. Dropping either leaves the resent
 *  line voiceless or the call hanging after the final confirmation. */
function storedResult(
  config: ResolvedConfig,
  turn: CallTurn,
  state: SessionState | undefined,
  speechSecret: string,
  definitions: Map<string, InterviewDefinition>,
  def: InterviewDefinition | null,
): TurnResult {
  const text = replyText(def, turn);
  const isLast = state !== undefined && turn.index === state.turns.length - 1;
  let result: TurnResult;
  if (isLast && state.endReason !== undefined) {
    result = { text, ended: true, endReason: state.endReason };
  } else {
    const line = config.script.lines.find((candidate) => candidate.id === turn.prospect.lineId);
    result =
      line?.endsCall === undefined
        ? { text, ended: false }
        : { text, ended: true, endReason: line.endsCall };
  }
  if (result.text !== "" && !isScriptText(config, result.text, definitions)) {
    result.speechToken = speechToken(speechSecret, result.text);
  }
  return result;
}

/** Voice outcomes the page reports at upload, checked field by field and capped.
 *  Anything malformed is dropped, never stored as-is. */
function parseVoiceOutcomes(raw: unknown): VoiceOutcome[] {
  if (typeof raw !== "string" || raw.length > 64 * 1024) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const outcomes: VoiceOutcome[] = [];
  for (const entry of parsed.slice(0, 500)) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    if (!Number.isInteger(e.turnIndex) || (e.turnIndex as number) < 0) continue;
    if (e.status !== "played" && e.status !== "failed" && e.status !== "interrupted") continue;
    const outcome: VoiceOutcome = {
      turnIndex: e.turnIndex as number,
      status: e.status,
      chunks: Number.isInteger(e.chunks) && (e.chunks as number) > 0 ? (e.chunks as number) : 1,
    };
    if (typeof e.fetchMs === "number" && Number.isFinite(e.fetchMs) && e.fetchMs >= 0) {
      outcome.fetchMs = Math.round(e.fetchMs);
    }
    if (typeof e.playMs === "number" && Number.isFinite(e.playMs) && e.playMs >= 0) {
      outcome.playMs = Math.round(e.playMs);
    }
    if (typeof e.reason === "string" && e.reason.length <= 40) outcome.reason = e.reason;
    outcomes.push(outcome);
  }
  return outcomes;
}

function parseTrackCheck(raw: unknown): RecordingCheck {
  if (typeof raw !== "string" || raw.length > 16 * 1024) return { decodedBy: "none" };
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    if (value?.decoded !== true || typeof value.durationMs !== "number") {
      return { decodedBy: "none" };
    }
    const turns = (list: unknown): number[] =>
      (Array.isArray(list) ? list.slice(0, 500) : []).filter(Number.isInteger);
    return {
      decodedBy: "browser",
      durationMs: Math.max(0, Math.round(value.durationMs)),
      silentTurns: turns(value.silentTurns),
      missingProspectTurns: turns(value.missingProspectTurns),
      silentCandidateTurns: turns(value.silentCandidateTurns),
    };
  } catch {
    return { decodedBy: "none" };
  }
}

function decideEndReason(
  state: SessionState,
  claimed: unknown,
  maxCallMinutes: number,
  now: Date,
): EndReason | null {
  if (state.endReason !== undefined) return state.endReason;
  if (limitPassed(state, maxCallMinutes, now)) return "limit_reached";
  return claimed === "candidate_ended" ||
    claimed === "limit_reached" ||
    claimed === "interview_complete"
    ? claimed
    : null;
}

function lineOf(
  state: SessionState,
  claimed: unknown,
  server: { seen: boolean; quietMs: number },
): Pick<SessionState, "line" | "lineQuietMs"> {
  if (claimed !== "held" && claimed !== "dropped" && claimed !== "gap") return {};
  if (claimed === "held" || state.endReason !== undefined) return { line: "held" };
  if (claimed === "gap") {
    return server.quietMs >= LINE_GAP_MS
      ? { line: "unconfirmed", lineQuietMs: server.quietMs }
      : { line: "held" };
  }
  return server.seen
    ? { line: "dropped", lineQuietMs: server.quietMs }
    : { line: "unconfirmed", lineQuietMs: server.quietMs };
}

function parseRange(header: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (match[1] === "" && match[2] === "")) return null;
  let start = Number(match[1]);
  let end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (match[1] === "") {
    start = Math.max(size - Number(match[2]), 0);
    end = size - 1;
  }
  return start <= end && start < size ? { start, end } : null;
}

function isFileStore(storage: Storage): storage is Storage & FileStore {
  return "verify" in storage && "read" in storage;
}

/** The voice only ever speaks approved text: a script line, an objection's prospect line,
 *  the fallback, or a line from a client interview definition. Generated text needs a token. */
function isScriptText(
  config: ResolvedConfig,
  text: string,
  definitions: Map<string, InterviewDefinition>,
): boolean {
  if (text === "") return false;
  if (config.script.fallbackLine.text === text) return true;
  if (config.script.lines.some((line) => line.text === text)) return true;
  if (config.script.objections.some((objection) => objection.prospectLine === text)) return true;
  for (const def of definitions.values()) {
    if (definitionLines(def).includes(text)) return true;
    const first = def.questions[0];
    if (first && text === `${def.opening} ${first.text}`) return true;
  }
  return false;
}

/** Short token authorizing /api/speech to speak a generated line. The page gets it from
 *  the turn response; a caller cannot mint one without the server secret. */
function speechToken(secret: string, text: string): string {
  return createHash("sha256").update(`${secret}:${text}`).digest("hex").slice(0, 16);
}

function speechTokenMatches(secret: string, text: string, token: unknown): boolean {
  if (typeof token !== "string" || token === "") return false;
  const expected = speechToken(secret, text);
  if (token.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}

export function registerRoutes(app: Hono, deps: AppDeps): void {
  const { config, storage, transcriber, synthesizer, picker, speechSecret, now } = deps;
  const repoDefinitions = deps.definitions ?? new Map<string, InterviewDefinition>();
  const store = new DefinitionStore(storage, now);
  const registry = new DefinitionRegistry(repoDefinitions, store);
  const scripts =
    deps.ai && deps.aiCalls?.trim()
      ? new ScriptSetup(deps.ai, storage, store, (record) => registry.edited(record), now)
      : null;
  const interviewer = deps.interviewer ?? new FakeInterviewer();
  const scorer = deps.scorer ?? new UnavailableScorer();
  const generator = deps.generator ?? new UnavailableGenerator();
  const adminCode = deps.adminCode ?? "";
  const reviewers: Reviewer[] = deps.reviewers?.reviewers ?? [];
  const reviewerSecret = () => deps.reviewerSecret ?? process.env.REVIEWER_GRANT_SECRET ?? "";
  const recordingAuth = deps.requireRecordingAuth ?? config.mode === "live";
  const nowMs = () => now().getTime();
  const limits = new RequestLimits(deps.practiceTurnsPerDay);
  const definitions = new SessionDefinitions(storage, registry);
  const worker = new ScoringWorker(storage, definitions, scorer, nowMs);
  const maintenance = new Maintenance(storage, worker, config.retentionDays ?? 90, nowMs);
  deps.onServices?.({ maintenance, worker });
  const harnessFor = (state: SessionState): boolean =>
    state.interview
      ? (state.interview.harnessEnabled ??
        harnessEnabled(deps.voiceHarnessDefinitions, state.interview.definitionId))
      : (state.harness ?? harnessEnabled(deps.voiceHarnessDefinitions, undefined));
  const aiCall = (def: InterviewDefinition): boolean =>
    Boolean(deps.ai && def.script && harnessEnabled(deps.aiCalls, def.id));
  const voiceHarnessOn = (def: InterviewDefinition): boolean =>
    aiCall(def) || harnessEnabled(deps.voiceHarnessDefinitions, def.id);
  const freshCall = (def: InterviewDefinition, id: string, name: string): SessionState =>
    aiCall(def)
      ? startScriptCall(freshInterviewState(def, id, name, now()))
      : freshInterviewState(
          def,
          id,
          name,
          now(),
          harnessEnabled(deps.voiceHarnessDefinitions, def.id),
        );
  const definitionTurn = (
    def: InterviewDefinition,
    state: SessionState,
    input: TurnInput,
    clientMs: number,
    practice: boolean,
    talker = interviewer,
  ) =>
    deps.ai && def.script && state.interview?.scriptCall
      ? scriptTurn(deps.ai, def, def.script, state, input, clientMs)
      : interviewTurnStep(def, state, input, clientMs, talker, harnessFor(state), practice);
  const speakingEarly = (
    def: InterviewDefinition,
    voice: unknown,
    onFirstWords: () => void,
  ): Interviewer => {
    if (interviewer instanceof FakeInterviewer) return interviewer;
    return {
      next: (input, onSpoken) => {
        let started = false;
        let begun = false;
        return interviewer.next(input, (soFar, done) => {
          if (!begun && soFar) onFirstWords();
          begun ||= soFar !== "";
          onSpoken?.(soFar, done);
          if (started) return;
          const [first = "", ...later] = harnessChunks(soFar, def);
          if (first.length < LEAD_MIN_CHARS || !(done || later.length > 0)) return;
          started = true;
          startSpeaking(soFar, def, voice);
        });
      },
    };
  };
  const headStarts = new HeadStarts<HeardTurn>();
  const recentCalls = new RecentCalls<SessionState>();
  const hearTurn = async (
    def: InterviewDefinition,
    state: SessionState,
    turn: { audio: Uint8Array; mime: string; clientMs: number; voice: unknown; practice: boolean },
  ): Promise<HeardTurn> => {
    const timing = turnTimer();
    const input = await transcribe(transcriber, turn.audio, turn.mime);
    const heardAt = Date.now();
    let firstWords = {};
    const talker = speakingEarly(def, turn.voice, () => {
      firstWords = { firstWordsMs: Date.now() - heardAt };
    });
    const step = await definitionTurn(def, state, input, turn.clientMs, turn.practice, talker);
    const clip = startSpeaking(step.displayText, def, turn.voice);
    return { input, step, timing: { ...timing(heardAt), ...firstWords }, clip };
  };
  const headStartFor = async (
    turn: string,
    id: unknown,
    index: number,
    clientMs: number,
  ): Promise<HeardTurn | null> => {
    const early = await headStarts.take(turn, id);
    if (!early) return null;
    const { input, step, timing, clip } = early.made;
    const missed = "text" in input ? input.text.trim() === "" : input.sttError !== "stt_timeout";
    if (missed) return null;
    const turns = step.state.turns.map((entry) =>
      entry.index === index ? { ...entry, clientMs } : entry,
    );
    return {
      input,
      step: { ...step, state: { ...step.state, turns } },
      timing: { ...timing, headStartMs: early.aheadMs },
      clip,
    };
  };
  const silentTurn = async (def: InterviewDefinition, state: SessionState, clientMs: number) => {
    if (!(deps.ai && def.script && state.interview?.scriptCall)) {
      return silentStep(def, state, clientMs);
    }
    const quiet = state.turns.slice(-MAX_SILENCES).filter((turn) => turn.silent).length;
    if (state.endReason !== undefined || quiet === MAX_SILENCES) return null;
    return scriptTurn(deps.ai, def, def.script, state, { silence: true }, clientMs);
  };
  const harnessChunks = (text: string, def: InterviewDefinition | null | undefined): string[] =>
    speechChunks(text, def ? scriptedLines(def) : []);
  const startSpeaking = (
    text: string,
    def: InterviewDefinition | null | undefined,
    given: unknown,
  ): Promise<Clip | null> => {
    const voice = voiceOf(given);
    const [first, ...later] = harnessChunks(text, def);
    if (!voice || !first) return Promise.resolve(null);
    return synthesizer.synthesize(first, voice).then(
      ({ audio, mime }) => ({
        audio: Buffer.from(audio).toString("base64"),
        mime,
        chunks: later.length + 1,
      }),
      () => null,
    );
  };
  const withVoice = async <T extends TurnResult>(
    result: T,
    clip: Promise<Clip | null>,
    arrivedAt: number,
  ): Promise<T> => {
    const readyAt = Date.now();
    const voice = await inTime(clip, VOICE_WAIT_MS);
    const now = Date.now();
    return {
      ...result,
      ...(voice ? { voice } : {}),
      ...(result.timing
        ? {
            timing: { ...result.timing, voiceWaitMs: now - readyAt, serverMs: now - arrivedAt },
          }
        : {}),
    };
  };
  const cutInOffer = (def: InterviewDefinition | null | undefined, state: SessionState) => {
    if (!(def?.harness || (def?.script && state.interview?.scriptCall)) || !harnessFor(state)) {
      return {};
    }
    const text = nextCutIn(def, state);
    return { cutIn: text === null ? null : { text, token: speechToken(speechSecret, text) } };
  };
  const startOffers = (def: InterviewDefinition, state: SessionState) => ({
    ...cutInOffer(def, state),
    ...(harnessFor(state) && (state.interview?.scriptCall || silenceLines(def).length > 0)
      ? { silence: true }
      : {}),
  });
  const quietResult = async (
    { state, displayText }: { state: SessionState; displayText: string },
    def: InterviewDefinition | undefined,
  ) => ({
    text: displayText,
    ended: state.endReason !== undefined,
    ...(state.endReason ? { endReason: state.endReason } : {}),
    ...(prospectOutage(state) ? { stopped: "prospect_unavailable" as const } : {}),
    ...(isScriptText(config, displayText, await activeDefs())
      ? {}
      : { speechToken: speechToken(speechSecret, displayText) }),
    ...cutInOffer(def, state),
  });
  const usedCutIn = (
    def: InterviewDefinition | null | undefined,
    state: SessionState,
    given: unknown,
  ): string | null =>
    given && given === cutInOffer(def, state).cutIn?.text ? String(given) : null;
  const warmCall = (def: InterviewDefinition, given: unknown): void => {
    const voice = voiceOf(given);
    if (voice && voiceHarnessOn(def)) {
      void warmVoice(synthesizer, callLines(def), [voice]);
    }
  };
  const signPractice = (state: unknown) =>
    ({
      ...(state as Record<string, unknown>),
      _sig: createHmac("sha256", speechSecret).update(JSON.stringify(state)).digest("hex"),
    }) as never;
  const practiceSigOk = (raw: unknown): boolean => {
    try {
      const v = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (!v || typeof v !== "object") return false;
      const { _sig, ...rest } = v as Record<string, unknown>;
      if (typeof _sig !== "string") return false;
      const exp = createHmac("sha256", speechSecret).update(JSON.stringify(rest)).digest("hex");
      return _sig.length === exp.length && timingSafeEqual(Buffer.from(_sig), Buffer.from(exp));
    } catch {
      return false;
    }
  };

  /** Repo definitions answer to the shared code; stored ones to their own code only. */
  const codeOpens = (resolved: ResolvedDefinition, given: unknown): boolean =>
    resolved.accessCodeHash
      ? registry.codeOpens(resolved.accessCodeHash, given)
      : codeMatches(config.accessCode, given);
  const adminOk = (given: unknown): boolean => adminCode !== "" && codeMatches(adminCode, given);
  const activeDefs = async (): Promise<Map<string, InterviewDefinition>> =>
    new Map(
      [...(await registry.active()).values()].map((resolved) => [
        resolved.definition.id,
        resolved.definition,
      ]),
    );
  const demo = config.mode === "demo";
  const tooLarge = (c: Context) => c.json({ error: "too_large" }, 413);
  const turnLimit = bodyLimit({ maxSize: TURN_BODY_LIMIT, onError: tooLarge });
  const endLimit = bodyLimit({ maxSize: END_BODY_LIMIT, onError: tooLarge });
  const speechLimit = bodyLimit({ maxSize: SPEECH_BODY_LIMIT, onError: tooLarge });
  const chunkLimit = bodyLimit({ maxSize: CHUNK_BODY_LIMIT, onError: tooLarge });
  const adminLimit = bodyLimit({ maxSize: ADMIN_BODY_LIMIT, onError: tooLarge });

  const mediaSources = ["'self'", "blob:", ...(storage.mediaOrigin ? [storage.mediaOrigin] : [])];
  const contentPolicy = [
    "default-src 'self'",
    `script-src 'self' ${INLINE_SCRIPT_HASHES.join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    `media-src ${mediaSources.join(" ")}`,
    "connect-src 'self'",
    "img-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
  app.use("*", async (c, next) => {
    await next();
    c.header("content-security-policy", contentPolicy);
    c.header("strict-transport-security", "max-age=31536000; includeSubDomains");
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
    c.header("permissions-policy", "camera=(), geolocation=(), microphone=(self)");
    c.header("cache-control", "no-store");
  });
  app.get("/healthz", (c) => c.text("ok"));
  app.use("/api/*", async (c, next) => {
    if (!limits.allow(clientIp(c), c.req.path, Date.now())) {
      return c.json({ error: "rate_limited" }, 429, { "retry-after": "60" });
    }
    await next();
  });
  const locked = (c: Context): boolean => limits.codeLocked(clientIp(c), Date.now());
  const refuseCode = (c: Context) => {
    limits.wrongCode(clientIp(c), Date.now());
    return c.json({ error: "bad_code" }, 403);
  };
  const lockedOut = (c: Context) =>
    c.json({ error: "too_many_attempts" }, 429, { "retry-after": "600" });
  for (const path of ["/api/sessions", "/api/practice"]) {
    app.use(path, async (c, next) => {
      if (locked(c)) return lockedOut(c);
      await next();
    });
  }
  const liveCall = async (id: unknown): Promise<SessionState | null> => {
    if (typeof id !== "string" || !ID_PATTERN.test(id)) return null;
    return (await storage.getJson<SessionState>(stateKey(id)))?.value ?? null;
  };
  const codeOpensCall = async (state: SessionState, given: unknown): Promise<boolean> => {
    if (state.accessCodeHash && registry.codeOpens(state.accessCodeHash, given)) return true;
    if (codeMatches(config.accessCode, given) || (await registry.codeOpensAny(given))) return true;
    const own = state.interview ? await store.get(state.interview.definitionId) : null;
    return own ? registry.codeOpens(own.accessCodeHash, given) : false;
  };
  // Cloud Run keeps some paths that end in z for itself, so the same answer is on /ready too.
  app.on("GET", ["/readyz", "/ready"], (c) => {
    const problems = deps.readinessProblems ?? [];
    return problems.length > 0
      ? c.json({ ready: false, problems }, 503)
      : c.json({
          ready: true,
          maintenance: maintenance.last?.at ?? null,
          ...(maintenance.lastError ? { maintenanceFailing: true } : {}),
        });
  });

  app.get("/call", async (c) => {
    if (locked(c)) {
      return c.html(
        await messagePage("Too many tries", "Wait ten minutes, then try again.", demo),
        429,
      );
    }
    const definitionId = c.req.query("definition");
    if (definitionId !== undefined) {
      const resolved = await registry.get(definitionId);
      if (!resolved) {
        return c.html(
          await messagePage("Interview not found", "Check the interview link.", demo),
          404,
        );
      }
      if (!codeOpens(resolved, c.req.query("code"))) {
        limits.wrongCode(clientIp(c), Date.now());
        return c.html(await messagePage("Access code needed", "Check the call link.", demo), 403);
      }
      const def = resolved.definition;
      return c.html(
        await callShell({
          mode: config.mode,
          kind: def.mode,
          definitionId: def.id,
          title: def.candidate.title,
          clientName: def.client.name,
          role: def.role,
          interviewerName: def.interviewer.name,
          interviewerTone: def.interviewer.tone,
          questionCount: def.mode === "interviewer" ? def.questions.length : undefined,
          clientDetails: def.candidate.clientDetails,
          taskInstructions: def.candidate.instructions,
          noticeText: def.candidate.recordingNotice,
          maxCallMinutes: def.maxCallMinutes,
          maxCallMinutesIsDemo: false,
          voiceHarness: voiceHarnessOn(def),
        }),
      );
    }
    if (!codeMatches(config.accessCode, c.req.query("code"))) {
      limits.wrongCode(clientIp(c), Date.now());
      return c.html(await messagePage("Access code needed", "Check the call link.", demo), 403);
    }
    return c.html(
      await callShell({
        mode: config.mode,
        kind: "mock-call",
        interviewerName: config.script.persona.firstName ?? "John",
        clientDetails: config.clientDetails,
        taskInstructions: config.taskInstructions,
        noticeText: config.noticeText,
        maxCallMinutes: config.maxCallMinutes,
        maxCallMinutesIsDemo: config.maxCallMinutesIsDemo,
        voiceHarness: harnessEnabled(deps.voiceHarnessDefinitions, undefined),
      }),
    );
  });

  const stampStart = async (scope: string, name: string, id: string) => ({
    attempt: await countStart(storage, scope, name, id, nowMs()),
    ...(deps.build ? { build: deps.build } : {}),
  });
  app.post("/api/sessions", async (c) => {
    let body: unknown = null;
    try {
      body = await c.req.json();
    } catch {
      // Treated like a body with no fields.
    }
    const fields: Record<string, unknown> = {};
    if (typeof body === "object" && body !== null) Object.assign(fields, body);
    const name = typeof fields.name === "string" ? fields.name.trim() : "";
    const badName = name === "" || [...name].length > MAX_NAME_LENGTH;

    const id = randomBytes(16).toString("base64url");
    if (fields.definitionId !== undefined) {
      const resolved =
        typeof fields.definitionId === "string" ? await registry.get(fields.definitionId) : null;
      if (!resolved) return c.json({ error: "bad_definition" }, 422);
      if (!codeOpens(resolved, fields.code)) return refuseCode(c);
      if (badName) return c.json({ error: "bad_name" }, 422);
      const def = resolved.definition;
      if (CALL_RULES.oneFinal && (await finalClaim(storage, def.id, name))) {
        return c.json({ error: "final_already_completed" }, 409);
      }
      const state = freshCall(def, id, name);
      if (resolved.accessCodeHash) state.accessCodeHash = resolved.accessCodeHash;
      if (harnessFor(state)) Object.assign(state, await stampStart(def.id, name, id));
      recentCalls.keep(id, state, await storage.putJson(stateKey(id), state, "0"));
      await definitions.pin(id, def);
      warmCall(def, fields.voice);
      return c.json(
        {
          id,
          maxCallMinutes: def.maxCallMinutes,
          openingText: state.turns[0]?.prospect.text ?? null,
          progress: interviewProgress(def, state),
          ...startOffers(def, state),
        },
        201,
      );
    }
    if (!codeMatches(config.accessCode, fields.code)) return refuseCode(c);
    if (badName) return c.json({ error: "bad_name" }, 422);
    const opening = openingTurn(config.script);
    const harness = harnessEnabled(deps.voiceHarnessDefinitions, undefined);
    if (harness && CALL_RULES.oneFinal && (await finalClaim(storage, PILOT_SCOPE, name))) {
      return c.json({ error: "final_already_completed" }, 409);
    }
    const state: SessionState = {
      id,
      name,
      stage: config.script.stages[0] ?? "d1_attention",
      usedObjections: [],
      turns: opening ? [opening] : [],
      startedAt: now().toISOString(),
      ...(harness ? { harness: true } : {}),
    };
    if (harness) Object.assign(state, await stampStart(PILOT_SCOPE, name, id));
    recentCalls.keep(id, state, await storage.putJson(stateKey(id), state, "0"));
    return c.json(
      { id, maxCallMinutes: config.maxCallMinutes, openingText: opening?.prospect.text ?? null },
      201,
    );
  });

  // Practice: same script, picker and limit as a real call, but nothing is ever stored.
  app.post("/api/practice", async (c) => {
    let body: unknown = null;
    try {
      body = await c.req.json();
    } catch {
      // Treated like a body with no fields.
    }
    const given =
      typeof body === "object" && body !== null
        ? (body as { code?: unknown; definitionId?: unknown; voice?: unknown })
        : {};
    if (given.definitionId !== undefined) {
      const resolved =
        typeof given.definitionId === "string" ? await registry.get(given.definitionId) : null;
      if (!resolved) return c.json({ error: "bad_definition" }, 422);
      if (!codeOpens(resolved, given.code)) return refuseCode(c);
      const def = resolved.definition;
      const state = toPractice(freshCall(def, "practice", "practice"));
      warmCall(def, given.voice);
      return c.json(
        {
          state: signPractice(state),
          maxCallMinutes: def.maxCallMinutes,
          openingText: state.turns[0]?.prospect.text ?? null,
          progress: interviewProgress(def, asSession(state)),
          ...startOffers(def, asSession(state)),
        },
        201,
      );
    }
    if (!codeMatches(config.accessCode, given.code)) return refuseCode(c);
    const state = freshPractice(config.script, now());
    return c.json(
      {
        state: signPractice(state),
        maxCallMinutes: config.maxCallMinutes,
        openingText: state.turns[0]?.prospect.text ?? null,
      },
      201,
    );
  });

  const practiceTurn = (ahead: boolean) => async (c: Context) => {
    const arrivedAt = Date.now();
    const form = await readForm(c);
    const audio = await audioBytes(form);
    const clientMs = nonNegativeNumber(form.clientMs);
    const practice = practiceSigOk(form.state)
      ? parsePracticeState(form.state, config.script)
      : null;
    const silent = form.silent === "1";
    if ((audio === null && !silent) || clientMs === null || practice === null) {
      return c.json({ error: "bad_request" }, 422);
    }
    if (practice.endReason !== undefined) return c.json({ error: "ended" }, 409);
    if (ahead && !limits.allowPracticeHeadStart(Date.now())) return c.body(null, 204);
    if (!ahead && !limits.allowPracticeTurn(Date.now())) {
      return c.json({ error: "practice_paused" }, 429, { "retry-after": "3600" });
    }
    const mime = typeof form.mime === "string" && form.mime !== "" ? form.mime : "audio/webm";

    const state = asSession(practice);
    const at = now();
    const resolved = practice.interview
      ? await registry.get(practice.interview.definitionId)
      : null;
    if (practice.interview && !resolved) return c.json({ error: "bad_definition" }, 422);
    const codeOk = resolved
      ? codeOpens(resolved, form.code)
      : codeMatches(config.accessCode, form.code);
    if (!codeOk) return refuseCode(c);
    const maxMinutes = resolved ? resolved.definition.maxCallMinutes : config.maxCallMinutes;
    if (ahead && (audio === null || silent)) return c.body(null, 204);
    if (audio === null || silent) {
      const def = resolved?.definition;
      const open = def && harnessFor(state) && !limitPassed(state, maxMinutes, at);
      const quiet = open ? await silentTurn(def, state, clientMs) : null;
      if (!quiet) return c.json({ error: "quiet" }, 409);
      startSpeaking(quiet.displayText, def, form.voice);
      return c.json({
        ...(await quietResult(quiet, def)),
        state: signPractice(toPractice(quiet.state)),
      });
    }
    const live =
      resolved && harnessFor(state) && !limitPassed(state, maxMinutes, at) ? resolved : null;
    const turnKey = createHash("sha256").update(String(form.state)).digest("hex");
    if (ahead) {
      const headStart = headStartId(form.early);
      if (!live || !headStart) return c.body(null, 204);
      const turn = { audio, mime, clientMs, voice: form.voice, practice: true };
      headStarts.begin(turnKey, headStart, () => hearTurn(live.definition, state, turn));
      return c.body(null, 202);
    }
    const heard =
      live &&
      ((await headStartFor(turnKey, form.early, state.turns.length, clientMs)) ??
        (await hearTurn(live.definition, state, {
          audio,
          mime,
          clientMs,
          voice: form.voice,
          practice: true,
        })));
    const timing = turnTimer();
    const input: TurnInput = heard
      ? heard.input
      : limitPassed(state, maxMinutes, at)
        ? { text: "" }
        : await transcribe(transcriber, audio, mime);
    const heardAt = Date.now();
    const step = heard
      ? heard.step
      : resolved
        ? limitPassed(state, maxMinutes, at)
          ? {
              state: { ...state, endReason: "limit_reached" as EndReason },
              displayText: "",
              ended: true,
            }
          : await definitionTurn(resolved.definition, state, input, clientMs, true)
        : await turnStep(
            config.script,
            config.maxCallMinutes,
            state,
            input,
            clientMs,
            picker,
            at,
            harnessFor(state),
          );
    const clip =
      heard?.clip ??
      (harnessFor(state)
        ? startSpeaking(step.displayText, resolved?.definition, form.voice)
        : Promise.resolve(null));
    const cutIn = usedCutIn(resolved?.definition, state, form.cutIn);
    const next = cutIn ? recordCutIn(step.state, state.turns.length, cutIn) : step.state;
    const result: TurnResult & { state: ReturnType<typeof toPractice> } = {
      text: step.displayText,
      ended: step.ended,
      state: signPractice(toPractice(next)),
      ...cutInOffer(resolved?.definition, next),
      progress: interviewProgress(resolved?.definition, step.state),
    };
    if (step.ended) result.endReason = step.state.endReason;
    if (step.ended && prospectOutage(step.state)) result.stopped = "prospect_unavailable";
    else if (step.ended && transcriptionOutage(step.state)) result.stopped = "transcription_failed";
    if (step.displayText !== "" && !isScriptText(config, step.displayText, await activeDefs())) {
      result.speechToken = speechToken(speechSecret, step.displayText);
    }
    if (harnessFor(state)) result.timing = heard?.timing ?? timing(heardAt);
    console.info(
      JSON.stringify({
        event: "practice_turn",
        definitionId: practice.interview?.definitionId ?? null,
        audioBytes: audio.byteLength,
        mime,
        transcriptChars: "text" in input ? input.text.length : 0,
        ...heard?.timing,
        fallbackCause:
          "text" in input ? (input.text.trim() === "" ? "empty" : null) : input.sttError,
        emptyTurns: step.state.interview?.emptyTurns ?? null,
        ended: step.ended,
      }),
    );
    return c.json(await withVoice(result, clip, arrivedAt));
  };
  app.post("/api/practice/turn", turnLimit, practiceTurn(false));
  app.post("/api/practice/early", turnLimit, practiceTurn(true));

  // Speech: the prospect's line as audio. The page asks for it after a turn, so the text
  // shows at once and the voice follows. A failure here never breaks the call: the page
  // just shows the text.
  app.post("/api/speech", speechLimit, async (c) => {
    const form = await readForm(c);
    const recent = typeof form.session === "string" ? recentCalls.get(form.session) : undefined;
    const call = recent?.value ?? (await liveCall(form.session));
    if (!call && locked(c)) return lockedOut(c);
    const codeOk = call
      ? await codeOpensCall(call, form.code)
      : codeMatches(config.accessCode, form.code) || (await registry.codeOpensAny(form.code));
    if (!codeOk) return call ? c.json({ error: "bad_code" }, 403) : refuseCode(c);
    const text = typeof form.text === "string" ? form.text : "";
    const pinned = call ? await definitions.for(call) : null;
    const known = pinned ? new Map([[pinned.id, pinned]]) : await activeDefs();
    const tokenOk =
      isScriptText(config, text, known) || speechTokenMatches(speechSecret, text, form.token);
    if (!tokenOk) return c.json({ error: "bad_text" }, 422);
    const voice = form.voice === undefined ? "male" : voiceOf(form.voice);
    if (!voice) return c.json({ error: "bad_voice" }, 422);
    // Long lines are spoken in chunks under the vendor cap. The page sends the full
    // authorized text plus a chunk index; the server splits and synthesizes that
    // chunk, so authorization always covers the whole line and nothing is truncated.
    const named = typeof form.definition === "string" ? form.definition : null;
    const own = named === null ? null : (pinned ?? known.get(named));
    const chunks = form.lead === "1" ? harnessChunks(text, own) : splitSpeechText(text);
    const chunkIndex = form.chunk === undefined ? 0 : turnIndexOf(form.chunk);
    if (chunkIndex === null || chunkIndex >= chunks.length) {
      return c.json({ error: "bad_chunk" }, 422);
    }
    try {
      const { audio, mime } = await synthesizer.synthesize(chunks[chunkIndex] as string, voice);
      return new Response(audio, {
        headers: { "content-type": mime, "x-speech-chunks": String(chunks.length) },
      });
    } catch (error) {
      const known = error instanceof SynthesizeError;
      const detail = known ? error.detail : String(error);
      console.warn(JSON.stringify({ event: "tts_failed", detail }));
      return c.json({ error: "tts_failed", detail: detail.slice(0, 200) }, 502);
    }
  });

  const line = new LineWatch();
  app.post("/api/s/:id/here", async (c) => {
    const id = c.req.param("id");
    if (!ID_PATTERN.test(id)) return c.notFound();
    if (!line.knows(id) && !(await storage.getJson(stateKey(id)))) return c.notFound();
    line.heard(id, nowMs());
    return c.body(null, 204);
  });

  app.use("/api/s/:id/turn", async (c, next) => {
    const id = c.req.param("id");
    if (!line.knows(id)) return next();
    const out = line.incoming(id, nowMs());
    await next();
    out(c.res.status, nowMs());
  });

  const finalTurn = (ahead: boolean) => async (c: Context) => {
    const arrivedAt = Date.now();
    const id = c.req.param("id") ?? "";
    if (!ID_PATTERN.test(id)) return c.notFound();

    const form = await readForm(c);
    const audio = await audioBytes(form);
    const turnIndex = turnIndexOf(form.turnIndex);
    const clientMs = nonNegativeNumber(form.clientMs);
    const silent = form.silent === "1";
    if ((audio === null && !silent) || turnIndex === null || clientMs === null) {
      return c.json({ error: "bad_request" }, 422);
    }
    const mime = typeof form.mime === "string" && form.mime !== "" ? form.mime : "audio/webm";

    const recent = recentCalls.get(id);
    const current = recent?.value.turns.length === turnIndex && !recent.value.endReason;
    const loaded = (current && recent) || (await storage.getJson<SessionState>(stateKey(id)));
    if (!loaded) return c.notFound();
    const { generation } = loaded;
    let state = loaded.value;

    const lastWords = form.last === "1" && harnessFor(state);
    const replay = async (turn: CallTurn, call: SessionState) => {
      if (!lastWords && !silent) line.answered(id);
      const def = await definitions.for(call);
      const result = storedResult(config, turn, call, speechSecret, await activeDefs(), def);
      return c.json({ ...result, ...cutInOffer(def, call) });
    };
    const stored = state.turns[turnIndex];
    const spokenOver = !silent && stored?.silent && turnIndex === state.turns.length - 1;
    if (stored && !spokenOver) return ahead ? c.body(null, 204) : replay(stored, state);
    if (spokenOver) state = { ...state, turns: state.turns.slice(0, -1) };
    if (state.endReason !== undefined) return c.json({ error: "ended" }, 409);
    if (turnIndex > state.turns.length) return c.json({ error: "gap" }, 409);

    const at = now();
    const def = (await definitions.for(state)) ?? undefined;
    if (state.interview && !def) return c.json({ error: "bad_definition" }, 422);
    const maxMinutes = def ? def.maxCallMinutes : config.maxCallMinutes;
    if (ahead && (audio === null || silent)) return c.body(null, 204);
    if (audio === null || silent) {
      const open = def && harnessFor(state) && !limitPassed(state, maxMinutes, at);
      const quiet = open ? await silentTurn(def, state, clientMs) : null;
      if (!quiet) return c.json({ error: "quiet" }, 409);
      startSpeaking(quiet.displayText, def, form.voice);
      try {
        recentCalls.keep(
          id,
          quiet.state,
          await storage.putJson(stateKey(id), quiet.state, generation),
        );
      } catch (error) {
        recentCalls.drop(id);
        if (!(error instanceof PreconditionFailed)) throw error;
        return c.json({ error: "conflict" }, 409);
      }
      return c.json(await quietResult(quiet, def));
    }
    // Past the limit the step ends the call before using the input, so skip the vendor call.
    const live =
      def && harnessFor(state) && !lastWords && !limitPassed(state, maxMinutes, at) ? def : null;
    const turnKey = `${id} ${turnIndex} ${generation.replace(/^W\//, "")}`;
    if (ahead) {
      const headStart = headStartId(form.early);
      if (!live || !headStart) return c.body(null, 204);
      const turn = { audio, mime, clientMs, voice: form.voice, practice: false };
      const before = state;
      headStarts.begin(turnKey, headStart, () => hearTurn(live, before, turn));
      return c.body(null, 202);
    }
    const heard =
      live &&
      ((await headStartFor(turnKey, form.early, turnIndex, clientMs)) ??
        (await hearTurn(live, state, {
          audio,
          mime,
          clientMs,
          voice: form.voice,
          practice: false,
        })));
    const timing = turnTimer();
    const input: TurnInput = heard
      ? heard.input
      : limitPassed(state, maxMinutes, at) && !lastWords
        ? { text: "" }
        : await transcribe(transcriber, audio, mime);
    const heardAt = Date.now();
    const step = heard
      ? heard.step
      : lastWords
        ? recordLastWords(state, turnIndex, clientMs, input)
        : def
          ? limitPassed(state, maxMinutes, at)
            ? {
                state: { ...state, endReason: "limit_reached" as EndReason },
                displayText: "",
                ended: true,
              }
            : await definitionTurn(def, state, input, clientMs, false)
          : await turnStep(
              config.script,
              config.maxCallMinutes,
              state,
              input,
              clientMs,
              picker,
              at,
              harnessFor(state),
            );

    const clip =
      heard?.clip ??
      (harnessFor(state)
        ? startSpeaking(step.displayText, def, form.voice)
        : Promise.resolve(null));
    const cutIn = usedCutIn(def, state, form.cutIn);
    const next = cutIn ? recordCutIn(step.state, turnIndex, cutIn) : step.state;
    const savingAt = Date.now();
    try {
      recentCalls.keep(id, next, await storage.putJson(stateKey(id), next, generation));
    } catch (error) {
      recentCalls.drop(id);
      if (!(error instanceof PreconditionFailed)) throw error;
      const again = await storage.getJson<SessionState>(stateKey(id));
      const winner = again?.value.turns[turnIndex];
      if (again && winner && !winner.silent) return replay(winner, again.value);
      console.warn(JSON.stringify({ event: "conflict", session: id, detail: error.message }));
      return c.json({ error: "conflict" }, 409);
    }

    const saveMs = Date.now() - savingAt;
    if (!lastWords) line.answered(id);

    const last = step.state.turns[step.state.turns.length - 1];
    if (last?.fallbackCause !== undefined && last.index === turnIndex) {
      const entry = { event: "fallback", session: id, cause: last.fallbackCause };
      console.warn(JSON.stringify(entry));
    }
    const result: TurnResult = {
      text: step.displayText,
      ended: step.ended,
      progress: interviewProgress(def, step.state),
      ...cutInOffer(def, next),
    };
    if (step.ended) result.endReason = step.state.endReason;
    if (step.displayText !== "" && !isScriptText(config, step.displayText, await activeDefs())) {
      result.speechToken = speechToken(speechSecret, step.displayText);
    }
    if (harnessFor(state)) result.timing = { ...(heard?.timing ?? timing(heardAt)), saveMs };
    return c.json(await withVoice(result, clip, arrivedAt));
  };
  app.post("/api/s/:id/turn", turnLimit, finalTurn(false));
  app.post("/api/s/:id/early", turnLimit, finalTurn(true));

  const recordedBytes = async (
    form: Record<string, unknown>,
    field: "audio" | "prospectAudio",
    uploadId: string,
  ): Promise<{ bytes: Uint8Array | null; missing?: number[] }> => {
    const direct = await audioBytes(form, field);
    if (direct || form.chunked !== "true") return { bytes: direct };
    const assembled = await assembleUpload(storage, uploadId);
    if (!assembled) return { bytes: null };
    if ("missing" in assembled) return { bytes: null, missing: assembled.missing };
    return { bytes: assembled.bytes };
  };

  app.post("/api/s/:id/end", endLimit, async (c) => {
    const id = c.req.param("id");
    if (!ID_PATTERN.test(id)) return c.notFound();
    const seenOfLine = line.dropped(id, nowMs());

    let loaded = await storage.getJson<SessionState>(stateKey(id));
    if (!loaded) return c.notFound();
    const saved = (state: SessionState, scoring = false) =>
      c.json({
        url: recordingUrl(c, id),
        ...((harnessFor(state) && state.manifest) || state.harnessComplete === false
          ? {
              receipt: state.harnessComplete ? "verified" : "incomplete",
              ...(state.harnessComplete
                ? {}
                : { incompleteReasons: state.harnessIncompleteReasons ?? [] }),
            }
          : {}),
        ...(scoring ? { scoring: "queued" } : {}),
        ...(mustRedo(state) ? { redo: true } : {}),
        ...(needsPerson(state) ? { checking: true } : {}),
      });
    if (loaded.value.audio) {
      if (shouldScore(loaded.value)) await worker.submit(id);
      return saved(loaded.value);
    }

    const form = await readForm(c);
    const mime = typeof form.mime === "string" ? baseMime(form.mime) : "";
    const extension = AUDIO_EXTENSIONS.get(mime);
    if (extension === undefined) return c.json({ error: "bad_audio" }, 422);
    const recording = await recordedBytes(form, "audio", id);
    const prospectTrack = await recordedBytes(form, "prospectAudio", `${id}.prospect`);
    const missing = recording.missing ?? prospectTrack.missing;
    if (missing) return c.json({ error: "upload_incomplete", missing }, 409);
    const audio = recording.bytes;
    const prospectAudio = prospectTrack.bytes;
    if (audio === null) return c.json({ error: "bad_audio" }, 422);

    const voice = parseVoiceOutcomes(form.voice);
    const manifest = estimateManifestCost(parseManifest(form.manifest));
    const manifestCheck = validateManifestEvents(manifest);
    const mediaCheck = verifyRecordingMedia(audio, mime);
    const recordingCheck: RecordingCheck = mediaCheck.decoded
      ? { decodedBy: "server" }
      : parseTrackCheck(form.trackCheck);

    for (let attempt = 0; attempt < 2; attempt++) {
      const { generation } = loaded;
      const state = withoutUnplayedSilence(loaded.value, voice);
      const at = now();
      const def = await definitions.for(state);
      const maxMinutes = def?.maxCallMinutes ?? config.maxCallMinutes;
      const endReason = decideEndReason(state, form.reason, maxMinutes, at);
      if (endReason === null) return c.json({ error: "bad_reason" }, 422);

      const harnessOn = harnessFor(state);
      const spokenTurns = state.turns
        .filter((turn) => turn.prospect.text !== "")
        .map((turn) => turn.index);
      const finalTurnIndex = spokenTurns[spokenTurns.length - 1] ?? 0;
      const bookedCall =
        def?.mode !== "interviewer" &&
        (endReason === "booked" || endReason === "interview_complete");
      const confirmedTurnIndex =
        state.interview?.confirmedTurnIndex ?? state.confirmedTurnIndex ?? null;
      const gate = harnessOn
        ? completionGate({
            finalLinePlayed:
              voice.find((outcome) => outcome.turnIndex === finalTurnIndex)?.status === "played",
            candidateConfirmed: confirmedTurnIndex !== null,
            confirmedTurnIndex,
            booked: bookedCall,
            prospectClosed: state.endReason !== undefined && state.endReason !== "limit_reached",
            manifest,
            voiceOutcomes: voice,
            finalTurnIndex,
            spokenTurns,
            silentTurns: recordingCheck.silentTurns,
            missingProspectTurns: recordingCheck.missingProspectTurns,
            silentCandidateTurns: recordingCheck.silentCandidateTurns,
            dualTrackPresent: Boolean(prospectAudio && prospectAudio.length > 0),
          })
        : null;
      const aiOutage = prospectOutage(state);
      const outage = transcriptionOutage(state) || aiOutage;
      const reasons = [
        ...new Set([
          ...(gate ? [...gate.reasons, ...manifestCheck.reasons, ...mediaCheck.reasons] : []),
          ...(aiOutage ? ["prospect_unavailable"] : outage ? ["transcription_failed"] : []),
        ]),
      ];
      const complete = gate || outage ? reasons.length === 0 : undefined;

      const audioKey = `sessions/${id}/audio.${extension}`;
      const prospectAudioRef =
        prospectAudio && prospectAudio.length > 0
          ? { key: `sessions/${id}/prospect-audio.${extension}`, mime }
          : undefined;
      const endedAt = at.toISOString();
      const evidence = {
        ...(voice.length > 0 ? { voice } : {}),
        ...(manifest.length > 0 ? { manifest, harnessMetrics: summarizeManifest(manifest) } : {}),
        ...(complete === undefined
          ? {}
          : { harnessComplete: complete, harnessIncompleteReasons: reasons, recordingCheck }),
        ...(confirmedTurnIndex === null ? {} : { confirmedTurnIndex }),
        ...lineOf(state, form.line, seenOfLine),
      };
      const transcript: Transcript = {
        id,
        name: state.name,
        startedAt: state.startedAt,
        endedAt,
        endReason,
        turns: state.turns,
        ...evidence,
      };
      if (state.interview) transcript.definitionId = state.interview.definitionId;
      await storage.put(audioKey, audio, mime);
      if (prospectAudioRef && prospectAudio) {
        await storage.put(prospectAudioRef.key, prospectAudio, mime);
      }
      const existing = await storage.getJson<Transcript>(transcriptKey(id));
      try {
        await storage.putJson(transcriptKey(id), transcript, existing?.generation ?? "0");
        const counts =
          usesUpFinal({ ...state, ...evidence }) && (state.interview !== undefined || harnessOn);
        const first =
          !counts || (await claimFinal(storage, scopeOf(state), state.name, id, at.getTime()));
        const ended: SessionState = {
          ...state,
          ...evidence,
          audio: { key: audioKey, mime },
          ...(prospectAudioRef ? { prospectAudio: prospectAudioRef } : {}),
          ...(first ? {} : { duplicateFinal: true }),
          endReason,
          endedAt,
        };
        await storage.putJson(stateKey(id), ended, generation);
        recentCalls.drop(id);
        for (const upload of [id, `${id}.prospect`]) {
          await discardUpload(storage, upload).catch(() => undefined);
        }
        let scoring = false;
        if (def && shouldScore(ended)) {
          const { finished } = await worker.submit(id);
          const outcome = await Promise.race([
            finished,
            new Promise<null>((resolve) => {
              setTimeout(resolve, SCORE_WAIT_MS, null).unref();
            }),
          ]);
          scoring = outcome !== "done";
        }
        return saved(ended, scoring);
      } catch (error) {
        if (!(error instanceof PreconditionFailed)) throw error;
        loaded = await storage.getJson<SessionState>(stateKey(id));
        if (!loaded) return c.notFound();
        if (loaded.value.audio) return saved(loaded.value);
      }
    }
    console.warn(JSON.stringify({ event: "conflict", session: id, detail: "end not saved" }));
    return c.json({ error: "conflict" }, 409);
  });

  app.post("/api/feedback", speechLimit, async (c) => {
    const feedback = validateFeedback(await c.req.json().catch(() => null));
    if (!feedback) return c.json({ error: "bad_feedback" }, 422);
    if (!ID_PATTERN.test(feedback.sessionId)) return c.json({ error: "bad_feedback" }, 422);
    const session = await storage.getJson<SessionState>(stateKey(feedback.sessionId));
    if (!session?.value.endedAt) return c.json({ error: "unknown_session" }, 404);
    try {
      await storage.putJson(
        `reliability/feedback/${feedback.sessionId}.json`,
        { ...feedback, createdAt: nowMs() },
        "0",
      );
    } catch (error) {
      if (!(error instanceof PreconditionFailed)) throw error;
      return c.json({ error: "feedback_already_given" }, 409);
    }
    return c.json({ ok: true });
  });

  const uploadOwner = (uploadId: string): string | null => {
    const id = uploadId.replace(/\.prospect$/, "");
    return ID_PATTERN.test(id) ? id : null;
  };
  const uploadCall = async (c: Context): Promise<SessionState | Response> => {
    const given = c.req.header("x-access-code");
    const owner = uploadOwner(c.req.param("uploadId") ?? "");
    const call = await liveCall(owner);
    if (!given) return c.json({ error: "bad_code" }, 403);
    if (!call) return c.json({ error: "unknown_session" }, 404);
    return (await codeOpensCall(call, given)) ? call : c.json({ error: "bad_code" }, 403);
  };

  app.post("/api/uploads/:uploadId/chunks/:index", chunkLimit, async (c) => {
    if (!c.req.header("x-access-code")) return c.json({ error: "bad_code" }, 403);
    const uploadId = c.req.param("uploadId") ?? "";
    const calling = uploadOwner(uploadId);
    if (calling && line.knows(calling)) line.heard(calling, nowMs());
    const index = Number(c.req.param("index"));
    const total = Number(c.req.header("x-total-chunks") ?? "0");
    const digest = c.req.header("x-chunk-sha256") ?? "";
    if (
      !Number.isInteger(index) ||
      !Number.isInteger(total) ||
      index < 0 ||
      total <= 0 ||
      total > MAX_UPLOAD_CHUNKS ||
      index >= total
    ) {
      return c.json({ error: "bad_chunk" }, 422);
    }
    const call = await uploadCall(c);
    if (call instanceof Response) return call;
    if (call.audio) return c.json({ error: "already_saved" }, 409);
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.byteLength === 0) return c.json({ error: "bad_chunk" }, 422);
    try {
      return c.json(await putChunkDurable(storage, uploadId, total, index, bytes, digest, nowMs()));
    } catch (error) {
      if (error instanceof PreconditionFailed) return c.json({ error: "chunk_busy" }, 503);
      const known = error instanceof Error && error.message.startsWith("chunk_");
      if (!known) throw error;
      return c.json({ error: "chunk_rejected", detail: error.message }, 422);
    }
  });

  app.get("/api/uploads/:uploadId", async (c) => {
    const call = await uploadCall(c);
    if (call instanceof Response) return call;
    const upload = await loadUpload(storage, c.req.param("uploadId"));
    if (!upload) return c.json({ error: "unknown_upload" }, 404);
    return c.json({ totalChunks: upload.totalChunks, missing: uploadMissing(upload) });
  });

  const isAdmin = (c: Context): boolean => hasAdminSession(c, adminCode, nowMs());
  const staff = (c: Context): Staff | null => {
    if (isAdmin(c)) return { role: "admin" };
    const reviewer = reviewerSession(c, reviewers, nowMs());
    return reviewer && { role: "reviewer", reviewer };
  };
  const reviewerFor = (c: Context, id: string, token: string) => {
    const secret = reviewerSecret();
    if (!secret) return { ok: false as const, reason: "secret_unset" };
    const scope = { tenantId: GRANT_TENANT, revision: GRANT_REVISION };
    if ((c.req.query("tenant") ?? GRANT_TENANT) !== GRANT_TENANT) {
      return { ok: false as const, reason: "wrong_tenant" };
    }
    const check = verifyReviewerGrant(token, secret, { ...scope, sessionId: id }, Date.now());
    return check.ok && check.grant
      ? { ok: true as const, grant: check.grant }
      : { ok: false as const, reason: check.reason ?? "denied" };
  };
  const denied = (c: Context, reason: string) => c.json({ error: "reviewer_denied", reason }, 403);

  const reviewerGate = async (c: Context): Promise<Viewer | Response> => {
    const id = c.req.param("id") ?? "";
    const signedIn = staff(c);
    if (signedIn) return signedIn;
    const presented = c.req.query("reviewer");
    const token = presented ?? rememberedGrant(c, id);
    if (token) {
      const check = reviewerFor(c, id, token);
      if (check.ok) return { role: "guest", name: check.grant.reviewer };
      if (presented || recordingAuth) return denied(c, check.reason);
    }
    return recordingAuth ? denied(c, "auth_required") : { role: "anyone" };
  };
  /** Who may see how a call was judged. Everybody else gets the recording and the words. */
  const staffRole = ({ role }: Viewer): Staff["role"] | null =>
    role === "admin" || role === "reviewer" ? role : null;
  const staffName = (who: Staff): string =>
    who.role === "admin" ? "admin" : `${who.reviewer.name} (reviewer sign-in)`;
  const auditRead = async (id: string, viewer: Viewer, what: string) => {
    if (viewer.role === "anyone") return;
    const actor = viewer.role === "guest" ? `${viewer.name} (review link)` : staffName(viewer);
    await appendAuditDurable(
      storage,
      { actor, action: "read", sessionId: id, tenantId: GRANT_TENANT, detail: what },
      nowMs(),
    );
  };

  const firstFinal = async (state: SessionState): Promise<string | null> => {
    const claim = await finalClaim(storage, scopeOf(state), state.name);
    return claim && claim.sessionId !== state.id ? claim.sessionId : null;
  };
  const statusOf = async (state: SessionState): Promise<CallStatus> => {
    const def = state.audio ? null : await definitions.for(state);
    return callStatus(state, def?.maxCallMinutes ?? config.maxCallMinutes, nowMs());
  };

  app.get("/r/:id", async (c) => {
    const id = c.req.param("id");
    const presented = c.req.query("reviewer");
    const access = await reviewerGate(c);
    if (access instanceof Response && (presented || !ID_PATTERN.test(id))) {
      return presented ? access : c.notFound();
    }
    if (!ID_PATTERN.test(id)) return c.notFound();
    const loaded = await storage.getJson<SessionState>(stateKey(id));
    if (!loaded) return c.notFound();
    if (access instanceof Response) {
      return c.html(
        await messagePage(
          "Recording received",
          "This link is saved with the hiring team. Reviewers open it from their own review link or after signing in to admin.",
          demo,
          reviewers.length > 0
            ? { href: `/admin?next=/r/${id}`, text: "Hiring team: sign in to open it" }
            : undefined,
        ),
        loaded.value.audio ? 200 : 202,
      );
    }
    if (presented && access.role === "guest") {
      const check = reviewerFor(c, id, presented);
      if (check.ok) {
        rememberGrant(c, id, presented, (check.grant.expiresAt - Date.now()) / 1000);
        return c.redirect(`/r/${id}`, 303);
      }
    }
    const status = await statusOf(loaded.value);
    const signedIn = staffRole(access);
    if (status === "live") {
      const waiting = await messagePage("Call in progress", "Check back after the call.", demo);
      return c.html(waiting);
    }
    if (status !== "finished" && !signedIn) {
      const text = "The call stopped before it was finished, so there is no recording.";
      return c.html(await messagePage("Call not finished", text, demo));
    }
    await auditRead(id, access, "page");
    if (!signedIn) return c.html(await clientPage(clientCall(loaded.value), demo));
    const card = await storage.getJson<ScoreCard>(scoreCardKey(id));
    return c.html(
      await recordingPage(loaded.value, demo, card?.value ?? null, signedIn, {
        status,
        unscored: unscoredReason(loaded.value, card?.value ?? null, nowMs()),
        sameNameId: loaded.value.duplicateFinal ? await firstFinal(loaded.value) : null,
      }),
    );
  });

  app.get("/r/:id/scorecard.json", async (c) => {
    const access = await reviewerGate(c);
    if (access instanceof Response) return access;
    const id = c.req.param("id");
    if (!ID_PATTERN.test(id)) return c.notFound();
    // The same answer whether or not the call has a score, and before looking.
    if (!staffRole(access)) return c.notFound();
    const loaded = await storage.getJson<ScoreCard>(scoreCardKey(id));
    if (!loaded) return c.notFound();
    await auditRead(id, access, "scorecard");
    if (access.role === "admin") return c.json(loaded.value);
    const { overrideHistory: _history, scoredBy: _model, humanOverride, ...card } = loaded.value;
    return c.json(
      humanOverride
        ? { ...card, humanOverride: { recommendation: humanOverride.recommendation } }
        : card,
    );
  });

  app.get("/r/:id/audio", async (c) => {
    const access = await reviewerGate(c);
    if (access instanceof Response) return access;
    const id = c.req.param("id");
    if (!ID_PATTERN.test(id)) return c.notFound();
    const loaded = await storage.getJson<SessionState>(stateKey(id));
    if (!loaded?.value.audio) return c.notFound();
    await auditRead(id, access, "audio");
    return c.redirect(await storage.readUrl(loaded.value.audio.key, AUDIO_URL_TTL_SEC), 302);
  });

  app.get("/r/:id/prospect-audio", async (c) => {
    const access = await reviewerGate(c);
    if (access instanceof Response) return access;
    const id = c.req.param("id");
    if (!ID_PATTERN.test(id)) return c.notFound();
    const loaded = await storage.getJson<SessionState>(stateKey(id));
    if (!loaded?.value.prospectAudio) return c.notFound();
    await auditRead(id, access, "prospect-audio");
    return c.redirect(
      await storage.readUrl(loaded.value.prospectAudio.key, AUDIO_URL_TTL_SEC),
      302,
    );
  });

  app.get("/r/:id/transcript.json", async (c) => {
    const access = await reviewerGate(c);
    if (access instanceof Response) return access;
    const id = c.req.param("id");
    if (!ID_PATTERN.test(id)) return c.notFound();
    const loaded = await storage.getJson<Transcript>(transcriptKey(id));
    if (!loaded) return c.notFound();
    await auditRead(id, access, "transcript");
    // Demo mode without sign-in keeps the whole file: the load test counts its fallbacks there.
    return c.json(access.role === "guest" ? clientTranscript(loaded.value) : loaded.value);
  });

  // Admin: ingestion, activation and the reviewer dashboard. ADMIN_CODE gates all of
  // it; unset means the routes answer 503 and the candidate surface runs alone.
  const notAllowed = async (c: Context): Promise<Response> =>
    c.html(
      await messagePage(
        "Not allowed",
        "Your sign-in opens calls and makes review links. Ask an admin for anything else.",
        demo,
        { href: "/admin", text: "Back to the calls" },
      ),
      403,
    );
  const staffByCode = (given: unknown): Staff | null => {
    if (adminOk(given)) return { role: "admin" };
    const reviewer = reviewers.find(({ code }) => codeMatches(code, given));
    return reviewer ? { role: "reviewer", reviewer } : null;
  };
  const staffGate = async (
    c: Context,
    given?: unknown,
    next?: unknown,
  ): Promise<Staff | Response> => {
    if (adminCode === "") {
      return c.html(
        await messagePage(
          "Admin unavailable",
          "Set ADMIN_CODE on the server to enable admin.",
          demo,
        ),
        503,
      );
    }
    if (c.req.method !== "GET" && !sameOrigin(c)) {
      return c.html(await messagePage("Not allowed", "Open admin and try again.", demo), 403);
    }
    const signedIn = staff(c);
    if (signedIn && (signedIn.role === "admin" || given === undefined)) return signedIn;
    const ip = clientIp(c);
    if (limits.adminLocked(ip, Date.now())) {
      return c.html(
        await messagePage("Too many tries", "Wait ten minutes, then try again.", demo),
        429,
      );
    }
    if (given !== undefined) {
      const opened = staffByCode(given);
      if (opened) return opened;
      limits.wrongAdminCode(ip, Date.now());
    }
    const form = { reviewers: reviewers.length > 0, next: callPath(next) };
    return c.html(await adminLoginPage(demo, given !== undefined, form), 403);
  };
  const adminGate = async (c: Context, given?: unknown): Promise<Response | null> => {
    const who = await staffGate(c, given);
    if (who instanceof Response) return who;
    return who.role === "admin" ? null : notAllowed(c);
  };
  app.post("/admin/login", adminLimit, async (c) => {
    const form = await readForm(c);
    const who = await staffGate(c, form.adminCode ?? "", form.next);
    if (who instanceof Response) return who;
    if (who.role === "admin") startAdminSession(c, adminCode, nowMs());
    else startReviewerSession(c, who.reviewer, nowMs());
    return c.redirect(callPath(form.next) ?? "/admin", 303);
  });
  app.post("/admin/logout", adminLimit, async (c) => {
    if (sameOrigin(c)) endAdminSession(c);
    return c.redirect("/admin", 303);
  });

  const sessionSummaries = async (definitionId?: string): Promise<SessionList> => {
    const keys = (await storage.list("sessions/")).filter((key) => key.endsWith("/state.json"));
    const states = await inParallel(keys, async (key) => {
      const state = (await storage.getJson<SessionState>(key))?.value;
      if (!state) return [];
      if (definitionId !== undefined && state.interview?.definitionId !== definitionId) return [];
      const { manifest: _manifest, voice: _voice, ...kept } = state;
      return [{ state: { ...kept, turns: [] }, glance: callGlance(state) }];
    });
    const newest = states
      .flat()
      .sort((a, b) => b.state.startedAt.localeCompare(a.state.startedAt))
      .slice(0, SESSION_LIST_CAP);
    const finishedUnder = new Map<string, number>();
    for (const { state } of states.flat()) {
      if (!state.audio || !usesUpFinal(state)) continue;
      const key = sameNameKey(scopeOf(state), state.name);
      finishedUnder.set(key, (finishedUnder.get(key) ?? 0) + 1);
    }
    const sessions = await inParallel(newest, async ({ state, glance }) => {
      const card = (await storage.getJson<ScoreCard>(scoreCardKey(state.id)))?.value;
      return {
        id: state.id,
        name: state.name,
        startedAt: state.startedAt,
        endedAt: state.endedAt,
        definitionId: state.interview?.definitionId,
        mode: state.interview ? (state.interview.mode ?? "interviewer") : "mock-call",
        overallScore: card?.overallScore ?? null,
        recommendation: card?.recommendation ?? null,
        unscored: unscoredReason(state, card ?? null, nowMs()),
        decision: card?.humanOverride,
        status: await statusOf(state),
        attempt: state.attempt ?? 1,
        sameName: state.audio
          ? (finishedUnder.get(sameNameKey(scopeOf(state), state.name)) ?? 0)
          : 0,
        glance,
      };
    });
    return { sessions, total: states.flat().length };
  };

  const definitionSummaries = async (): Promise<{
    summaries: DefinitionSummary[];
    broken: { id: string; problems: string[] }[];
  }> => {
    const summaries: DefinitionSummary[] = [...repoDefinitions.values()].map((def) => ({
      id: def.id,
      clientName: def.client.name,
      role: def.role,
      mode: def.mode,
      status: "active",
      source: "repo" as const,
    }));
    const { records, broken } = await store.list();
    for (const record of records) {
      const summary: DefinitionSummary = {
        id: record.definition.id,
        clientName: record.definition.client.name,
        role: record.definition.role,
        mode: record.definition.mode,
        status: record.status,
        source: "storage",
      };
      const at = summaries.findIndex((entry) => entry.id === summary.id);
      if (at >= 0) summaries[at] = summary;
      else summaries.push(summary);
    }
    return { summaries: summaries.sort((a, b) => a.id.localeCompare(b.id)), broken };
  };

  app.get("/admin", async (c) => {
    const who = await staffGate(c, undefined, c.req.query("next"));
    if (who instanceof Response) return who;
    const next = callPath(c.req.query("next"));
    if (next) return c.redirect(next, 303);
    if (who.role === "reviewer") {
      return c.html(await reviewerDashboardPage(demo, who.reviewer.name, await sessionSummaries()));
    }
    const { summaries, broken } = await definitionSummaries();
    return c.html(
      await adminDashboardPage(demo, summaries, broken, await sessionSummaries(), deps.reviewers),
    );
  });

  const emptyCard = async (id: string): Promise<ScoreCard | null> => {
    const state = (await storage.getJson<SessionState>(stateKey(id)))?.value;
    if (!state) return null;
    if (shouldScore(state)) await enqueueScoringDurable(storage, id, true, nowMs());
    return {
      status: "unavailable",
      definitionId: scopeOf(state),
      overallScore: null,
      recommendation: null,
      competencies: [],
      strengths: [],
      gaps: [],
      coverage: 0,
      summary: "",
    };
  };
  app.post("/admin/sessions/:id/override", adminLimit, async (c) => {
    const form = await readForm(c);
    const gate = await adminGate(c, form.adminCode);
    if (gate) return gate;
    const id = c.req.param("id");
    if (!ID_PATTERN.test(id)) return c.notFound();
    const recommendation = form.recommendation;
    if (recommendation !== "advance" && recommendation !== "hold" && recommendation !== "pass") {
      return c.json({ error: "bad_recommendation" }, 422);
    }
    const override: HumanOverride = {
      recommendation,
      note: typeof form.note === "string" ? form.note.trim().slice(0, 500) : "",
      by: typeof form.by === "string" ? form.by.trim().slice(0, 80) : "",
      at: now().toISOString(),
    };
    if (override.by === "" || override.note === "") {
      return c.json({ error: "override_needs_name_and_note" }, 422);
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      const loaded = await storage.getJson<ScoreCard>(scoreCardKey(id));
      const card = loaded?.value ?? (await emptyCard(id));
      if (!card) return c.notFound();
      const history = [...(card.overrideHistory ?? []), override];
      try {
        await storage.putJson(
          scoreCardKey(id),
          { ...card, humanOverride: override, overrideHistory: history },
          loaded?.generation ?? "0",
        );
      } catch (error) {
        if (error instanceof PreconditionFailed) continue;
        throw error;
      }
      await appendAuditDurable(
        storage,
        {
          actor: override.by,
          action: "override",
          sessionId: id,
          tenantId: GRANT_TENANT,
          detail: `${card.recommendation ?? "none"} to ${recommendation}: ${override.note}`,
        },
        nowMs(),
      );
      return backToPage(c, `/r/${id}`, { ok: true, humanOverride: override });
    }
    return c.json({ error: "conflict" }, 409);
  });

  const backToPage = (c: Context, path: string, body: Record<string, unknown>) =>
    (c.req.header("accept") ?? "").includes("text/html") ? c.redirect(path, 303) : c.json(body);

  const sessionAction = async (c: Context, open: "admin" | "staff" = "admin") => {
    const form = await readForm(c);
    const who = await staffGate(c, form.adminCode);
    if (who instanceof Response) return { stop: who };
    if (open === "admin" && who.role !== "admin") return { stop: await notAllowed(c) };
    const id = c.req.param("id") ?? "";
    const loaded = ID_PATTERN.test(id) ? await storage.getJson<SessionState>(stateKey(id)) : null;
    if (!loaded) return { stop: await c.notFound() };
    const by = typeof form.by === "string" ? form.by.trim().slice(0, 80) : "";
    const note = typeof form.note === "string" ? form.note.trim().slice(0, 500) : "";
    return { form, id, state: loaded.value, by, note, who };
  };

  app.post("/admin/sessions/:id/retake", adminLimit, async (c) => {
    const action = await sessionAction(c);
    if ("stop" in action) return action.stop;
    const { id, state, by, note } = action;
    if (by === "" || note === "") return c.json({ error: "retake_needs_name_and_note" }, 422);
    await releaseFinal(storage, scopeOf(state), state.name);
    await appendAuditDurable(
      storage,
      { actor: by, action: "retake", sessionId: id, tenantId: GRANT_TENANT, detail: note },
      nowMs(),
    );
    return backToPage(c, `/r/${id}`, { ok: true });
  });

  app.post("/admin/sessions/:id/score", adminLimit, async (c) => {
    const action = await sessionAction(c);
    if ("stop" in action) return action.stop;
    const { id, state } = action;
    if (!state.interview || !state.endedAt) return c.json({ error: "nothing_to_score" }, 422);
    await worker.again(id);
    await appendAuditDurable(
      storage,
      { actor: action.by || "admin", action: "score", sessionId: id, tenantId: GRANT_TENANT },
      nowMs(),
    );
    return backToPage(c, `/r/${id}`, { ok: true, scoring: "queued" });
  });

  app.post("/admin/sessions/:id/grant", adminLimit, async (c) => {
    const action = await sessionAction(c, "staff");
    if ("stop" in action) return action.stop;
    const { id, by, form, who } = action;
    const secret = reviewerSecret();
    if (!secret) return c.json({ error: "reviewer_secret_unset" }, 503);
    if (by === "") return c.json({ error: "grant_needs_reviewer" }, 422);
    const days = Math.min(30, Math.max(1, Number(form.days) || 7));
    const token = signReviewerGrant(
      {
        reviewer: by,
        tenantId: GRANT_TENANT,
        sessionId: id,
        revision: GRANT_REVISION,
        expiresAt: Date.now() + days * 86_400_000,
        readOnly: true,
      },
      secret,
    );
    await appendAuditDurable(
      storage,
      {
        actor: staffName(who),
        action: "grant",
        sessionId: id,
        tenantId: GRANT_TENANT,
        detail: `${by}, ${days} days`,
      },
      nowMs(),
    );
    const url = `${recordingUrl(c, id)}?reviewer=${token}`;
    return (c.req.header("accept") ?? "").includes("text/html")
      ? c.html(
          await messagePage("Review link", `For ${by}, ${days} days: ${url}`, demo, {
            href: `/r/${id}`,
            text: "Back to the call",
          }),
        )
      : c.json({ url, days });
  });

  app.get("/admin/new", async (c) => {
    const gate = await adminGate(c);
    if (gate) return gate;
    return c.html(await adminNewPage(demo));
  });

  app.post("/admin/definitions", adminLimit, async (c) => {
    const form = await readForm(c);
    const gate = await adminGate(c, form.adminCode);
    if (gate) return gate;
    const field = (name: string) => (typeof form[name] === "string" ? form[name].trim() : "");
    const clientSlug = slugify(field("clientSlug"));
    const clientName = field("clientName");
    const role = field("role");
    const mode = field("mode");
    const material = typeof form.material === "string" ? form.material : "";
    const problems: string[] = [];
    if (clientSlug === "") problems.push("client slug is empty after slugifying");
    if (clientName === "") problems.push("client name is required");
    if (role === "") problems.push("role is required");
    if (mode !== "interviewer" && mode !== "mock-call") problems.push("mode is not recognised");
    if (material.trim() === "") problems.push("client material is required");
    if (material.length > MAX_MATERIAL_LENGTH) {
      problems.push(`client material is over ${MAX_MATERIAL_LENGTH} characters`);
    }
    if (problems.length > 0) return c.html(await adminNewPage(demo, problems), 422);

    const id = `${clientSlug}-${slugify(role)}`;
    const input: IngestInput = {
      id,
      clientSlug,
      clientName,
      role,
      mode: mode as "interviewer" | "mock-call",
      material,
    };
    let draft: GeneratedDraft;
    let prepared: PreparedScript | null = null;
    try {
      if (scripts && mode === "mock-call") {
        prepared = await scripts.prepare(input);
        draft = { definition: prepared.definition, problems: [], openQuestions: [] };
      } else {
        draft = await generateDefinition(generator, input);
      }
    } catch (error) {
      if (error instanceof GenerationUnavailable) {
        return c.html(await adminNewPage(demo, [error.message]), 503);
      }
      if (error instanceof ConfigError) {
        return c.html(await adminNewPage(demo, error.problems), 422);
      }
      throw error;
    }
    const candidateCode = field("candidateCode") || randomBytes(9).toString("base64url");
    try {
      registry.edited(await store.saveDraft(draft.definition, candidateCode, material));
    } catch (error) {
      if (error instanceof ConfigError) {
        return c.html(await adminNewPage(demo, error.problems), 409);
      }
      throw error;
    }
    if (scripts && prepared) {
      await scripts.startCheck(input, prepared);
      return c.html(await adminScriptReadyPage(demo, prepared.definition, candidateCode), 201);
    }
    const { problems: left, openQuestions, refusedScript } = draft;
    if (left.length > 0 || openQuestions.length > 0) {
      const problems = refusedScript ? left : [];
      await store.saveReview(id, { problems, openQuestions, refusedScript });
    }
    return c.html(
      await adminIngestedPage(demo, id, candidateCode, { problems: left, openQuestions }),
      201,
    );
  });

  app.post("/admin/definitions/:id/script", adminLimit, async (c) => {
    const form = await readForm(c);
    const gate = await adminGate(c, form.adminCode);
    if (gate) return gate;
    const id = c.req.param("id");
    const stored = await store.get(id);
    if (!scripts || !stored?.definition.script) return c.notFound();
    const material = typeof form.material === "string" ? form.material : "";
    if (material.trim() === "" || material.length > MAX_MATERIAL_LENGTH) {
      return definitionPage(c, id, "Not saved. The script is empty or too long.", 422);
    }
    const { client, role } = stored.definition;
    const input: IngestInput = {
      id,
      clientSlug: client.slug,
      clientName: client.name,
      role,
      mode: "mock-call",
      material,
    };
    let prepared: PreparedScript;
    try {
      prepared = await scripts.prepare(input);
    } catch (error) {
      if (error instanceof GenerationUnavailable) {
        return definitionPage(c, id, `Not saved. ${error.message}`, 422);
      }
      throw error;
    }
    const replaced = await store.replace(prepared.definition);
    const off = replaced && (await store.setStatus(id, "draft"));
    if (off) registry.edited(off);
    await scripts.startCheck(input, prepared);
    return c.redirect(`/admin/definitions/${id}?saved=script`, 303);
  });

  app.post("/admin/definitions/import", adminLimit, async (c) => {
    const form = await readForm(c);
    const gate = await adminGate(c, form.adminCode);
    if (gate) return gate;
    const id = typeof form.id === "string" ? form.id.trim() : "";
    const refuse = async (problems: string[], status: 409 | 422 = 422) =>
      c.html(await adminNewPage(demo, problems), status);
    if (repoDefinitions.has(id)) return refuse([`${id} is a repo definition`], 409);
    let definition: InterviewDefinition;
    try {
      const raw: unknown = JSON.parse(typeof form.definition === "string" ? form.definition : "");
      if (typeof raw !== "object" || raw === null) return refuse(["that is not a definition"]);
      const { id: shown, ...body } = raw as Record<string, unknown>;
      if (shown !== undefined && shown !== id) return refuse([`that definition is for ${shown}`]);
      definition = parseDefinition(id, body);
      if (!id.startsWith(definition.client.slug)) {
        return refuse([`${id} does not belong to client ${definition.client.slug}`]);
      }
    } catch (error) {
      if (error instanceof ConfigError) return refuse(error.problems);
      if (error instanceof SyntaxError) return refuse(["that is not valid JSON"]);
      throw error;
    }
    if (definition.mode === "mock-call") {
      const { errors } = lintDefinition(definition);
      if (errors.length > 0) return refuse(errors);
    }
    if (typeof form.shown === "string") {
      const current = (await store.get(id))?.definition;
      if (current && definitionRevision(current) !== form.shown) {
        return definitionPage(
          c,
          id,
          "Not saved. Someone changed this definition after you opened the page. Below is the newest version, so make your change there.",
          409,
        );
      }
    }
    const typedCode = typeof form.candidateCode === "string" ? form.candidateCode.trim() : "";
    const replaced = await store.replace(definition, typedCode);
    if (replaced) registry.edited(replaced);
    const candidateCode = typedCode || randomBytes(9).toString("base64url");
    if (!replaced) {
      try {
        registry.edited(await store.saveDraft(definition, candidateCode, "Imported by an admin."));
      } catch (error) {
        if (error instanceof ConfigError) return refuse(error.problems, 409);
        throw error;
      }
    }
    await appendAuditDurable(
      storage,
      {
        actor: "admin",
        action: "definition_import",
        sessionId: id,
        tenantId: GRANT_TENANT,
        detail: `${definitionRevision(definition)}${replaced && typedCode ? ", new candidate code" : ""}`,
      },
      nowMs(),
    );
    return replaced
      ? c.redirect(`/admin/definitions/${id}?saved=${typedCode ? "new-code" : "same-code"}`, 303)
      : c.html(await adminIngestedPage(demo, id, candidateCode), 201);
  });

  app.post("/admin/scoring/recover", adminLimit, async (c) => {
    const form = await readForm(c);
    const gate = await adminGate(c, form.adminCode);
    if (gate) return gate;
    const recovered = await worker.sweep(true);
    await appendAuditDurable(
      storage,
      {
        actor: "admin",
        action: "scoring_recover",
        sessionId: recovered.join(","),
        tenantId: GRANT_TENANT,
      },
      nowMs(),
    );
    return c.json({ recovered });
  });
  app.post("/admin/retention/prune", adminLimit, async (c) => {
    const form = await readForm(c);
    const gate = await adminGate(c, form.adminCode);
    if (gate) return gate;
    const report = await maintenance.run();
    return c.json({ deleted: report.deleted, scored: report.scored });
  });
  const checksFor = async (def: InterviewDefinition): Promise<MockCallChecks | null> =>
    def.mode === "mock-call"
      ? {
          hasScript: def.harness !== undefined || def.script !== undefined,
          ...lintDefinition(def),
          rehearsal: await rehearse(def),
        }
      : null;

  const definitionPage = async (
    c: Context,
    id: string,
    notice?: string,
    status: 200 | 409 | 422 = 200,
  ) => {
    const { summaries } = await definitionSummaries();
    const summary = summaries.find((entry) => entry.id === id);
    if (!summary) return c.notFound();
    const stored = summary.source === "storage" ? await store.get(id) : null;
    const definition = stored?.definition ?? repoDefinitions.get(id);
    if (!definition) return c.notFound();
    const candidateLink =
      summary.status === "active"
        ? `${publicOrigin(c)}/call?code=<candidate code>&definition=${id}`
        : null;
    return c.html(
      await adminDefinitionPage(
        demo,
        summary,
        JSON.stringify(definition, null, 2),
        candidateLink,
        await sessionSummaries(id),
        voiceHarnessOn(definition),
        await checksFor(definition),
        stored ? await store.review(id) : null,
        definitionRevision(definition),
        notice,
        definition.script
          ? {
              script: definition.script,
              on: aiCall(definition),
              check: (await scripts?.status(id)) ?? null,
            }
          : null,
      ),
      status,
    );
  };

  app.get("/admin/definitions/:id", async (c) => {
    const gate = await adminGate(c);
    if (gate) return gate;
    const saved = c.req.query("saved") ?? "";
    const notice = Object.hasOwn(SAVED_NOTICES, saved) ? SAVED_NOTICES[saved] : undefined;
    return definitionPage(c, c.req.param("id"), notice);
  });

  const setStatus = (status: "draft" | "active") => async (c: Context) => {
    const form = await readForm(c);
    const gate = await adminGate(c, form.adminCode);
    if (gate) return gate;
    const id = c.req.param("id");
    if (status === "active" && id) {
      const stored = await store.get(id);
      if (stored?.definition.mode === "mock-call") {
        const lint = lintDefinition(stored.definition);
        if (lint.errors.length > 0) {
          return (c.req.header("accept") ?? "").includes("text/html")
            ? definitionPage(c, id, "Not activated. The problems are listed below.", 422)
            : c.json({ error: "definition_lint", errors: lint.errors }, 422);
        }
      }
      if (stored?.definition.script && (await scripts?.status(id))?.status === "running") {
        return definitionPage(c, id, "Not activated yet. The AI is still testing its setup.", 422);
      }
      if (form.withoutScript !== "1" && (await store.review(id))?.refusedScript !== undefined) {
        return definitionPage(c, id, "Not activated. Its generated script was refused.", 422);
      }
    }
    const record = id ? await store.setStatus(id, status) : null;
    if (!record) return c.notFound();
    registry.edited(record);
    return c.redirect(`/admin/definitions/${id}${status === "active" ? "?saved=active" : ""}`, 303);
  };
  app.post("/admin/definitions/:id/activate", adminLimit, setStatus("active"));
  app.post("/admin/definitions/:id/deactivate", adminLimit, setStatus("draft"));

  app.get("/files/*", async (c) => {
    if (!isFileStore(storage)) return c.notFound();
    const key = c.req.path.slice("/files/".length);
    if (!storage.verify(key, c.req.query("exp") ?? "", c.req.query("sig") ?? "")) {
      return c.json({ error: "forbidden" }, 403);
    }
    const file = await storage.read(key);
    if (!file) return c.notFound();

    const total = file.bytes.byteLength;
    const headers = { "content-type": file.mime, "accept-ranges": "bytes" };
    const rangeHeader = c.req.header("range");
    if (rangeHeader === undefined) return new Response(file.bytes, { headers });
    const range = parseRange(rangeHeader, total);
    if (!range) {
      const unsatisfied = { ...headers, "content-range": `bytes */${total}` };
      return new Response(null, { status: 416, headers: unsatisfied });
    }
    const partial = {
      ...headers,
      "content-range": `bytes ${range.start}-${range.end}/${total}`,
    };
    return new Response(file.bytes.slice(range.start, range.end + 1), {
      status: 206,
      headers: partial,
    });
  });
}
