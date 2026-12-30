export type Stage = "d1_attention" | "d2_lawsuit" | "fleet_check" | "d3_pitch" | "d4_schedule";
export type EndReason =
  | "booked"
  | "prospect_ended"
  | "limit_reached"
  | "candidate_ended"
  | "interview_complete";
export type FallbackCause =
  | "stt_error"
  | "stt_timeout"
  | "empty"
  | "picker_error"
  | "picker_timeout"
  | "picker_refusal"
  | "picker_invalid_id";
export const VENDOR_CAUSES: readonly FallbackCause[] = [
  "stt_error",
  "stt_timeout",
  "picker_error",
  "picker_timeout",
  "picker_refusal",
];

export interface Line {
  id: string;
  stage: Stage;
  text: string;
  nextStage: Stage;
  approved: boolean;
  endsCall?: "booked" | "prospect_ended";
}
export interface Objection {
  id: string;
  prospectLine: string;
  callerReply: string;
  allowedStages: Stage[];
  approved: boolean;
}
export interface Persona {
  firstName: string | null;
  companyName: string | null;
  fleetSize: number | null;
}
export interface ScriptConfig {
  persona: Persona;
  stages: Stage[];
  lines: Line[];
  objections: Objection[];
  fallbackLine: { text: string; approved: boolean };
}

export interface PilotGaps {
  interviewFlow: string | null;
  testWindow: string | null;
  retentionDays: number | null;
  sourceLiveTest: string | null;
  taskInstructions: string | null;
  callerCompanyName: string | null;
  maxCallMinutes: number | null;
}
export interface PilotSettings {
  recordingNotice: string;
  clientDetails: string;
  demoMaxCallMinutes: number;
}
export interface PilotConfig {
  gaps: PilotGaps;
  settings: PilotSettings;
}

/** Produced by loadConfig: everything already substituted, ready to display. */
export interface ResolvedConfig {
  mode: "live" | "demo";
  /** Persona tokens already filled in every text. */
  script: ScriptConfig;
  maxCallMinutes: number;
  /** True when maxCallMinutes came from settings.demoMaxCallMinutes. */
  maxCallMinutesIsDemo: boolean;
  /** {retentionDays} filled. */
  noticeText: string;
  clientDetails: string;
  /** {callerCompanyName} filled. */
  taskInstructions: string;
  accessCode: string;
  retentionDays?: number;
}

export interface CallTurn {
  /** 0-based; the next expected index equals turns.length. */
  index: number;
  /** Milliseconds since Start, measured by the page. */
  clientMs: number;
  /** "" when not understood. */
  candidateText: string;
  fallbackCause?: FallbackCause;
  echo?: boolean;
  cutIn?: boolean;
  silent?: boolean;
  meaning?: string;
  aiFailed?: boolean;
  prospect: { lineId: string | null; text: string; callerReply?: string };
}
/** Where an interview session sits in its definition. Absent for mock-call sessions. */
export interface InterviewProgress {
  definitionId: string;
  definitionVersion?: number;
  /** Definition mode at session start, so the dashboard reads right even after deactivation. */
  mode?: "interviewer" | "mock-call";
  /** Index of the question being asked. Equals questions.length once the closing was said. */
  questionIndex: number;
  /** Follow-ups already spent on the current question. Never exceeds its budget. */
  followUpsUsed: number;
  /** Mock-call intent bank items already raised or answered, any order. */
  raisedBankIds?: string[];
  handledBankIds?: string[];
  emptyTurns?: number;
  confirmPending?: boolean;
  openBankIds?: string[];
  reaskedBankIds?: string[];
  askedBankIds?: string[];
  currentBankId?: string;
  slot?: { day?: string; time?: string };
  awaitingSlot?: boolean;
  weakTurns?: number;
  introduced?: boolean;
  pitched?: boolean;
  asked?: boolean;
  agreed?: boolean;
  explained?: boolean;
  purposeAsked?: boolean;
  inviteSent?: boolean;
  sendOver?: boolean;
  onceIds?: string[];
  driftTurns?: number;
  chatTurns?: number;
  offered?: string;
  calledOff?: boolean;
  figureTurns?: number;
  materialTurns?: number;
  pushyTurns?: number;
  confirmedTurnIndex?: number;
  harnessEnabled?: boolean;
  scriptCall?: boolean;
}

/** What happened when the page tried to speak one prospect line. Recorded per turn so a
 *  text-only line is visible on the recording page instead of silent. */
export interface VoiceOutcome {
  /** Turn index the line belongs to (0 is the opening). */
  turnIndex: number;
  status: "played" | "failed" | "interrupted";
  /** Chunks the line was split into for the vendor cap. */
  chunks: number;
  /** Milliseconds from speech request to first audio ready, when measured. */
  fetchMs?: number;
  /** Milliseconds of playback, when it played. */
  playMs?: number;
  /** Short failure reason, for example "tts_502", "network", "autoplay", "timeout". */
  reason?: string;
}

export interface TurnManifestEntry {
  turnIndex: number;
  speaker: "candidate" | "prospect";
  text: string;
  startMs: number;
  endMs: number;
  interrupted?: boolean;
  latency?: {
    speechEndToFirstAudioMs?: number;
    endpointMs?: number;
    turnMs?: number;
    sttMs?: number;
    replyMs?: number;
    headStartMs?: number;
    firstWordsMs?: number;
    saveMs?: number;
    voiceWaitMs?: number;
    serverMs?: number;
    voiceMs?: number;
    falseEndpoint?: boolean;
    bargeInStopMs?: number;
  };
  cost?: { sttUsd?: number; brainUsd?: number; ttsUsd?: number };
}

