import { OFFER_LIMIT } from "../harness/conversation.ts";
import type { CallTurn, FallbackCause, ScriptConfig, SessionState } from "../types/index.ts";

/**
 * Practice calls are never stored. The page holds this state and sends it back with each turn,
 * so the server stays stateless and nothing about a practice call reaches storage.
 */
export interface PracticeState {
  stage: SessionState["stage"];
  usedObjections: string[];
  turns: CallTurn[];
  startedAt: string;
  endReason?: SessionState["endReason"];
  /** Set on definition practice calls; the server resolves the definition by id. */
  interview?: SessionState["interview"];
}

const MAX_TURNS = 500;
const MAX_TEXT = 5000;
const CAUSES: readonly FallbackCause[] = [
  "stt_error",
  "stt_timeout",
  "empty",
  "picker_error",
  "picker_timeout",
  "picker_refusal",
  "picker_invalid_id",
];

export function freshPractice(script: ScriptConfig, now: Date): PracticeState {
  const opening = openingTurn(script);
  return {
    stage: script.stages[0] ?? "d1_attention",
    usedObjections: [],
    turns: opening ? [opening] : [],
    startedAt: now.toISOString(),
  };
}

/** The prospect's pickup greeting, as the opening turn of a call. The prospect speaks first
 *  ("Hello?"), then the candidate answers. Returns null when the script has no greeting line. */
