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

export const GARY_PROFILE: HarnessProfile = {
  id: "gary",
  requiredObjections: [
    "xpress_bill_pay",
    "vague_bill_volume",
    "cannot_approve_alone",
    "it_budget",
    "security",
    "older_residents",
    "too_small",
    "cost",
  ],
  maxWords: 35,
  strictFigures: true,
};

export function profileForDefinition(definitionId: string | undefined): HarnessProfile | null {
  if (!definitionId) return JOHAN_PROFILE;
  const id = definitionId.toLowerCase();
  if (id.includes("gary")) return GARY_PROFILE;
  if (id.includes("johan") || id.includes("can-am") || id.includes("canam")) return JOHAN_PROFILE;
  return null;
}

const AGREE =
  /\b(book|booked|agree|agreed|schedule|scheduled|20 minutes?|meeting|that works|works for me|sounds good|let'?s do it|i can do that)\b/i;
const FIGURE = /\$\s?\d|\b\d{3,}\b[^.]{0,24}\b(bills|dollars|residents|customers)\b/i;
const COACHING = /\b(you should|try saying|good answer|well done|as a candidate|your score)\b/i;

export function splitSentences(text: string): string[] {
  return (text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [])
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== "");
}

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
  if (!opts.canClose && AGREE.test(sentence)) violations.push("early_agreement");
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

export interface TurnManifestEntry {
  turnIndex: number;
  speaker: "candidate" | "prospect";
  text: string;
  startMs: number;
  endMs: number;
  interrupted?: boolean;
  latency?: {
    speechEndToFirstAudioMs?: number;
    falseEndpoint?: boolean;
    bargeInStopMs?: number;
  };
  cost?: { sttUsd?: number; brainUsd?: number; ttsUsd?: number };
}

export interface CompletionCheck {
  complete: boolean;
  reasons: string[];
}

/** Scoring runs only when the final line played, candidate confirmation was
 *  captured, and both voices are present in the manifest. */
export function completionGate(input: {
  finalLinePlayed: boolean;
  candidateConfirmed: boolean;
  manifest: TurnManifestEntry[];
  voiceOutcomes?: { turnIndex: number; status: string; playMs?: number }[];
  finalTurnIndex?: number;
  dualTrackPresent?: boolean;
}): CompletionCheck {
  const reasons: string[] = [];
  const finalOutcome =
    input.finalTurnIndex === undefined
      ? undefined
      : input.voiceOutcomes?.find((outcome) => outcome.turnIndex === input.finalTurnIndex);
  if (!input.finalLinePlayed || (finalOutcome && finalOutcome.status !== "played")) {
    reasons.push("final_line_not_played");
  }
  if (finalOutcome && (finalOutcome.playMs ?? 0) < 300) reasons.push("final_line_too_short");
  const prospect = input.manifest.filter(
    (entry) => entry.speaker === "prospect" && entry.endMs - entry.startMs >= 400,
  );
  const candidate = input.manifest.filter(
    (entry) => entry.speaker === "candidate" && entry.endMs - entry.startMs >= 400,
  );
  const lastProspectEnd = prospect.reduce((max, entry) => Math.max(max, entry.endMs), 0);
  const audibleConfirmation = candidate.some((entry) => entry.startMs >= lastProspectEnd - 500);
  if (!input.candidateConfirmed || !audibleConfirmation) {
    reasons.push("candidate_confirmation_missing");
  }
  if (candidate.length === 0) reasons.push("candidate_voice_missing");
  if (prospect.length === 0) reasons.push("prospect_voice_missing");
  if (input.dualTrackPresent === false) reasons.push("prospect_dual_track_missing");
  if ((input.voiceOutcomes ?? []).some((o) => o.status !== "played"))
    reasons.push("line_not_heard");
  // Every prospect turn needs a voice outcome. A fabricated manifest with no
  // outcomes, or outcomes for other turns, never completes.
  const outcomes = input.voiceOutcomes ?? [];
  const prospectTurns = input.manifest
    .filter((entry) => entry.speaker === "prospect")
    .map((entry) => entry.turnIndex);
  if (
    outcomes.length < prospectTurns.length ||
    prospectTurns.some((turnIndex) => !outcomes.some((o) => o.turnIndex === turnIndex))
  )
    reasons.push("prospect_line_missing_outcome");
  if (outcomes.length > prospect.length) reasons.push("prospect_line_missing_recording");
  return { complete: reasons.length === 0, reasons };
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
        ? { latency: entry.latency as TurnManifestEntry["latency"] }
        : {}),
      ...(typeof entry.cost === "object" && entry.cost !== null
        ? { cost: entry.cost as TurnManifestEntry["cost"] }
        : {}),
    });
  }
  return entries;
}
