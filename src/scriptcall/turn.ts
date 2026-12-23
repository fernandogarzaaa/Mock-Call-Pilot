import type { InterviewDefinition } from "../interviewer/definition.ts";
import { replyText } from "../interviewer/interject.ts";
import type {
  CallTurn,
  InterviewProgress,
  SessionState,
  TurnBase,
  TurnInput,
} from "../types/index.ts";
import type { AskAi } from "./ai.ts";
import { checkedLine } from "./check.ts";
import { prospectSystemPrompt, type Trouble, turnMessage } from "./prompt.ts";
import { type ProspectReply, parseReply, prospectReplyFormat } from "./reply.ts";
import type { ScriptCall, ScriptConcern } from "./script.ts";

export interface ScriptStep {
  state: SessionState;
  displayText: string;
  ended: boolean;
}

export const SAY_AGAIN = "Sorry, I lost you for a second. Say that again?";
export const STILL_THERE = "Hello? Are you still there?";
export const OUR_SIDE =
  "Something isn't working on our side. It's not you. Please say that once more.";
export const OUR_SIDE_END =
  "Something still isn't working on our side, so this call has to stop. It's not you. Please come back later.";
const FAILURES_TO_STOP = 3;
const QUICK_FAILURE_MS = 1500;

const RETRY_WITHIN_MS = 4000;

const failed = (turn: CallTurn): boolean =>
  turn.aiFailed === true || (turn.fallbackCause?.startsWith("picker_") ?? false);
const runOf = (turns: CallTurn[], kind: (turn: CallTurn) => boolean): number =>
  turns.length - 1 - turns.findLastIndex((turn) => !kind(turn));

const failedRun = (turns: CallTurn[]): number => runOf(turns, failed);

export const prospectOutage = (state: SessionState): boolean =>
  state.interview?.scriptCall === true && failedRun(state.turns) >= FAILURES_TO_STOP;

const add = (ids: string[] | undefined, more: string[]): string[] => [
  ...new Set([...(ids ?? []), ...more]),
];

function heldBack(
  script: ScriptCall,
  progress: InterviewProgress,
  reply: ProspectReply,
): ScriptConcern | undefined {
  if (!reply.agreed || progress.agreed) return undefined;
  const raised = progress.raisedBankIds ?? [];
  const answered = [...(progress.handledBankIds ?? []), ...reply.answered];
  return script.concerns.find(
    ({ id, need }) => need === "required" && !(raised.includes(id) && answered.includes(id)),
  );
}

interface Applied {
  say: string;
  progress: InterviewProgress;
  end: ProspectReply["end"];
}

export function applyReply(
  script: ScriptCall,
  before: InterviewProgress,
  reply: ProspectReply,
  turnIndex: number,
): Applied {
  const known = new Set(script.concerns.map((concern) => concern.id));
  const held = heldBack(script, before, reply);
  const voicing = held?.id ?? reply.raised;
  const raisedBefore = before.raisedBankIds ?? [];
  const answered = reply.answered.filter((id) => raisedBefore.includes(id));
  const agreed = reply.agreed && !held;
  const handled = add(before.handledBankIds, answered);
  const slot = { day: reply.day.trim(), time: reply.time.trim() };
  const settled = agreed && slot.day !== "" && slot.time !== "";
  const count = (note: ProspectReply["notes"][number], sofar = 0) =>
    sofar + (reply.notes.includes(note) ? 1 : 0);
  const { slot: _slot, confirmedTurnIndex, ...rest } = before;
  const confirmed =
    settled && reply.invite === "confirmed" ? (confirmedTurnIndex ?? turnIndex) : undefined;
  return {
    say: held && !reply.say.includes(held.line) ? held.line : reply.say,
    progress: {
      ...rest,
      raisedBankIds: add(raisedBefore, known.has(voicing) ? [voicing] : []),
      reaskedBankIds: add(
        before.reaskedBankIds,
        raisedBefore.includes(voicing) && !handled.includes(voicing) ? [voicing] : [],
      ),
      handledBankIds: handled,
      asked: before.asked === true || reply.asked || agreed,
      agreed,
      inviteSent: before.inviteSent === true || reply.invite !== "none",
      driftTurns: count("other_offer", before.driftTurns),
      figureTurns: count("unsupported_claim", before.figureTurns),
      materialTurns: count("material_instead", before.materialTurns),
      pushyTurns: count("pushy", before.pushyTurns),
      emptyTurns: 0,
      ...(before.agreed && !agreed ? { calledOff: true } : {}),
      ...(agreed && (slot.day || slot.time) ? { slot } : {}),
      ...(confirmed === undefined ? {} : { confirmedTurnIndex: confirmed }),
    },
    end: held || (reply.end === "booked" && !settled) ? "no" : reply.end,
  };
}

const causeOf = (error: unknown): CallTurn["fallbackCause"] => {
  const kind = error instanceof Error ? error.message : "";
  if (/timeout/.test(kind)) return "picker_timeout";
  return /refusal/.test(kind) ? "picker_refusal" : "picker_error";
};

const TURN_TIMEOUT_MS = 7000;
const RECENT_TURNS = 60;

async function askProspect(
  ai: AskAi,
  def: InterviewDefinition,
  script: ScriptCall,
  message: string,
): Promise<ProspectReply> {
  const once = async () => {
    const reply = parseReply(
      await ai({
        name: "prospect",
        system: prospectSystemPrompt(def, script),
        message,
        format: prospectReplyFormat,
        effort: "low",
        timeoutMs: TURN_TIMEOUT_MS,
        maxTokens: 1500,
      }),
    );
    if (!reply) throw new Error("malformed");
    return reply;
  };
  const started = Date.now();
  try {
    return await once();
  } catch (error) {
    if (Date.now() - started > QUICK_FAILURE_MS) throw error;
    return once();
  }
}