export function openingTurn(script: ScriptConfig): CallTurn | null {
  const line = script.lines.find((l) => l.id === "d1.hello" && l.approved);
  if (!line) return null;
  return {
    index: 0,
    clientMs: 0,
    candidateText: "",
    prospect: { lineId: line.id, text: line.text },
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const shortText = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_TEXT;

function parseTurn(value: unknown, index: number, knownIds: Set<string>): CallTurn | null {
  if (!isRecord(value) || value.index !== index) return null;
  const { clientMs, candidateText, fallbackCause, prospect } = value;
  if (typeof clientMs !== "number" || !Number.isFinite(clientMs) || clientMs < 0) return null;
  if (!shortText(candidateText) || !isRecord(prospect) || !shortText(prospect.text)) return null;
  const lineId = prospect.lineId;
  if (lineId !== null && !(typeof lineId === "string" && knownIds.has(lineId))) return null;
  const turn: CallTurn = {
    index,
    clientMs,
    candidateText,
    prospect: { lineId, text: prospect.text },
  };
  if (fallbackCause !== undefined) {
    if (!CAUSES.includes(fallbackCause as FallbackCause)) return null;
    turn.fallbackCause = fallbackCause as FallbackCause;
  }
  for (const flag of ["cutIn", "silent", "aiFailed"] as const) {
    if (value[flag] === undefined) continue;
    if (value[flag] !== true) return null;
    turn[flag] = true;
  }
  return turn;
}

/** The state the page sent, checked field by field, or null when anything is off. */
export function parsePracticeState(raw: unknown, script: ScriptConfig): PracticeState | null {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isRecord(value)) return null;
  const { stage, usedObjections, turns, startedAt, endReason } = value;
  if (!script.stages.includes(stage as SessionState["stage"])) return null;
  if (typeof startedAt !== "string" || Number.isNaN(Date.parse(startedAt))) return null;

  const objectionIds = new Set(script.objections.map((objection) => objection.id));
  if (!Array.isArray(usedObjections)) return null;
  if (!usedObjections.every((id) => typeof id === "string" && objectionIds.has(id))) return null;
  if (new Set(usedObjections).size !== usedObjections.length) return null;

  const knownIds = new Set([...script.lines.map((line) => line.id), ...objectionIds]);
  if (!Array.isArray(turns) || turns.length > MAX_TURNS) return null;
  const parsed: CallTurn[] = [];
  for (const [index, turn] of turns.entries()) {
    const ok = parseTurn(turn, index, knownIds);
    if (!ok) return null;
    parsed.push(ok);
  }

  const state: PracticeState = {
    stage: stage as SessionState["stage"],
    usedObjections: [...(usedObjections as string[])],
    turns: parsed,
    startedAt,
  };
  if (value.interview !== undefined) {
    const interview = value.interview;
    if (!isRecord(interview)) return null;
    const { definitionId, mode, questionIndex, followUpsUsed } = interview;
    if (typeof definitionId !== "string" || definitionId === "") return null;
    if (mode !== undefined && mode !== "interviewer" && mode !== "mock-call") return null;
    if (!Number.isInteger(questionIndex) || (questionIndex as number) < 0) return null;
    if (!Number.isInteger(followUpsUsed) || (followUpsUsed as number) < 0) return null;
    const ids = (value: unknown): value is string[] =>
      Array.isArray(value) &&
      value.length <= 100 &&
      value.every((id) => typeof id === "string" && id.length <= 120);
    const short = (value: unknown): value is string =>
      typeof value === "string" && value.length <= 120;
    const count = (value: unknown): value is number =>
      Number.isInteger(value) && (value as number) >= 0;
    const flag = (value: unknown): value is boolean => typeof value === "boolean";
    const keep = <T>(field: string, valid: (value: unknown) => value is T): Record<string, T> => {
      const value = interview[field];
      return valid(value) ? { [field]: value } : {};
    };
    const slot = isRecord(interview.slot) ? interview.slot : null;
    state.interview = {
      definitionId,
      mode: mode as "interviewer" | "mock-call" | undefined,
      questionIndex: questionIndex as number,
      followUpsUsed: followUpsUsed as number,
      ...keep("definitionVersion", count),
      ...keep("raisedBankIds", ids),
      ...keep("handledBankIds", ids),
      ...keep("openBankIds", ids),
      ...keep("reaskedBankIds", ids),
      ...keep("askedBankIds", ids),
      ...keep("onceIds", ids),
      ...keep("currentBankId", short),
      ...keep("emptyTurns", count),
      ...keep("weakTurns", count),
      ...keep("driftTurns", count),
      ...keep("chatTurns", count),
      ...keep(
        "offered",
        (value): value is string => typeof value === "string" && value.length <= OFFER_LIMIT,
      ),
      ...keep("figureTurns", count),
      ...keep("materialTurns", count),
      ...keep("pushyTurns", count),
      ...keep("confirmedTurnIndex", count),
      ...keep("confirmPending", flag),
      ...keep("awaitingSlot", flag),
      ...keep("introduced", flag),
      ...keep("pitched", flag),
      ...keep("asked", flag),
      ...keep("agreed", flag),
      ...keep("calledOff", flag),
      ...keep("explained", flag),
      ...keep("purposeAsked", flag),
      ...keep("inviteSent", flag),
      ...keep("sendOver", flag),
      ...keep("harnessEnabled", flag),
      ...keep("scriptCall", flag),
      ...keep("scriptCall", flag),
      ...(slot
        ? {
            slot: {
              ...(short(slot.day) ? { day: slot.day } : {}),
              ...(short(slot.time) ? { time: slot.time } : {}),
            },
          }
        : {}),
    };
  }
  if (endReason !== undefined) {
    const reasons = [
      "booked",
      "prospect_ended",
      "limit_reached",
      "candidate_ended",
      "interview_complete",
    ];
    if (!reasons.includes(endReason as string)) return null;
    state.endReason = endReason as SessionState["endReason"];
  }
  return state;
}

export function asSession(state: PracticeState): SessionState {
  return { id: "practice", name: "practice", ...state };
}

/** What goes back to the page: the session fields minus caller replies (D1). */
export function toPractice(session: SessionState): PracticeState {
  const state: PracticeState = {
    stage: session.stage,
    usedObjections: session.usedObjections,
    turns: session.turns.map((turn) => {
      const { callerReply: _hidden, ...prospect } = turn.prospect;
      const { meaning: _meaning, ...rest } = turn;
      return { ...rest, prospect };
    }),
    startedAt: session.startedAt,
  };
  if (session.endReason !== undefined) state.endReason = session.endReason;
  if (session.interview !== undefined) state.interview = session.interview;
  return state;
}
