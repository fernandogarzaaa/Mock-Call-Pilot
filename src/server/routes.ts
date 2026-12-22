import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  appendAuditDurable,
  enqueueScoringDurable,
  loadUpload,
  putChunkDurable,
  recoverScoringDurable,
  runScoringDurable,
  uploadMissing,
  verifyRecordingMedia,
} from "../harness/durable.ts";
import { completionGate, harnessEnabled, parseManifest, splitSentences } from "../harness/gate.ts";
import { estimateManifestCost, summarizeManifest } from "../harness/metrics.ts";
import { validateFeedback } from "../harness/patterns.ts";
import { validateManifestEvents, verifyReviewerGrant } from "../harness/reliability.ts";
import { lintDefinition } from "../harness/router.ts";

import type { InterviewDefinition } from "../interviewer/definition.ts";
import { definitionLines } from "../interviewer/definition.ts";
import type { Interviewer } from "../interviewer/engine.ts";
import { FakeInterviewer, freshInterviewState, interviewTurnStep } from "../interviewer/engine.ts";
import type { DefinitionGenerator } from "../interviewer/generate.ts";
import {
  GenerationUnavailable,
  generateDefinition,
  slugify,
  UnavailableGenerator,
} from "../interviewer/generate.ts";
import type { ScoreCard, Scorer } from "../interviewer/score.ts";
import { attachEvidenceTimestamps, UnavailableScorer } from "../interviewer/score.ts";
import type { ResolvedDefinition } from "../interviewer/store.ts";
import {
  accessCodeMatchesHash,
  DefinitionRegistry,
  DefinitionStore,
} from "../interviewer/store.ts";
import { limitPassed, turnStep } from "../script/machine.ts";
import { splitSpeechText } from "../tts/chunk.ts";
import type {
  CallTurn,
  EndReason,
  LinePicker,
  ResolvedConfig,
  SessionState,
  Storage,
  Synthesizer,
  Transcriber,
  Transcript,
  TurnInput,
  VoiceOutcome,
} from "../types/index.ts";
import {
  ConfigError,
  PreconditionFailed,
  SynthesizeError,
  TranscribeError,
} from "../types/index.ts";
import {
  asSession,
  freshPractice,
  openingTurn,
  parsePracticeState,
  toPractice,
} from "./practice.ts";
import type { DefinitionSummary, SessionSummary } from "./views.ts";
import {
  adminDashboardPage,
  adminDefinitionPage,
  adminIngestedPage,
  adminNewPage,
  callShell,
  messagePage,
  recordingPage,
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
  interviewer?: Interviewer;
  scorer?: Scorer;
  /** Gates ingestion, activation and the dashboard. Unset disables admin routes. */
  adminCode?: string;
  generator?: DefinitionGenerator;
}

/** The two extra methods FsStorage offers for serving its own signed URLs. */
interface FileStore {
  verify(key: string, exp: string, sig: string): boolean;
  read(key: string): Promise<{ bytes: Uint8Array; mime: string } | null>;
}

interface TurnResult {
  text: string;
  ended: boolean;
  /** Interview question position after this turn, for the progress bar. Interviewer only. */
  progress?: { question: number; total: number };
  endReason?: EndReason;
  /** Authorizes /api/speech to speak this text when it is generated, not a script line. */
  speechToken?: string;
  /** Voice harness: prospect sentences for pipelined TTS queue. */
  sentences?: string[];
}

const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const MEGABYTE = 1024 * 1024;
const TURN_BODY_LIMIT = 2 * MEGABYTE;
const END_BODY_LIMIT = 25 * MEGABYTE;
const SPEECH_BODY_LIMIT = 4 * 1024;
const ADMIN_BODY_LIMIT = 256 * 1024;
const MAX_MATERIAL_LENGTH = 100_000;
const SESSION_LIST_CAP = 200;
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
  if (!def || def.mode !== "interviewer" || !state.interview) return undefined;
  const total = def.questions.length;
  return { question: Math.min(state.interview.questionIndex + 1, total), total };
}

const stateKey = (id: string) => `sessions/${id}/state.json`;
const transcriptKey = (id: string) => `sessions/${id}/transcript.json`;
const scoreCardKey = (id: string) => `sessions/${id}/scorecard.json`;

function codeMatches(expected: string, given: unknown): boolean {
  if (typeof given !== "string" || expected === "") return false;
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(given).digest();
  return timingSafeEqual(a, b);
}