export interface RecordingCheck {
  decodedBy: "server" | "browser" | "none";
  durationMs?: number;
  silentTurns?: number[];
  missingProspectTurns?: number[];
  silentCandidateTurns?: number[];
}

export interface BuildStamp {
  commit: string | null;
  stt: string;
  tts: string;
  prospect: string;
}

export interface SessionState {
  id: string;
  name: string;
  stage: Stage;
  interview?: InterviewProgress;
  accessCodeHash?: string;
  usedObjections: string[];
  turns: CallTurn[];
  startedAt: string;
  endedAt?: string;
  endReason?: EndReason;
  audio?: { key: string; mime: string };
  /** Per-line voice outcomes reported by the page at upload. */
  voice?: VoiceOutcome[];
  /** Voice-harness turn manifest with timestamps and latency stages. */
  manifest?: TurnManifestEntry[];
  harnessComplete?: boolean;
  harnessIncompleteReasons?: string[];
  harnessMetrics?: {
    turns: number;
    latencyP50Ms: number | null;
    latencyP95Ms: number | null;
    interruptions: number;
    falseEndpoints: number;
    estimatedCostUsd: number;
    recordingComplete: boolean;
  };
  prospectAudio?: { key: string; mime: string };
  harness?: boolean;
  confirmedTurnIndex?: number;
  recordingCheck?: RecordingCheck;
  duplicateFinal?: boolean;
  line?: "held" | "dropped" | "unconfirmed";
  lineQuietMs?: number;
  attempt?: number;
  build?: BuildStamp;
}

/** Served at GET /r/:id/transcript.json. */
export interface Transcript {
  id: string;
  name: string;
  /** Set for interview sessions: which client definition ran. */
  definitionId?: string;
  startedAt: string;
  endedAt: string;
  endReason: EndReason;
  turns: CallTurn[];
  voice?: VoiceOutcome[];
  manifest?: TurnManifestEntry[];
  harnessComplete?: boolean;
  harnessIncompleteReasons?: string[];
  harnessMetrics?: {
    turns: number;
    latencyP50Ms: number | null;
    latencyP95Ms: number | null;
    interruptions: number;
    falseEndpoints: number;
    estimatedCostUsd: number;
    recordingComplete: boolean;
  };
  prospectAudio?: { key: string; mime: string };
  confirmedTurnIndex?: number;
  recordingCheck?: RecordingCheck;
  line?: SessionState["line"];
}
export type TurnBase = Pick<CallTurn, "index" | "clientMs" | "candidateText">;

export interface Storage {
  put(key: string, bytes: Uint8Array, mime: string): Promise<void>;
  getJson<T>(key: string): Promise<{ value: T; generation: string } | null>;
  /** ifGeneration "0" means create only if absent. Returns the new generation. Throws PreconditionFailed. */
  putJson(key: string, value: unknown, ifGeneration: string): Promise<string>;
  readUrl(key: string, ttlSec: number): Promise<string>;
  /** Every key under a prefix, sorted. Dashboard and definition listing read through this. */
  list(prefix: string): Promise<string[]>;
  delete?(key: string): Promise<void>;
  read?(key: string): Promise<{ bytes: Uint8Array; mime: string } | null>;
  mediaOrigin?: string;
}

export type TurnInput = { text: string } | { sttError: "stt_error" | "stt_timeout" };
export interface Transcriber {
  transcribe(audio: Uint8Array, mime: string): Promise<string>;
}
/** Which prospect voice the candidate chose. Male is the default. */
export type VoiceChoice = "male" | "female";
/** Turns a prospect line into spoken audio. The voice only ever speaks script text. */
export interface Synthesizer {
  synthesize(text: string, voice?: VoiceChoice): Promise<{ audio: Uint8Array; mime: string }>;
}
export interface PickInput {
  stage: Stage;
  /** Completed turns only, at most 6, oldest first. */
  recentTurns: CallTurn[];
  /** What the candidate just said (non-empty). */
  candidateText: string;
  allowed: { id: string; text: string }[];
  /** Stages the prospect may move to next, including the current stage (stay). */
  allowedNextStages: Stage[];
}
/** What a picker returns: a script line id, or a generated reply with its next stage. */
export type PickResult =
  | { lineId: string }
  | { text: string; nextStage: Stage; endReason?: "booked" | "prospect_ended" };
export interface LinePicker {
  pick(input: PickInput): Promise<PickResult>;
}

export class PreconditionFailed extends Error {}
export class NotFound extends Error {}
export class PickerError extends Error {
  readonly kind: "picker_error" | "picker_timeout" | "picker_refusal";
  constructor(kind: PickerError["kind"]) {
    super(kind);
    this.kind = kind;
  }
}
export class TranscribeError extends Error {
  readonly kind: "stt_error" | "stt_timeout";
  /** What the vendor answered, for the server log only. Never shown to a candidate. */
  readonly detail: string;
  constructor(kind: TranscribeError["kind"], detail = "") {
    super(kind);
    this.kind = kind;
    this.detail = detail;
  }
}
export class SynthesizeError extends Error {
  readonly kind: "tts_error" | "tts_timeout";
  /** What the vendor answered, for the server log only. Never shown to a candidate. */
  readonly detail: string;
  constructor(kind: SynthesizeError["kind"], detail = "") {
    super(kind);
    this.kind = kind;
    this.detail = detail;
  }
}
export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join("\n"));
    this.problems = problems;
  }
}
