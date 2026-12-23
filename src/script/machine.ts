import { checkReply, JOHAN_PROFILE, splitSentences } from "../harness/gate.ts";
import { asksToClose } from "../harness/router.ts";
import {
  isEchoOf,
  isRefusal,
  refusesMeeting,
  refusesSlot,
  spokenSlot,
} from "../harness/utterance.ts";
import type {
  CallTurn,
  FallbackCause,
  LinePicker,
  ScriptConfig,
  SessionState,
  Stage,
  TurnBase,
  TurnInput,
} from "../types/index.ts";
import { PickerError } from "../types/index.ts";

// Recent history only: objection and stage state live in the session, not the prompt,
// so 16 turns is enough context and keeps live-model latency and cost down.
const RECENT_TURN_LIMIT = 16;
const MS_PER_MINUTE = 60_000;

export function allowedLineIds(script: ScriptConfig, state: SessionState): string[] {
  const lineIds = script.lines.filter((line) => line.stage === state.stage).map((line) => line.id);
  const objectionIds = script.objections
    .filter(
      (objection) =>
        !state.usedObjections.includes(objection.id) &&
        objection.allowedStages.includes(state.stage),
    )
    .map((objection) => objection.id);
  return [...lineIds, ...objectionIds];
}

export function applyLine(
  script: ScriptConfig,
  state: SessionState,
  lineId: string,
  turnBase: TurnBase,
): SessionState {
  if (!allowedLineIds(script, state).includes(lineId)) {
    throw new Error(`line "${lineId}" is not allowed in stage ${state.stage}`);
  }

  const line = script.lines.find((candidate) => candidate.id === lineId);
  if (line) {
    const turn: CallTurn = { ...turnBase, prospect: { lineId: line.id, text: line.text } };
    const next: SessionState = { ...state, turns: [...state.turns, turn] };
    if (line.endsCall) {
      next.endReason = line.endsCall;
    } else {
      next.stage = line.nextStage;
    }
    return next;
  }

  const objection = script.objections.find((candidate) => candidate.id === lineId);
  if (!objection) {
    throw new Error(`line "${lineId}" is not in the script`);
  }
  const turn: CallTurn = {
    ...turnBase,
    prospect: {
      lineId: objection.id,
      text: objection.prospectLine,
      // Placeholder caller replies are internal gaps, never reviewer-facing text.
      ...(isPlaceholder(objection.callerReply) ? {} : { callerReply: objection.callerReply }),
    },
  };
  return {
    ...state,
    usedObjections: [...state.usedObjections, objection.id],
    turns: [...state.turns, turn],
  };
}

export function isPlaceholder(text: string | undefined): boolean {
  return text !== undefined && /placeholder|not client-approved/i.test(text);
}

/**
 * Required objection sequence (Harold feedback, Gabriel call 2026-12-10): the prospect
 * agreed on the first close after only GPS + sales-pitch pushback, skipping busy,
 * send-information and think-about-it. The prompt already said this; the model ignored
 * it, so the machine enforces it. A close attempt, an agreement line, a move to
 * scheduling, or a booked ending is overruled with the next unraised required objection
 * until every required objection present in the script has been raised and the candidate
 * has had a turn to answer it. Scripts without the send-info/think pair (test fixtures,
 * other prospects) are not gated.
 */
const REQUIRED_OBJECTIONS: { id: string; stage: Stage; said: RegExp }[] = [
  {
    id: "obj.busy",
    stage: "d1_attention",
    said: /middle of something|i'?m busy|bad time|in a meeting/i,
  },
  {
    id: "obj.havetelematics",
    stage: "d2_lawsuit",
    said: /already (got|have) (gps|telematics)|we'?ve got gps/i,
  },
  {
    id: "obj.sendinfo",
    stage: "d3_pitch",
    said: /send me (some |the )?information|send (it|that) over|email me/i,
  },
  { id: "obj.thinkaboutit", stage: "d3_pitch", said: /think about it|need to think|let me think/i },
];
const CLOSE_ATTEMPT =
  /\b(meeting|assessment|schedule|book|appointment|calendar|invite|twenty minutes|20[ -]?min|thursday|friday|10 ?a\.?m\.?|2 ?p\.?m\.?|available|opposed to|open (for|to)|set up|sign up)\b/i;
