import { callOutcome } from "../interviewer/callFacts.ts";
import { mustRedo, needsPerson } from "../interviewer/rules.ts";
import type { ScoreCard } from "../interviewer/score.ts";
import type { CallTurn, EndReason, SessionState } from "../types/index.ts";
import { LINE_GAP_MS } from "./line.ts";

export type GlanceTone = "good" | "part" | "none";

export interface CallGlance {
  headline: string | null;
  tone: GlanceTone;
  facts: { label: string; value: string }[];
  ended: string | null;
  lengthMs: number | null;
  answers: number;
  unheard: number;
  empty: number;
  silent: number;
}

const ENDED: Record<EndReason, string> = {
  booked: "Ended with the meeting booked",
  interview_complete: "Ran to its end",
  prospect_ended: "The prospect ended the call",
  candidate_ended: "Ended from the candidate's side: hung up, or the line dropped",
  limit_reached: "Time ran out",
};

export const isSilent = (turn: CallTurn): boolean => (turn as { silent?: boolean }).silent === true;
const wasLost = (turn: CallTurn): boolean =>
  !isSilent(turn) && (turn.fallbackCause === "stt_error" || turn.fallbackCause === "stt_timeout");

const wasEmpty = (turn: CallTurn): boolean =>
  !isSilent(turn) && turn.fallbackCause === "empty" && turn.prospect.text !== "";

function howItEnded(state: SessionState): string | null {
  if (state.endReason === undefined) return null;
  if (state.line === "dropped") {
    const seconds = Math.round((state.lineQuietMs ?? 0) / 1000);
    return `The line dropped before the call was finished${seconds >= 5 ? `. We heard nothing from their browser for ${seconds} seconds` : ""}`;
  }
  if (state.line === "unconfirmed") {
    const quietMs = state.lineQuietMs ?? 0;
    if (quietMs >= LINE_GAP_MS) {
      return `The line was gone for ${Math.round(quietMs / 1000)} seconds while the candidate was waiting, and then they hung up`;
    }
    return "The candidate's browser says the line dropped, but we saw no sign of it";
  }
  if (state.line === "held" && state.endReason === "candidate_ended") {
    return "The candidate ended the call";
  }
  const last = state.turns[state.turns.length - 1];
  if (state.endReason === "prospect_ended" && last && wasLost(last)) {
    return "Ended because our side could not hear the candidate";
  }
  return ENDED[state.endReason];
}

function callLength(state: SessionState): number | null {
  if (state.recordingCheck?.durationMs) return state.recordingCheck.durationMs;
  const spokenUntil = Math.max(0, ...(state.manifest ?? []).map((entry) => entry.endMs));
  if (spokenUntil > 0) return spokenUntil;
  return state.endedAt ? Date.parse(state.endedAt) - Date.parse(state.startedAt) : null;
}

function meeting(state: SessionState): Pick<CallGlance, "headline" | "tone" | "facts"> {
  const yesNo = (value: boolean) => (value ? "yes" : "no");
  if (!state.interview) {
    if (state.endReason === undefined) return { headline: null, tone: "none", facts: [] };
    const booked = state.endReason === "booked";
    return {
      headline: booked ? "Meeting booked" : "No meeting booked",
      tone: booked ? "good" : "none",
      facts: [{ label: "Prospect agreed", value: yesNo(booked) }],
    };
  }
  const outcome = callOutcome(state.interview);
  if (!outcome) return { headline: null, tone: "none", facts: [] };
  const { asked, agreed, time, invite } = outcome;
  const facts = [
    { label: "Asked for the meeting", value: yesNo(asked) },
    { label: "Prospect agreed", value: yesNo(agreed) },
    { label: "Time agreed", value: (agreed && time) || "no" },
    ...(invite === null
      ? []
      : [
          {
            label: "Invite confirmed",
            value:
              agreed && invite === "mentioned"
                ? "no, only mentioned"
                : yesNo(agreed && invite === "confirmed"),
          },
        ]),
  ];
  if (!agreed) {
    const never = asked ? "Asked, prospect did not agree" : "Never asked for the meeting";
    const headline = state.interview.calledOff ? "Agreed, then the candidate called it off" : never;
    return { headline, tone: "none", facts };
  }
  if (!time) return { headline: "Agreed, but no time set", tone: "part", facts };
  if (invite === "confirmed" || invite === null) {
    return { headline: `Booked: ${time}`, tone: "good", facts };
  }
  return { headline: `Agreed ${time}, invite not confirmed`, tone: "part", facts };
}

