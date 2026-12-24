import type { SessionState } from "../types/index.ts";
import type { Meeting } from "./meeting.ts";

// The hiring rules the reviewers agreed on. Each one stands alone: set it to false to drop it.
export interface CallRules {
  /** A mock call with no meeting booked can't be "advance", whatever its score. */
  advanceNeedsMeeting: boolean;
  /** A call whose line dropped is not scored, and the candidate can take it again. */
  droppedLineIsRedone: boolean;
  /** Every other finished call is the candidate's one final. */
  oneFinal: boolean;
  madeUpClaimIsHeld: boolean;
}

export const CALL_RULES: Readonly<CallRules> = {
  advanceNeedsMeeting: true,
  droppedLineIsRedone: true,
  oneFinal: true,
  madeUpClaimIsHeld: false,
};

export type Recommendation = "advance" | "hold" | "pass";

export interface Verdict {
  recommendation: Recommendation | null;
  heldFor?: "no_meeting" | "made_up_claim";
}

/** `meeting` is undefined for a call that has none to book, and null when nobody could tell. */
export function verdict(
  fromScore: Recommendation | null,
  meeting: Pick<Meeting, "booked"> | null | undefined,
  rules: CallRules = CALL_RULES,
): Verdict {
  const missing = meeting !== undefined && meeting?.booked !== true;
  if (rules.advanceNeedsMeeting && missing && fromScore === "advance") {
    return { recommendation: "hold", heldFor: "no_meeting" };
  }
  return { recommendation: fromScore };
}

export function verdictOnClaims(
  soFar: Verdict,
  madeUp: string[],
  rules: CallRules = CALL_RULES,
): Verdict {
  return rules.madeUpClaimIsHeld && madeUp.length > 0 && soFar.recommendation === "advance"
    ? { recommendation: "hold", heldFor: "made_up_claim" }
    : soFar;
}

export const mustRedo = (state: Pick<SessionState, "line">, rules: CallRules = CALL_RULES) =>
  rules.droppedLineIsRedone && state.line === "dropped";

/** The browser says the line dropped and the server saw no sign of it, so a person decides. */
export const needsPerson = (state: Pick<SessionState, "line">, rules: CallRules = CALL_RULES) =>
  rules.droppedLineIsRedone && state.line === "unconfirmed";

export const usesUpFinal = (
  state: Pick<SessionState, "line" | "harnessComplete">,
  rules: CallRules = CALL_RULES,
): boolean =>
  rules.oneFinal &&
  !mustRedo(state, rules) &&
  (state.harnessComplete !== false || needsPerson(state, rules));