const AGREEMENT =
  /\b(i can do that|twenty minutes,? i can|that works|works for me|sounds good|let'?s do it|alright,? (talk|see) you|got it\.? accepted|i'?ll be there|booked)\b/i;
const STAGE_ORDER: Stage[] = [
  "d1_attention",
  "d2_lawsuit",
  "fleet_check",
  "d3_pitch",
  "d4_schedule",
];

function raisedObjections(_script: ScriptConfig, state: SessionState): Set<string> {
  const raised = new Set(state.usedObjections);
  for (const turn of state.turns) {
    if (turn.prospect.lineId) raised.add(turn.prospect.lineId);
    for (const req of REQUIRED_OBJECTIONS) {
      if (req.said.test(turn.prospect.text)) raised.add(req.id);
    }
  }
  return raised;
}

function gateApplies(script: ScriptConfig): boolean {
  const ids = new Set(script.objections.map((o) => o.id));
  return ids.has("obj.sendinfo") && ids.has("obj.thinkaboutit");
}

/** Next required objection still owed, or null when booking may proceed. */
function owedObjection(script: ScriptConfig, state: SessionState) {
  if (!gateApplies(script)) return null;
  const raised = raisedObjections(script, state);
  for (const req of REQUIRED_OBJECTIONS) {
    const objection = script.objections.find((o) => o.id === req.id);
    if (objection && !raised.has(req.id) && !isPlaceholder(objection.prospectLine)) {
      return { req, objection };
    }
  }
  return null;
}

function raiseOwed(
  state: SessionState,
  owed: NonNullable<ReturnType<typeof owedObjection>>,
  turnBase: TurnBase,
): SessionState {
  const stage =
    STAGE_ORDER.indexOf(state.stage) > STAGE_ORDER.indexOf(owed.req.stage) &&
    state.stage !== "d4_schedule"
      ? state.stage
      : owed.req.stage;
  const turn: CallTurn = {
    ...turnBase,
    prospect: { lineId: owed.objection.id, text: owed.objection.prospectLine },
  };
  return {
    ...state,
    stage,
    usedObjections: [...state.usedObjections, owed.objection.id],
    turns: [...state.turns, turn],
  };
}

/** Mark a generated line that itself raises a required objection as used. */
function markRaised(state: SessionState, text: string): SessionState {
  const extra = REQUIRED_OBJECTIONS.filter(
    (req) => req.said.test(text) && !state.usedObjections.includes(req.id),
  ).map((req) => req.id);
  return extra.length ? { ...state, usedObjections: [...state.usedObjections, ...extra] } : state;
}

export function allowedNextStages(script: ScriptConfig, stage: Stage): Stage[] {
  const stages = new Set<Stage>([stage]);
  for (const line of script.lines) {
    if (line.stage === stage) stages.add(line.nextStage);
  }
  return [...stages];
}

export function applyGenerated(
  state: SessionState,
  generated: { text: string; nextStage: Stage; endReason?: "booked" | "prospect_ended" },
  turnBase: TurnBase,
): SessionState {
  const turn: CallTurn = { ...turnBase, prospect: { lineId: null, text: generated.text } };
  const next: SessionState = { ...state, turns: [...state.turns, turn] };
  if (generated.endReason !== undefined) {
    next.endReason = generated.endReason;
  } else {
    next.stage = generated.nextStage;
  }
  return next;
}