const LEFT_MARGIN_MS = 15 * 60_000;
export type CallStatus = "finished" | "live" | "left" | "no_recording";

export function callStatus(
  state: Pick<SessionState, "audio" | "startedAt" | "endReason">,
  maxCallMinutes: number,
  nowMs: number,
): CallStatus {
  if (state.audio) return "finished";
  const due = Date.parse(state.startedAt) + maxCallMinutes * 60_000 + LEFT_MARGIN_MS;
  if (nowMs <= due) return "live";
  return state.endReason === undefined ? "left" : "no_recording";
}

export function unfinishedText(status: CallStatus, answers: number): string {
  const count = `${answers} ${answers === 1 ? "answer" : "answers"}`;
  return status === "left"
    ? `Left before finishing, ${count}`
    : `Call ended but its recording never arrived, ${count}`;
}

export function callGlance(state: SessionState): CallGlance {
  const taken = state.turns.filter(
    (turn) => turn.candidateText !== "" || isSilent(turn) || wasLost(turn) || wasEmpty(turn),
  );
  const silent = taken.filter(isSilent).length;
  return {
    ...meeting(state),
    ...(mustRedo(state) ? { headline: "Line dropped, can redo", tone: "part" as const } : {}),
    ended: howItEnded(state),
    lengthMs: callLength(state),
    answers: taken.length - silent,
    unheard: taken.filter(wasLost).length,
    empty: taken.filter(wasEmpty).length,
    silent,
  };
}

const VOICE_FAULTS = new Set([
  "line_not_heard",
  "prospect_voice_missing",
  "prospect_dual_track_missing",
  "prospect_cut_off",
  "prospect_line_silent_in_recording",
]);
const SCORING_PATIENCE_MS = 10 * 60_000;

export function unscoredReason(
  state: SessionState,
  card: ScoreCard | null,
  nowMs: number,
): string | null {
  if (card?.status === "scored") return null;
  if (mustRedo(state))
    return "Not scored: the line dropped, so the candidate can take the call again";
  if (needsPerson(state)) {
    return "Not scored: we can't confirm that the line dropped. Listen, then press Score this call or Allow retake";
  }
  const problem = card?.unavailableReason;
  if (problem !== undefined) {
    if (/ended too early/.test(problem)) return "Not scored: the call ended too early to grade";
    if (/Insufficient evidence/.test(problem)) {
      return "Not scored: the scorer found no usable quote from the candidate";
    }
    return "Not scored: the scorer failed. The call itself is fine";
  }
  if (!state.interview) return "Not scored: pilot calls have no scorecard";
  if (state.duplicateFinal) return "Not scored: a finished call already has this name";
  if (state.harnessComplete === false) {
    if (state.harnessIncompleteReasons?.includes("prospect_cut_off")) {
      return "Not scored: the prospect kept being cut off, by other sound or by the candidate talking over them";
    }
    return state.harnessIncompleteReasons?.some((reason) => VOICE_FAULTS.has(reason))
      ? "Not scored: the prospect's voice failed, which is not the candidate's fault"
      : "Not scored: the recording is not complete";
  }
  return nowMs - Date.parse(state.endedAt ?? state.startedAt) < SCORING_PATIENCE_MS
    ? "Being scored now"
    : "Not scored: the scorer never answered";
}