export type ScriptInput = TurnInput | { silence: true };

const troubleIn = (input: ScriptInput): Trouble | null => {
  if ("silence" in input) return "nothing_heard";
  if ("sttError" in input) return "lost_by_our_system";
  return input.text.trim() === "" ? "words_unclear" : null;
};

const troubled = (turn: CallTurn): boolean => turn.index > 0 && turn.candidateText === "";
const lost = (turn: CallTurn): boolean => turn.fallbackCause?.startsWith("stt_") ?? false;

export async function scriptTurn(
  ai: AskAi,
  def: InterviewDefinition,
  script: ScriptCall,
  state: SessionState,
  input: ScriptInput,
  clientMs: number,
): Promise<ScriptStep> {
  const { interview: progress } = state;
  if (!progress) throw new Error("scriptTurn on a session with no interview progress");
  const said = "text" in input ? input.text.trim() : "";
  const base: TurnBase = { index: state.turns.length, clientMs, candidateText: said };
  const history = state.turns
    .slice(-RECENT_TURNS)
    .map((turn) => ({ ...turn, prospect: { ...turn.prospect, text: replyText(def, turn) } }));
  const finish = (
    turn: Omit<Partial<CallTurn>, "prospect"> & { text: string },
    interview: InterviewProgress,
    endReason?: SessionState["endReason"],
  ): ScriptStep => {
    const { text, ...rest } = turn;
    return {
      state: {
        ...state,
        turns: [...state.turns, { ...base, ...rest, prospect: { lineId: null, text } }],
        ...(endReason ? { endReason } : {}),
        interview: {
          ...interview,
          questionIndex: endReason
            ? def.questions.length
            : Math.min(interview.raisedBankIds?.length ?? 0, def.questions.length),
        },
      },
      displayText: text,
      ended: endReason !== undefined,
    };
  };

  const heard = [def.client.name, ...history.map((turn) => turn.candidateText), said].join("\n");
  const ask = async (message: string, moves: boolean): Promise<ProspectReply> => {
    const started = Date.now();
    const reply = await askProspect(ai, def, script, message);
    const first = checkedLine(reply.say, script.text, heard);
    const early = moves ? heldBack(script, progress, reply) : undefined;
    const note = {
      ...(first.empty ? { you_cannot_say: first.removed, because: "not in the script" } : {}),
      ...(early
        ? {
            you_cannot_agree_yet: `"${early.line}" (${early.id}) has not been both raised and answered. If what they said does answer it, list it in answered. If not, do not agree: raise it or come back to it.`,
          }
        : {}),
    };
    if (Object.keys(note).length === 0 || Date.now() - started > RETRY_WITHIN_MS) return reply;
    const again = `${message}\n${JSON.stringify(note)}`;
    return askProspect(ai, def, script, again).catch(() => reply);
  };
  const checked = (say: string): string => {
    const { text, removed } = checkedLine(say, script.text, heard);
    if (removed.length > 0) {
      console.warn(JSON.stringify({ event: "prospect_line_removed", session: state.id, removed }));
    }
    return text;
  };

  const trouble = troubleIn(input);
  if (trouble) {
    const inARow = runOf(state.turns, troubled);
    const again = { ...progress, emptyTurns: (progress.emptyTurns ?? 0) + 1 };
    const mark = {
      ...("silence" in input ? { silent: true } : {}),
      ...("sttError" in input ? { fallbackCause: input.sttError } : {}),
      ...(trouble === "words_unclear" ? { fallbackCause: "empty" as const } : {}),
    };
    if (trouble === "lost_by_our_system" && runOf(state.turns, lost) + 1 >= FAILURES_TO_STOP) {
      return finish({ ...mark, text: OUR_SIDE_END }, again, "prospect_ended");
    }
    try {
      const message = turnMessage(history, progress, { trouble, inARow: inARow + 1 });
      const reply = await ask(message, false);
      return finish({ ...mark, text: checked(reply.say) }, again);
    } catch {
      const failure = { ...mark, aiFailed: true };
      if (failedRun(state.turns) + 1 >= FAILURES_TO_STOP) {
        return finish({ ...failure, text: OUR_SIDE_END }, again, "prospect_ended");
      }
      const text = trouble === "nothing_heard" ? STILL_THERE : SAY_AGAIN;
      return finish({ ...failure, text: inARow > 0 ? OUR_SIDE : text }, again);
    }
  }

  let reply: ProspectReply;
  try {
    reply = await ask(turnMessage(history, progress, { said }), true);
  } catch (error) {
    const run = failedRun(state.turns) + 1;
    const stops = run >= FAILURES_TO_STOP;
    const text = stops ? OUR_SIDE_END : run > 1 ? OUR_SIDE : SAY_AGAIN;
    const end = stops ? "prospect_ended" : undefined;
    return finish({ text, fallbackCause: causeOf(error) }, progress, end);
  }
  const applied = applyReply(script, progress, reply, base.index);
  const reasons = { no: undefined, booked: "interview_complete", no_meeting: "prospect_ended" };
  return finish(
    { text: checked(applied.say), meaning: reply.meaning.slice(0, 200) },
    applied.progress,
    reasons[applied.end] as SessionState["endReason"],
  );
}

export function startScriptCall(state: SessionState): SessionState {
  return state.interview
    ? { ...state, interview: { ...state.interview, harnessEnabled: true, scriptCall: true } }
    : state;
}