export function applyFallback(
  script: ScriptConfig,
  state: SessionState,
  cause: FallbackCause,
  turnBase: TurnBase,
): SessionState {
  const turn: CallTurn = {
    ...turnBase,
    fallbackCause: cause,
    prospect: { lineId: null, text: script.fallbackLine.text },
  };
  return { ...state, turns: [...state.turns, turn] };
}

export function limitPassed(state: SessionState, maxCallMinutes: number, now: Date): boolean {
  return now.getTime() - Date.parse(state.startedAt) > maxCallMinutes * MS_PER_MINUTE;
}

export async function turnStep(
  script: ScriptConfig,
  maxCallMinutes: number,
  state: SessionState,
  input: TurnInput,
  clientMs: number,
  picker: LinePicker,
  now: Date,
  harness = false,
): Promise<{ state: SessionState; displayText: string; ended: boolean }> {
  if (limitPassed(state, maxCallMinutes, now)) {
    return { state: { ...state, endReason: "limit_reached" }, displayText: "", ended: true };
  }

  const finish = (planned: SessionState) => {
    const next = harness ? holdUnsetBooking(script, state, planned) : planned;
    return {
      state: next,
      displayText: next.turns[next.turns.length - 1]?.prospect.text ?? "",
      ended: next.endReason !== undefined,
    };
  };
  const base = (candidateText: string): TurnBase => ({
    index: state.turns.length,
    clientMs,
    candidateText,
  });

  if ("sttError" in input) {
    return finish(applyFallback(script, state, input.sttError, base("")));
  }
  if (input.text.trim() === "") {
    return finish(applyFallback(script, state, "empty", base("")));
  }

  const lastLine = [...state.turns].reverse().find((turn) => turn.prospect.text)?.prospect.text;
  if (harness && lastLine && isEchoOf(input.text, lastLine)) {
    const heard = applyFallback(script, state, "empty", base(input.text));
    const echoed = heard.turns[heard.turns.length - 1];
    if (echoed) {
      echoed.echo = true;
      delete echoed.fallbackCause;
    }
    return finish(heard);
  }

  const allowedIds = allowedLineIds(script, state);
  const allowed = allowedIds.map((id) => ({
    id,
    text:
      script.lines.find((line) => line.id === id)?.text ??
      script.objections.find((objection) => objection.id === id)?.prospectLine ??
      "",
  }));

  let picked: unknown;
  try {
    picked = await picker.pick({
      stage: state.stage,
      recentTurns: state.turns.slice(-RECENT_TURN_LIMIT),
      candidateText: input.text,
      allowed,
      allowedNextStages: allowedNextStages(script, state.stage),
    });
  } catch (error) {
    const cause = error instanceof PickerError ? error.kind : "picker_error";
    return finish(applyFallback(script, state, cause, base(input.text)));
  }

  if (typeof picked === "object" && picked !== null && "lineId" in picked) {
    const pickedId = (picked as { lineId: unknown }).lineId;
    if (typeof pickedId === "string" && allowedIds.includes(pickedId)) {
      const owed = owedObjection(script, state);
      const line = script.lines.find((candidate) => candidate.id === pickedId);
      const agreeing = line?.endsCall === "booked" || line?.nextStage === "d4_schedule";
      if (owed && pickedId !== owed.objection.id && (agreeing || CLOSE_ATTEMPT.test(input.text))) {
        return finish(raiseOwed(state, owed, base(input.text)));
      }
      return finish(applyLine(script, state, pickedId, base(input.text)));
    }
    return finish(applyFallback(script, state, "picker_invalid_id", base(input.text)));
  }
  if (typeof picked === "object" && picked !== null && "text" in picked) {
    const generated = picked as { text: unknown; nextStage: unknown; endReason?: unknown };
    const text =
      harness && typeof generated.text === "string" ? withinReply(generated.text) : generated.text;
    const nextStage = generated.nextStage;
    const endReason = generated.endReason;
    const validStages = allowedNextStages(script, state.stage);
    const validEnd =
      endReason === undefined || endReason === "booked" || endReason === "prospect_ended";
    // Agreeing to the meeting is not a booking: the caller still has to set the time, so a
    // generated "booked" before scheduling moves the call to scheduling instead of ending it.
    const earlyBooking = endReason === "booked" && state.stage !== "d4_schedule";
    if (
      typeof text === "string" &&
      text.trim() !== "" &&
      text.length <= 400 &&
      typeof nextStage === "string" &&
      ((validStages as string[]).includes(nextStage) || nextStage === "d4_schedule") &&
      validEnd
    ) {
      const owed = owedObjection(script, state);
      const agreeing =
        endReason === "booked" || nextStage === "d4_schedule" || AGREEMENT.test(text);
      if (
        owed &&
        endReason !== "prospect_ended" &&
        (agreeing || (CLOSE_ATTEMPT.test(input.text) && !owed.req.said.test(text)))
      ) {
        return finish(raiseOwed(state, owed, base(input.text)));
      }
      if (
        nextStage === "d4_schedule" &&
        !(validStages as string[]).includes(nextStage) &&
        !earlyBooking
      ) {
        return finish(applyFallback(script, state, "picker_invalid_id", base(input.text)));
      }
      const stageAfter =
        earlyBooking && (validStages as string[]).includes("d4_schedule")
          ? "d4_schedule"
          : (nextStage as Stage);
      return finish(
        markRaised(
          applyGenerated(
            state,
            {
              text: text.trim(),
              nextStage: stageAfter,
              endReason: earlyBooking
                ? undefined
                : endReason === "booked" || endReason === "prospect_ended"
                  ? endReason
                  : undefined,
            },
            base(input.text),
          ),
          text,
        ),
      );
    }
    return finish(applyFallback(script, state, "picker_invalid_id", base(input.text)));
  }
  return finish(applyFallback(script, state, "picker_invalid_id", base(input.text)));
}