/** Links follow the scheme the client used; Cloud Run reports it in X-Forwarded-Proto. */
function recordingUrl(c: Context, id: string): string {
  const url = new URL(c.req.url);
  const forwarded = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const scheme = forwarded === "https" || forwarded === "http" ? forwarded : url.protocol;
  return `${scheme.replace(":", "")}://${url.host}/r/${id}`;
}

/** The MIME type without parameters, so "audio/webm;codecs=opus" becomes "audio/webm". */
function baseMime(mime: string): string {
  return (mime.split(";")[0] ?? "").trim().toLowerCase();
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
): TurnResult {
  const isLast = state !== undefined && turn.index === state.turns.length - 1;
  let result: TurnResult;
  if (isLast && state.endReason !== undefined) {
    result = { text: turn.prospect.text, ended: true, endReason: state.endReason };
  } else {
    const line = config.script.lines.find((candidate) => candidate.id === turn.prospect.lineId);
    result =
      line?.endsCall === undefined
        ? { text: turn.prospect.text, ended: false }
        : { text: turn.prospect.text, ended: true, endReason: line.endsCall };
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
  const interviewer = deps.interviewer ?? new FakeInterviewer();
  const scorer = deps.scorer ?? new UnavailableScorer();
  const generator = deps.generator ?? new UnavailableGenerator();
  const adminCode = deps.adminCode ?? "";
  const signPractice = (state: unknown) =>
    ({
      ...(state as Record<string, unknown>),
      _sig: createHmac("sha256", speechSecret || "practice")
        .update(JSON.stringify(state))
        .digest("hex"),
    }) as never;
  const practiceSigOk = (raw: unknown): boolean => {
    try {
      const v = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (!v || typeof v !== "object") return false;
      const { _sig, ...rest } = v as Record<string, unknown>;
      if (typeof _sig !== "string") return false;
      const exp = createHmac("sha256", speechSecret || "practice")
        .update(JSON.stringify(rest))
        .digest("hex");
      return _sig.length === exp.length && timingSafeEqual(Buffer.from(_sig), Buffer.from(exp));
    } catch {
      return false;
    }
  };

  /** Repo definitions answer to the shared code; stored ones to their own code only. */
  const codeOpens = (resolved: ResolvedDefinition, given: unknown): boolean =>
    resolved.accessCodeHash
      ? accessCodeMatchesHash(resolved.accessCodeHash, given)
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
  const adminLimit = bodyLimit({ maxSize: ADMIN_BODY_LIMIT, onError: tooLarge });

  app.use("*", async (c, next) => {
    await next();
    c.header(
      "content-security-policy",
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; media-src 'self' blob:; connect-src 'self'; img-src 'self' data:",
    );
    c.header("strict-transport-security", "max-age=31536000; includeSubDomains");
  });
  app.get("/healthz", (c) => c.text("ok"));
  app.use("*", async (c, next) => {
    await next();
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
    c.header("cache-control", "no-store");
  });
  const rateBuckets = new Map<string, { count: number; reset: number }>();
  app.use("/api/*", async (c, next) => {
    const key = `${c.req.header("x-forwarded-for") ?? "local"}:${c.req.path.split("/").slice(0, 3).join("/")}`;
    const nowMs = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || bucket.reset < nowMs) rateBuckets.set(key, { count: 1, reset: nowMs + 60_000 });
    else if (++bucket.count > 600) return c.json({ error: "rate_limited" }, 429);
    await next();
  });
  app.get("/readyz", (c) => {
    const fakeInLive =
      config.mode === "live" &&
      (process.env.STT === "fake" || process.env.TTS === "fake" || process.env.PICKER === "fake");
    return fakeInLive
      ? c.json({ ready: false, reason: "fake_adapter_in_live" }, 503)
      : c.json({ ready: true });
  });

  app.get("/call", async (c) => {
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
          voiceHarness: harnessEnabled(deps.voiceHarnessDefinitions, def.id),
        }),
      );
    }
    if (!codeMatches(config.accessCode, c.req.query("code"))) {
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
      if (!codeOpens(resolved, fields.code)) return c.json({ error: "bad_code" }, 403);
      if (badName) return c.json({ error: "bad_name" }, 422);
      const def = resolved.definition;
      for (const key of await storage.list("sessions/")) {
        if (!key.endsWith("/state.json")) continue;
        const prior = await storage.getJson<SessionState>(key).catch(() => null);
        if (
          prior?.value.endedAt &&
          prior.value.name.toLowerCase() === name.toLowerCase() &&
          prior.value.interview?.definitionId === def.id
        )
          return c.json({ error: "final_already_completed" }, 409);
      }
      const state = freshInterviewState(
        def,
        id,
        name,
        now(),
        harnessEnabled(deps.voiceHarnessDefinitions, def.id),
      );
      await storage.putJson(stateKey(id), state, "0");
      return c.json(
        {
          id,
          maxCallMinutes: def.maxCallMinutes,
          openingText: state.turns[0]?.prospect.text ?? null,
          progress: interviewProgress(def, state),
        },
        201,
      );
    }
    if (!codeMatches(config.accessCode, fields.code)) return c.json({ error: "bad_code" }, 403);
    if (badName) return c.json({ error: "bad_name" }, 422);
    const opening = openingTurn(config.script);
    const state: SessionState = {
      id,
      name,
      stage: config.script.stages[0] ?? "d1_attention",
      usedObjections: [],
      turns: opening ? [opening] : [],
      startedAt: now().toISOString(),
    };
    await storage.putJson(stateKey(id), state, "0");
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
        ? (body as { code?: unknown; definitionId?: unknown })
        : {};
    if (given.definitionId !== undefined) {
      const resolved =
        typeof given.definitionId === "string" ? await registry.get(given.definitionId) : null;
      if (!resolved) return c.json({ error: "bad_definition" }, 422);
      if (!codeOpens(resolved, given.code)) return c.json({ error: "bad_code" }, 403);
      const def = resolved.definition;
      const state = toPractice(
        freshInterviewState(
          def,
          "practice",
          "practice",
          now(),
          harnessEnabled(deps.voiceHarnessDefinitions, def.id),
        ),
      );
      return c.json(
        {
          state: signPractice(state),
          maxCallMinutes: def.maxCallMinutes,
          openingText: state.turns[0]?.prospect.text ?? null,
          progress: interviewProgress(def, asSession(state)),
        },
        201,
      );
    }
    if (!codeMatches(config.accessCode, given.code)) return c.json({ error: "bad_code" }, 403);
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

  app.post("/api/practice/turn", turnLimit, async (c) => {
    const form = await readForm(c);
    const audio = await audioBytes(form);
    const clientMs = nonNegativeNumber(form.clientMs);
    const practice = practiceSigOk(form.state)
      ? parsePracticeState(form.state, config.script)
      : null;
    if (audio === null || clientMs === null || practice === null) {
      return c.json({ error: "bad_request" }, 422);
    }
    if (practice.endReason !== undefined) return c.json({ error: "ended" }, 409);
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
    if (!codeOk) return c.json({ error: "bad_code" }, 403);
    const maxMinutes = resolved ? resolved.definition.maxCallMinutes : config.maxCallMinutes;
    const input: TurnInput = limitPassed(state, maxMinutes, at)
      ? { text: "" }
      : await transcribe(transcriber, audio, mime);
    const step = resolved
      ? limitPassed(state, maxMinutes, at)
        ? {
            state: { ...state, endReason: "limit_reached" as EndReason },
            displayText: "",
            ended: true,
          }
        : await interviewTurnStep(
            resolved.definition,
            state,
            input,
            clientMs,
            interviewer,
            state.interview?.harnessEnabled ??
              harnessEnabled(deps.voiceHarnessDefinitions, resolved.definition.id),
          )
      : await turnStep(config.script, config.maxCallMinutes, state, input, clientMs, picker, at);
    const result: TurnResult & { state: ReturnType<typeof toPractice> } = {
      text: step.displayText,
      ended: step.ended,
      state: signPractice(toPractice(step.state)),
      progress: interviewProgress(resolved?.definition, step.state),
    };
    if (step.ended) result.endReason = step.state.endReason;
    if (step.displayText !== "" && !isScriptText(config, step.displayText, await activeDefs())) {
      result.speechToken = speechToken(speechSecret, step.displayText);
    }
    if (harnessEnabled(deps.voiceHarnessDefinitions, resolved?.definition.id)) {
      result.sentences = splitSentences(step.displayText);
    }
    return c.json(result);
  });

  // Speech: the prospect's line as audio. The page asks for it after a turn, so the text
  // shows at once and the voice follows. A failure here never breaks the call: the page
  // just shows the text.
  app.post("/api/speech", speechLimit, async (c) => {
    const form = await readForm(c);
    const codeOk =
      codeMatches(config.accessCode, form.code) || (await registry.codeOpensAny(form.code));
    if (!codeOk) return c.json({ error: "bad_code" }, 403);
    const text = typeof form.text === "string" ? form.text : "";
    const tokenOk =
      isScriptText(config, text, await activeDefs()) ||
      speechTokenMatches(speechSecret, text, form.token);
    if (!tokenOk) return c.json({ error: "bad_text" }, 422);
    const voice = form.voice === undefined ? "male" : form.voice;
    if (voice !== "male" && voice !== "female") return c.json({ error: "bad_voice" }, 422);
    // Long lines are spoken in chunks under the vendor cap. The page sends the full
    // authorized text plus a chunk index; the server splits and synthesizes that
    // chunk, so authorization always covers the whole line and nothing is truncated.
    const chunks = splitSpeechText(text);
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

  app.post("/api/s/:id/turn", turnLimit, async (c) => {
    const id = c.req.param("id");
    if (!ID_PATTERN.test(id)) return c.notFound();

    const form = await readForm(c);
    const audio = await audioBytes(form);
    const turnIndex = turnIndexOf(form.turnIndex);
    const clientMs = nonNegativeNumber(form.clientMs);
    if (audio === null || turnIndex === null || clientMs === null) {
      return c.json({ error: "bad_request" }, 422);
    }
    const mime = typeof form.mime === "string" && form.mime !== "" ? form.mime : "audio/webm";

    const loaded = await storage.getJson<SessionState>(stateKey(id));
    if (!loaded) return c.notFound();
    const { value: state, generation } = loaded;

    const stored = state.turns[turnIndex];
    if (stored)
      return c.json(storedResult(config, stored, state, speechSecret, await activeDefs()));
    if (state.endReason !== undefined) return c.json({ error: "ended" }, 409);
    if (turnIndex > state.turns.length) return c.json({ error: "gap" }, 409);

    const at = now();
    const def = state.interview
      ? (await registry.get(state.interview.definitionId))?.definition
      : undefined;
    if (state.interview && !def) return c.json({ error: "bad_definition" }, 422);
    const maxMinutes = def ? def.maxCallMinutes : config.maxCallMinutes;
    // Past the limit the step ends the call before using the input, so skip the vendor call.
    const input: TurnInput = limitPassed(state, maxMinutes, at)
      ? { text: "" }
      : await transcribe(transcriber, audio, mime);
    const step = def
      ? limitPassed(state, maxMinutes, at)
        ? {
            state: { ...state, endReason: "limit_reached" as EndReason },
            displayText: "",
            ended: true,
          }
        : await interviewTurnStep(
            def,
            state,
            input,
            clientMs,
            interviewer,
            harnessEnabled(deps.voiceHarnessDefinitions, def.id),
          )
      : await turnStep(config.script, config.maxCallMinutes, state, input, clientMs, picker, at);

    try {
      await storage.putJson(stateKey(id), step.state, generation);
    } catch (error) {
      if (!(error instanceof PreconditionFailed)) throw error;
      const again = await storage.getJson<SessionState>(stateKey(id));
      const winner = again?.value.turns[turnIndex];
      if (winner)
        return c.json(storedResult(config, winner, again?.value, speechSecret, await activeDefs()));
      console.warn(JSON.stringify({ event: "conflict", session: id, detail: error.message }));
      return c.json({ error: "conflict" }, 409);
    }

    const last = step.state.turns[step.state.turns.length - 1];
    if (last?.fallbackCause !== undefined && last.index === turnIndex) {
      const entry = { event: "fallback", session: id, cause: last.fallbackCause };
      console.warn(JSON.stringify(entry));
    }
    const result: TurnResult = {
      text: step.displayText,
      ended: step.ended,
      progress: interviewProgress(def, step.state),
    };
    if (step.ended) result.endReason = step.state.endReason;
    if (step.displayText !== "" && !isScriptText(config, step.displayText, await activeDefs())) {
      result.speechToken = speechToken(speechSecret, step.displayText);
    }
    if (harnessEnabled(deps.voiceHarnessDefinitions, def?.id)) {
      result.sentences = splitSentences(step.displayText);
    }
    return c.json(result);
  });

  app.post("/api/s/:id/end", endLimit, async (c) => {
    const id = c.req.param("id");
    if (!ID_PATTERN.test(id)) return c.notFound();

    let loaded = await storage.getJson<SessionState>(stateKey(id));
    if (!loaded) return c.notFound();
    if (loaded.value.audio) return c.json({ url: recordingUrl(c, id) });

    const form = await readForm(c);
    const audio = await audioBytes(form);
    const mime = typeof form.mime === "string" ? baseMime(form.mime) : "";
    const extension = AUDIO_EXTENSIONS.get(mime);
    if (audio === null || extension === undefined) return c.json({ error: "bad_audio" }, 422);

    // One re-read covers a /turn or a second /end landing between our read and write.
    for (let attempt = 0; attempt < 2; attempt++) {
      const { value: state, generation } = loaded;
      const at = now();
      const endReason = decideEndReason(state, form.reason, config.maxCallMinutes, at);
      if (endReason === null) return c.json({ error: "bad_reason" }, 422);

      const voice = parseVoiceOutcomes(form.voice);
      const manifest = estimateManifestCost(parseManifest(form.manifest));
      const harnessOn = harnessEnabled(deps.voiceHarnessDefinitions, state.interview?.definitionId);
      const finalTurnIndex = state.turns.length - 1;
      const finalOutcome = voice.find((outcome) => outcome.turnIndex === finalTurnIndex);
      const prospectAudioEarly = await audioBytes(form, "prospectAudio");
      const manifestCheck = validateManifestEvents(manifest);
      const mediaCheck = verifyRecordingMedia(audio, mime);
      const baseCompletion = harnessOn
        ? completionGate({
            finalLinePlayed: finalOutcome?.status === "played",
            candidateConfirmed: form.candidateConfirmed === "true",
            manifest,
            voiceOutcomes: voice,
            finalTurnIndex,
            dualTrackPresent: Boolean(prospectAudioEarly && prospectAudioEarly.length > 0),
          })
        : null;
      const completion = baseCompletion
        ? {
            complete: baseCompletion.complete && manifestCheck.ok && mediaCheck.ok,
            reasons: [...baseCompletion.reasons, ...manifestCheck.reasons, ...mediaCheck.reasons],
          }
        : null;
      const audioKey = `sessions/${id}/audio.${extension}`;
      const endedAt = at.toISOString();
      const transcript: Transcript = {
        id,
        name: state.name,
        startedAt: state.startedAt,
        endedAt,
        endReason,
        turns: state.turns,
        ...(voice.length > 0 ? { voice } : {}),
        ...(manifest.length > 0 ? { manifest } : {}),
        ...(completion
          ? { harnessComplete: completion.complete, harnessIncompleteReasons: completion.reasons }
          : {}),
        ...(manifest.length > 0 ? { harnessMetrics: summarizeManifest(manifest) } : {}),
      };
      if (state.interview) transcript.definitionId = state.interview.definitionId;
      await storage.put(audioKey, audio, mime);
      const prospectAudio = prospectAudioEarly;
      let prospectAudioRef: { key: string; mime: string } | undefined;
      if (prospectAudio && prospectAudio.length > 0) {
        const prospectKey = `sessions/${id}/prospect-audio.${extension}`;
        await storage.put(prospectKey, prospectAudio, mime);
        prospectAudioRef = { key: prospectKey, mime };
      }
      const existing = await storage.getJson<Transcript>(transcriptKey(id));
      try {
        await storage.putJson(transcriptKey(id), transcript, existing?.generation ?? "0");
        const ended: SessionState = {
          ...state,
          audio: { key: audioKey, mime },
          ...(voice.length > 0 ? { voice } : {}),
          ...(manifest.length > 0 ? { manifest } : {}),
          ...(completion ? { harnessComplete: completion.complete } : {}),
          ...(manifest.length > 0 ? { harnessMetrics: summarizeManifest(manifest) } : {}),
          ...(prospectAudioRef ? { prospectAudio: prospectAudioRef } : {}),
          endReason,
          endedAt,
        };
        await storage.putJson(stateKey(id), ended, generation);
        if (state.interview) {
          const def = (await registry.get(state.interview.definitionId))?.definition;
          if (def && (!completion || completion.complete)) {
            await recoverScoringDurable(storage).catch(() => []);
            await enqueueScoringDurable(storage, id, true);
            await runScoringDurable(storage, id, async () => {
              const card = attachEvidenceTimestamps(
                await scorer.score(def, state.turns),
                manifest.map((entry) =>
                  entry.speaker === "candidate" && !entry.text
                    ? { ...entry, text: state.turns[entry.turnIndex]?.candidateText ?? "" }
                    : entry,
                ),
              );
              const existingCard = await storage.getJson<ScoreCard>(scoreCardKey(id));
              await storage.putJson(scoreCardKey(id), card, existingCard?.generation ?? "0");
            });
          }
        }
        return c.json({
          url: recordingUrl(c, id),
          ...(harnessOn && manifest.length > 0
            ? {
                receipt: completion?.complete ? "verified" : "incomplete",
                ...(completion && !completion.complete
                  ? { incompleteReasons: completion.reasons }
                  : {}),
              }
            : {}),
        });
      } catch (error) {
        if (!(error instanceof PreconditionFailed)) throw error;
        loaded = await storage.getJson<SessionState>(stateKey(id));
        if (!loaded) return c.notFound();
        if (loaded.value.audio) return c.json({ url: recordingUrl(c, id) });
      }
    }
    console.warn(JSON.stringify({ event: "conflict", session: id, detail: "end not saved" }));
    return c.json({ error: "conflict" }, 409);
  });

  app.post("/api/feedback", async (c) => {
    const feedback = validateFeedback(await c.req.json().catch(() => null));
    if (!feedback) return c.json({ error: "bad_feedback" }, 422);
    const key = `reliability/feedback/${feedback.sessionId}.json`;
    const existing = await storage.getJson(key);
    await storage.putJson(key, feedback, existing?.generation ?? "0");
    return c.json({ ok: true });
  });

  app.post("/api/uploads/:uploadId/chunks/:index", async (c) => {
    const chunkCode = c.req.header("x-access-code");
    if (!(codeMatches(config.accessCode, chunkCode) || (await registry.codeOpensAny(chunkCode))))
      return c.json({ error: "bad_code" }, 403);
    if (!(codeMatches(config.accessCode, chunkCode) || (await registry.codeOpensAny(chunkCode))))
      return c.json({ error: "bad_code" }, 403);
    const uploadId = c.req.param("uploadId");
    const index = Number(c.req.param("index"));
    const total = Number(c.req.header("x-total-chunks") ?? "0");
    const digest = c.req.header("x-chunk-sha256") ?? "";
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      total <= 0 ||
      total > 64 ||
      index >= total ||
      !/^[a-zA-Z0-9_.-]{1,80}$/.test(uploadId)
    )
      return c.json({ error: "bad_chunk" }, 422);
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.byteLength > 512 * 1024) return c.json({ error: "chunk_too_large" }, 413);
    try {
      const result = await putChunkDurable(storage, uploadId, total, index, bytes, digest);
      return c.json(result);
    } catch {
      return c.json({ error: "chunk_rejected" }, 422);
    }
  });

  app.get("/api/uploads/:uploadId", async (c) => {
    const upload = await loadUpload(storage, c.req.param("uploadId"));
    if (!upload) return c.json({ error: "unknown_upload" }, 404);
    const missing = uploadMissing(upload);
    return c.json({
      missing,
      abandoned: Date.now() - upload.createdAt > 86_400_000 && missing.length > 0,
    });
  });

  const reviewerGate = async (c: Context) => {
    const token = c.req.query("reviewer");
    if (!token)
      return process.env.REQUIRE_RECORDING_AUTH === "1"
        ? c.json({ error: "reviewer_denied", reason: "auth_required" }, 403)
        : null;
    const secret = process.env.REVIEWER_GRANT_SECRET ?? "";
    if (!secret) return c.json({ error: "reviewer_denied", reason: "secret_unset" }, 403);
    const check = verifyReviewerGrant(token, secret, {
      tenantId: c.req.query("tenant") ?? "",
      sessionId: c.req.param("id") ?? "",
      revision: c.req.query("revision") ?? "",
    });
    if (!check.ok) return c.json({ error: "reviewer_denied", reason: check.reason }, 403);
    await appendAuditDurable(storage, {
      actor: check.grant?.reviewer ?? "unknown",
      action: "read",
      sessionId: c.req.param("id") ?? "",
      tenantId: check.grant?.tenantId ?? "",
    });
    return null;
  };
  app.get("/r/:id", async (c) => {
    const reviewerToken = c.req.query("reviewer");
    if (reviewerToken) {
      const secret = process.env.REVIEWER_GRANT_SECRET ?? "";
      if (!secret) return c.json({ error: "reviewer_denied", reason: "secret_unset" }, 403);
      const check = verifyReviewerGrant(reviewerToken, secret, {
        tenantId: c.req.query("tenant") ?? "",
        sessionId: c.req.param("id"),
        revision: c.req.query("revision") ?? "",
      });
      if (!check.ok) return c.json({ error: "reviewer_denied", reason: check.reason }, 403);
      await appendAuditDurable(storage, {
        actor: check.grant?.reviewer ?? "unknown",
        action: "read",
        sessionId: c.req.param("id"),
        tenantId: check.grant?.tenantId ?? "",
      });
    }
    const id = c.req.param("id");
    if (!ID_PATTERN.test(id)) return c.notFound();
    const loaded = await storage.getJson<SessionState>(stateKey(id));
    if (!loaded) return c.notFound();
    if (!loaded.value.audio) {
      const waiting = await messagePage("Call in progress", "Check back after the call.", demo);
      return c.html(waiting);
    }
    const card = loaded.value.interview ? await storage.getJson<ScoreCard>(scoreCardKey(id)) : null;
    return c.html(await recordingPage(loaded.value, demo, card?.value ?? null));
  });

  app.get("/r/:id/scorecard.json", async (c) => {
    const gate = await reviewerGate(c);
    if (gate) return gate;
    const id = c.req.param("id");
    if (!ID_PATTERN.test(id)) return c.notFound();
    const loaded = await storage.getJson<ScoreCard>(scoreCardKey(id));
    if (!loaded) return c.notFound();
    return c.json(loaded.value);
  });

  app.get("/r/:id/audio", async (c) => {
    const gate = await reviewerGate(c);
    if (gate) return gate;
    const id = c.req.param("id");
    if (!ID_PATTERN.test(id)) return c.notFound();
    const loaded = await storage.getJson<SessionState>(stateKey(id));
    if (!loaded?.value.audio) return c.notFound();
    return c.redirect(await storage.readUrl(loaded.value.audio.key, AUDIO_URL_TTL_SEC), 302);
  });

  app.get("/r/:id/prospect-audio", async (c) => {
    const gate = await reviewerGate(c);
    if (gate) return gate;
    const id = c.req.param("id");
    if (!ID_PATTERN.test(id)) return c.notFound();
    const loaded = await storage.getJson<SessionState>(stateKey(id));
    if (!loaded?.value.prospectAudio) return c.notFound();
    return c.redirect(
      await storage.readUrl(loaded.value.prospectAudio.key, AUDIO_URL_TTL_SEC),
      302,
    );
  });

  app.get("/r/:id/transcript.json", async (c) => {
    const gate = await reviewerGate(c);
    if (gate) return gate;
    const id = c.req.param("id");
    if (!ID_PATTERN.test(id)) return c.notFound();
    const loaded = await storage.getJson<Transcript>(transcriptKey(id));
    if (!loaded) return c.notFound();
    return c.json(loaded.value);
  });

  // Admin: ingestion, activation and the reviewer dashboard. ADMIN_CODE gates all of
  // it; unset means the routes answer 503 and the candidate surface runs alone.
  const adminGate = async (c: Context, given: unknown) => {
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
    const cookie = c.req.header("cookie") ?? "";
    const cookieCode = cookie.match(/(?:^|; )admin_code=([^;]+)/)?.[1];
    if (!adminOk(given) && !adminOk(cookieCode ? decodeURIComponent(cookieCode) : undefined)) {
      return c.html(await messagePage("Admin code needed", "Check the admin link.", demo), 403);
    }
    if (adminOk(given))
      c.header(
        "set-cookie",
        `admin_code=${encodeURIComponent(String(given))}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=3600`,
      );
    return null;
  };

  const sessionSummaries = async (definitionId?: string): Promise<SessionSummary[]> => {
    const keys = (await storage.list("sessions/"))
      .filter((key) => key.endsWith("/state.json"))
      .slice(-SESSION_LIST_CAP);
    const summaries: SessionSummary[] = [];
    for (const key of keys) {
      const loaded = await storage.getJson<SessionState>(key);
      if (!loaded) continue;
      const state = loaded.value;
      if (definitionId !== undefined && state.interview?.definitionId !== definitionId) continue;
      const card = state.interview
        ? await storage.getJson<ScoreCard>(scoreCardKey(state.id))
        : null;
      summaries.push({
        id: state.id,
        name: state.name,
        startedAt: state.startedAt,
        endedAt: state.endedAt,
        definitionId: state.interview?.definitionId,
        mode: state.interview ? (state.interview.mode ?? "interviewer") : "mock-call",
        overallScore: card?.value.overallScore ?? null,
        recommendation: card?.value.recommendation ?? null,
        hasAudio: state.audio !== undefined,
      });
    }
    return summaries.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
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
    const gate = await adminGate(c, c.req.query("code"));
    if (gate) return gate;
    const { summaries, broken } = await definitionSummaries();
    return c.html(
      await adminDashboardPage(demo, adminCode, summaries, broken, await sessionSummaries()),
    );
  });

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
    const loaded = await storage.getJson<ScoreCard>(scoreCardKey(id));
    if (!loaded) return c.notFound();
    const override = {
      recommendation,
      note: typeof form.note === "string" ? form.note.slice(0, 500) : "",
      by: typeof form.by === "string" ? form.by.slice(0, 80) : "reviewer",
    } as const;
    await storage.putJson(
      scoreCardKey(id),
      { ...loaded.value, humanOverride: override },
      loaded.generation,
    );
    return c.json({ ok: true, humanOverride: override });
  });

  app.get("/admin/new", async (c) => {
    const gate = await adminGate(c, c.req.query("code"));
    if (gate) return gate;
    return c.html(await adminNewPage(demo, adminCode));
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
    if (problems.length > 0) return c.html(await adminNewPage(demo, adminCode, problems), 422);

    const id = `${clientSlug}-${slugify(role)}`;
    let definition: InterviewDefinition;
    try {
      definition = await generateDefinition(generator, {
        id,
        clientSlug,
        clientName,
        role,
        mode: mode as "interviewer" | "mock-call",
        material,
      });
    } catch (error) {
      if (error instanceof GenerationUnavailable) {
        return c.html(await adminNewPage(demo, adminCode, [error.message]), 503);
      }
      if (error instanceof ConfigError) {
        return c.html(await adminNewPage(demo, adminCode, error.problems), 422);
      }
      throw error;
    }
    const candidateCode = field("candidateCode") || randomBytes(9).toString("base64url");
    try {
      await store.saveDraft(definition, candidateCode, material);
    } catch (error) {
      if (error instanceof ConfigError) {
        return c.html(await adminNewPage(demo, adminCode, error.problems), 409);
      }
      throw error;
    }
    registry.invalidate();
    return c.html(await adminIngestedPage(demo, adminCode, id, candidateCode), 201);
  });

  app.post("/admin/scoring/recover", adminLimit, async (c) => {
    const form = await readForm(c);
    const gate = await adminGate(c, form.adminCode);
    if (gate) return gate;
    const recovered = await recoverScoringDurable(storage);
    await appendAuditDurable(storage, {
      actor: "admin",
      action: "scoring_recover",
      sessionId: recovered.join(","),
      tenantId: "",
    });
    return c.json({ recovered });
  });
  app.post("/admin/retention/prune", adminLimit, async (c) => {
    const form = await readForm(c);
    const gate = await adminGate(c, form.adminCode);
    if (gate) return gate;
    const { pruneRetention } = await import("../harness/durable.ts");
    const deleted = await pruneRetention(storage, Date.now());
    await appendAuditDurable(storage, {
      actor: "admin",
      action: "retention_prune",
      sessionId: String(deleted.length),
      tenantId: "",
    });
    return c.json({ deleted: deleted.length });
  });
  app.get("/admin/definitions/:id", async (c) => {
    const gate = await adminGate(c, c.req.query("code"));
    if (gate) return gate;
    const id = c.req.param("id");
    const { summaries } = await definitionSummaries();
    const summary = summaries.find((entry) => entry.id === id);
    if (!summary) return c.notFound();
    const stored = summary.source === "storage" ? await store.get(id) : null;
    const definition = stored?.definition ?? repoDefinitions.get(id);
    if (!definition) return c.notFound();
    const url = new URL(c.req.url);
    const candidateLink =
      summary.status === "active"
        ? `${url.origin}/call?code=<candidate code>&definition=${id}`
        : null;
    return c.html(
      await adminDefinitionPage(
        demo,
        adminCode,
        summary,
        JSON.stringify(definition, null, 2),
        candidateLink,
        await sessionSummaries(id),
      ),
    );
  });

  const setStatus = (status: "draft" | "active") => async (c: Context) => {
    const form = await readForm(c);
    const gate = await adminGate(c, form.adminCode);
    if (gate) return gate;
    const id = c.req.param("id");
    if (status === "active" && id) {
      const stored = await store.get(id);
      if (stored && stored.definition.mode === "mock-call") {
        const lint = lintDefinition(stored.definition);
        if (lint.errors.length > 0)
          return c.json({ error: "definition_lint", errors: lint.errors }, 422);
      }
    }
    const record = id ? await store.setStatus(id, status) : null;
    if (!record) return c.notFound();
    registry.invalidate();
    return c.redirect(`/admin/definitions/${id}?code=${adminCode}`, 303);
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
