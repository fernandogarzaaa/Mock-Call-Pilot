import { sentencesOf } from "../tts/chunk.ts";
import type { TurnManifestEntry } from "../types/index.ts";
/**
 * Deterministic voice-harness gate. The model phrases, code decides what may be
 * spoken. Every prospect sentence is checked before TTS: no early agreement,
 * Gary guardrails (no invented figures, no coaching, short replies), and the
 * required objections must be raised before any booking language.
 */
export interface HarnessProfile {
  id: string;
  requiredObjections: readonly string[];
  maxWords: number;
  strictFigures: boolean;
}

export const JOHAN_PROFILE: HarnessProfile = {
  id: "johan",
  requiredObjections: ["busy", "already_have_gps", "send_information", "need_to_think"],
  maxWords: 45,
  strictFigures: false,
};

const AGREE =
  /\b(booked|agree|agreed|scheduled|that works|works for me|sounds good|let'?s do it|i can do that)\b/i;
const MEETING_TALK = /\b(book|schedule|20 minutes?|twenty minutes?|meeting|invite)\b/i;
const DECLINES = /\b(not|no|never|before|until|without|\w+n'?t)\b/i;
const FIGURE =
  /\$\s?\d|\b\d{3,}\b[^.]{0,24}\b(bills|dollars|residents|customers)\b|(?<!\b(?:few|couple|couple of|several) )\b(hundred|thousand|million)\b[^.]{0,24}\b(bills|dollars|residents|customers)\b/i;
const COACHING = /\b(you should|try saying|good answer|well done|as a candidate|your score)\b/i;

export const splitSentences = sentencesOf;

export interface GateResult {
  allowed: boolean;
  violations: string[];
}

export function checkSentence(
  profile: HarnessProfile,
  sentence: string,
  opts: { canClose: boolean },
): GateResult {
  const violations: string[] = [];
  if (sentence.split(/\s+/).filter(Boolean).length > profile.maxWords) {
    violations.push("reply_too_long");
  }
  const declines = DECLINES.test(sentence);
  const asks = sentence.trim().endsWith("?");
  if (
    !opts.canClose &&
    !declines &&
    (AGREE.test(sentence) || (MEETING_TALK.test(sentence) && !asks))
  ) {
    violations.push("early_agreement");
  }
  if (profile.strictFigures && FIGURE.test(sentence)) violations.push("invented_figure");
  if (COACHING.test(sentence)) violations.push("coaching");
  return { allowed: violations.length === 0, violations };
}

/** Check a full prospect reply sentence by sentence. First violation blocks speech. */
export function checkReply(
  profile: HarnessProfile,
  text: string,
  opts: { canClose: boolean },
): GateResult {
  const violations: string[] = [];
  if (text.split(/\s+/).filter(Boolean).length > profile.maxWords) {
    violations.push("reply_too_long");
  }
  for (const sentence of splitSentences(text)) {
    violations.push(...checkSentence(profile, sentence, opts).violations);
  }
  return { allowed: violations.length === 0, violations };
}

/** Per-definition flag: VOICE_HARNESS_DEFINITIONS is a comma list of definition
 *  ids, or "pilot" for the script mock call, or "*" for all. Empty means off,
 *  which is the rollback state: Track 1 flow exactly. */
export function harnessEnabled(
  flagValue: string | undefined,
  definitionId: string | undefined,
): boolean {
  if (!flagValue) return false;
  const enabled = flagValue
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (enabled.includes("*")) return true;
  return enabled.includes(definitionId ?? "pilot");
}

export type { TurnManifestEntry };

export interface CompletionCheck {
  complete: boolean;
  reasons: string[];
}

/** Scoring runs only when the final line played, candidate confirmation was
 *  captured, and both voices are present in the manifest. */
/** A line cut off sooner than this was not heard. */
const HEARD_MS = 1000;

/** Someone who stops to think cuts the reply off once or twice, then hears the next one. */
const THINKING_CUTS = 2;

function hardlyHeard(
  turns: number[],
  outcomes: { turnIndex: number; status: string; playMs?: number }[],
): boolean {
  const cut = new Set(
    outcomes
      .filter(({ status, playMs }) => status === "interrupted" && (playMs ?? 0) < HEARD_MS)
      .map(({ turnIndex }) => turnIndex),
  );
  let heard = 0;
  let missed = 0;
  let run = 0;
  for (const turn of turns) {
    if (cut.has(turn)) {
      run++;
      continue;
    }
    if (run > THINKING_CUTS) missed += run;
    run = 0;
    heard++;
  }
  return missed + run > heard;
}

export function completionGate(input: {
  finalLinePlayed: boolean;
  candidateConfirmed: boolean;
  manifest: TurnManifestEntry[];
  voiceOutcomes?: { turnIndex: number; status: string; playMs?: number }[];
  finalTurnIndex?: number;
  dualTrackPresent?: boolean;
  confirmedTurnIndex?: number | null;
  booked?: boolean;
  prospectClosed?: boolean;
  spokenTurns?: number[];
  silentTurns?: number[];
  missingProspectTurns?: number[];
  silentCandidateTurns?: number[];
}): CompletionCheck {
  const reasons: string[] = [];
  const finalOutcome =
    input.finalTurnIndex === undefined
      ? undefined
      : input.voiceOutcomes?.find((outcome) => outcome.turnIndex === input.finalTurnIndex);
  if (input.prospectClosed ?? true) {
    if (!input.finalLinePlayed || (finalOutcome && finalOutcome.status !== "played")) {
      reasons.push("final_line_not_played");
    }
    if (finalOutcome && (finalOutcome.playMs ?? 0) < 300) reasons.push("final_line_too_short");
  }
  const prospect = input.manifest.filter(
    (entry) => entry.speaker === "prospect" && entry.endMs - entry.startMs >= 200,
  );
  const candidate = input.manifest.filter(
    (entry) => entry.speaker === "candidate" && entry.endMs - entry.startMs >= 400,
  );
  const lastProspectEnd = prospect.reduce((max, entry) => Math.max(max, entry.endMs), 0);
  const audibleConfirmation =
    input.confirmedTurnIndex === undefined
      ? candidate.some((entry) => entry.startMs >= lastProspectEnd - 500)
      : candidate.some((entry) => entry.turnIndex === input.confirmedTurnIndex);
  if ((input.booked ?? true) && !(input.candidateConfirmed && audibleConfirmation)) {
    reasons.push("candidate_confirmation_missing");
  }
  const silentCandidate = new Set(input.silentCandidateTurns ?? []);
  if (candidate.every((entry) => silentCandidate.has(entry.turnIndex))) {
    reasons.push("candidate_voice_missing");
  }
  if (prospect.length === 0) reasons.push("prospect_voice_missing");
  if (input.dualTrackPresent === false) reasons.push("prospect_dual_track_missing");
  if ((input.voiceOutcomes ?? []).some((o) => o.status === "failed"))
    reasons.push("line_not_heard");
  // Every prospect turn needs a voice outcome. A fabricated manifest with no
  // outcomes, or outcomes for other turns, never completes.
  const outcomes = input.voiceOutcomes ?? [];
  const prospectTurns =
    input.spokenTurns ??
    input.manifest.filter((entry) => entry.speaker === "prospect").map((entry) => entry.turnIndex);
  if (
    outcomes.length < prospectTurns.length ||
    prospectTurns.some((turnIndex) => !outcomes.some((o) => o.turnIndex === turnIndex))
  )
    reasons.push("prospect_line_missing_outcome");
  const played = outcomes.filter((outcome) => outcome.status === "played");
  if (hardlyHeard(prospectTurns, outcomes)) reasons.push("prospect_cut_off");
  if (played.length > prospect.length) reasons.push("prospect_line_missing_recording");
  if (played.some((outcome) => input.silentTurns?.includes(outcome.turnIndex))) {
    reasons.push("prospect_line_silent_in_recording");
  }
  if (played.some((outcome) => input.missingProspectTurns?.includes(outcome.turnIndex))) {
    reasons.push("prospect_line_missing_from_main_recording");
  }
  return { complete: reasons.length === 0, reasons };
}

const LATENCY_FIELDS = [
  "speechEndToFirstAudioMs",
  "endpointMs",
  "turnMs",
  "sttMs",
  "replyMs",
  "headStartMs",
  "firstWordsMs",
  "saveMs",
  "voiceWaitMs",
  "serverMs",
  "voiceMs",
  "bargeInStopMs",
] as const;

function parseLatency(raw: Record<string, unknown>): NonNullable<TurnManifestEntry["latency"]> {
  const latency: NonNullable<TurnManifestEntry["latency"]> = {};
  for (const field of LATENCY_FIELDS) {
    const value = raw[field];
    if (typeof value === "number" && value >= 0 && value < 120_000) {
      latency[field] = Math.round(value);
    }
  }
  if (raw.falseEndpoint === true) latency.falseEndpoint = true;
  return latency;
}

export function parseManifest(raw: unknown): TurnManifestEntry[] {
  if (typeof raw !== "string" || raw === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const entries: TurnManifestEntry[] = [];
  for (const item of parsed.slice(0, 400)) {
    if (typeof item !== "object" || item === null) continue;
    const entry = item as Record<string, unknown>;
    if (entry.speaker !== "candidate" && entry.speaker !== "prospect") continue;
    if (typeof entry.text !== "string") continue;
    const startMs = typeof entry.startMs === "number" ? entry.startMs : 0;
    const endMs = typeof entry.endMs === "number" ? entry.endMs : startMs;
    entries.push({
      turnIndex: typeof entry.turnIndex === "number" ? entry.turnIndex : entries.length,
      speaker: entry.speaker,
      text: entry.text.slice(0, 1000),
      startMs,
      endMs,
      ...(entry.interrupted === true ? { interrupted: true } : {}),
      ...(typeof entry.latency === "object" && entry.latency !== null
        ? { latency: parseLatency(entry.latency as Record<string, unknown>) }
        : {}),
      ...(typeof entry.cost === "object" && entry.cost !== null
        ? { cost: entry.cost as TurnManifestEntry["cost"] }
        : {}),
    });
  }
  return entries;
}