function withinReply(text: string): string {
  const kept: string[] = [];
  let words = 0;
  for (const sentence of splitSentences(text)) {
    const length = sentence.split(/\s+/).length;
    const { violations } = checkReply(JOHAN_PROFILE, sentence, { canClose: true });
    if (violations.includes("coaching")) continue;
    if (kept.length > 0 && words + length > JOHAN_PROFILE.maxWords) break;
    kept.push(sentence);
    words += length;
  }
  return kept.join(" ");
}

function holdUnsetBooking(
  script: ScriptConfig,
  before: SessionState,
  planned: SessionState,
): SessionState {
  if (planned.endReason !== "booked" || before.endReason !== undefined) return planned;
  const slot: { day?: string; time?: string } = {};
  planned.turns.forEach((turn, i) => {
    const askedWhen = /\b(?:when|what (?:day|time)|which day|time (?:was|did|do))\b/i.test(
      planned.turns[i - 1]?.prospect.text ?? "",
    );
    if (turn.echo || !(askedWhen || asksToClose(turn.candidateText))) return;
    Object.assign(slot, spokenSlot(turn.candidateText, askedWhen));
  });
  const last = planned.turns[planned.turns.length - 1];
  if (!last || last.candidateText.trim() === "") return planned;
  const refused =
    isRefusal(last.candidateText) ||
    refusesSlot(last.candidateText) ||
    refusesMeeting(last.candidateText);
  if (slot.day && slot.time && !refused) return { ...planned, confirmedTurnIndex: last.index };
  const ask = script.lines.find((line) => line.id === "d4.time")?.text ?? "What time did you have?";
  const { endReason: _held, ...open } = planned;
  return {
    ...open,
    stage: "d4_schedule",
    turns: [
      ...planned.turns.slice(0, -1),
      {
        ...last,
        prospect: {
          lineId: null,
          text: refused
            ? "Alright. What would work instead?"
            : slot.day
              ? "What time was that again?"
              : ask,
        },
      },
    ],
  };
}
