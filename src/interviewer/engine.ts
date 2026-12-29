import { mockTurn, type Phrase, unheardStep, unreadStep } from "../harness/conversation.ts";
import { isEchoOf, spokenSlot } from "../harness/utterance.ts";
import type { CallTurn, SessionState, TurnBase, TurnInput } from "../types/index.ts";
import type { InterviewDefinition } from "./definition.ts";
import { repliesOnly } from "./interject.ts";

/**
 * The interview live loop, prep/live/post style after DeepInterview (Apache-2.0, see
 * THIRD_PARTY_NOTICES.md): the definition is the precomputed plan (questions, probes,
 * budgets, rubric), this engine is the lean live loop, and scoring happens after the
 * call. The engine owns the state transitions and the follow-up budget; the interviewer
 * only proposes the next line. A model that asks for one follow-up too many is overruled
 * here, in code, so every candidate faces the same interview.
 */

export type InterviewAction = "follow_up" | "next_question" | "close";

export interface InterviewerInput {
  def: InterviewDefinition;
  questionIndex: number;
  followUpsUsed: number;
  recentTurns: CallTurn[];
  candidateText: string;
  /** Bank fact the model must preserve while phrasing in its own words. */
  grounding?: string;
}

export interface InterviewerReply {
  text: string;
  action: InterviewAction;
  pick?: string;
}

export type OnSpoken = (soFar: string, done: boolean) => void;

export interface Interviewer {
  next(input: InterviewerInput, onSpoken?: OnSpoken): Promise<InterviewerReply>;
}

export class InterviewerError extends Error {
  readonly kind: "interviewer_error" | "interviewer_timeout" | "interviewer_refusal";
  constructor(kind: InterviewerError["kind"]) {
    super(kind);
    this.kind = kind;
  }
}

/**
 * Deterministic interviewer for demo mode and for servers without an Anthropic key.
 * It spends the follow-up budget on the seeded probes, in order, then moves on. The
 * interview still runs end to end and still scores later if a key appears; only the
 * follow-ups are scripted instead of adaptive.
 */
export class FakeInterviewer implements Interviewer {
  async next(input: InterviewerInput): Promise<InterviewerReply> {
    const question = input.def.questions[input.questionIndex];
    if (!question) return { text: input.def.closing, action: "close" };
    const probe = question.probes[input.followUpsUsed];
    if (probe !== undefined && input.followUpsUsed < question.followUpBudget) {
      return { text: probe, action: "follow_up" };
    }
    const next = input.def.questions[input.questionIndex + 1];
    if (next) return { text: next.text, action: "next_question" };
    return { text: input.def.closing, action: "close" };
  }
}

/** Opening turn. Mock call: pickup greeting only, candidate speaks first, no beat
 *  concatenated. Interview: greeting plus first scripted question. */
export function interviewOpening(def: InterviewDefinition, harness = true): CallTurn {
  if (def.mode === "mock-call" && harness) {
    return {
      index: 0,
      clientMs: 0,
      candidateText: "",
      prospect: { lineId: null, text: def.opening },
    };
  }
  const first = def.questions[0];
  const text = first ? `${def.opening} ${first.text}` : def.opening;
  return { index: 0, clientMs: 0, candidateText: "", prospect: { lineId: null, text } };
}

export function freshInterviewState(
  def: InterviewDefinition,
  id: string,
  name: string,
  now: Date,
  harness = true,
): SessionState {
  return {
    id,
    name,
    stage: "d1_attention",
    usedObjections: [],
    turns: [interviewOpening(def, harness)],
    startedAt: now.toISOString(),
    interview: {
      definitionId: def.id,
      definitionVersion: def.version,
      mode: def.mode,
      questionIndex: 0,
      followUpsUsed: 0,
      harnessEnabled: harness,
      ...(def.mode === "mock-call" && harness
        ? { raisedBankIds: [], handledBankIds: [], emptyTurns: 0 }
        : {}),
    },
  };
}

const RECENT_TURN_LIMIT = 16;

/**
 * One interview turn. The candidate just answered the current question (or a follow-up
 * on it). The interviewer proposes; the engine disposes:
 * - follow_up inside budget: stay on the question, spend one budget.
 * - follow_up past budget: overruled, ask the next scripted question instead.
 * - next_question: advance, budget resets. Past the last question this becomes close.
 * - close, or next_question past the end: say the fixed closing, end interview_complete.
 * - interviewer failure or empty transcription: move to the next scripted question with
 *   no acknowledgement, so a vendor outage shortens the interview instead of killing it.
 */
export async function interviewTurnStep(
  def: InterviewDefinition,
  state: SessionState,
  input: TurnInput,
  clientMs: number,
  interviewer: Interviewer,
  harness = true,
  practice = false,
): Promise<{ state: SessionState; displayText: string; ended: boolean }> {
  const progress = state.interview;
  if (!progress) throw new Error("interviewTurnStep on a session with no interview progress");
  const turnBase: TurnBase = { index: state.turns.length, clientMs, candidateText: "" };

  const advance = (text: string): { state: SessionState; displayText: string; ended: boolean } => {
    const nextIndex = progress.questionIndex + 1;
    const nextQuestion = def.questions[nextIndex];
    if (!nextQuestion) return close(def.closing);
    const turn: CallTurn = { ...turnBase, prospect: { lineId: null, text } };
    return {
      state: {
        ...state,
        turns: [...state.turns, turn],
        interview: { ...progress, questionIndex: nextIndex, followUpsUsed: 0 },
      },
      displayText: text,
      ended: false,
    };
  };
  const close = (text: string): { state: SessionState; displayText: string; ended: boolean } => {
    const turn: CallTurn = { ...turnBase, prospect: { lineId: null, text } };
    return {
      state: {
        ...state,
        turns: [...state.turns, turn],
        endReason: "interview_complete",
        interview: {
          ...progress,
          questionIndex: def.questions.length,
          followUpsUsed: progress.followUpsUsed,
        },
      },
      displayText: text,
      ended: true,
    };
  };

  if (!("text" in input)) return unreadStep(state, progress, turnBase, input.sttError);
  if (def.mode === "mock-call" && input.text.trim() === "") {
    return unheardStep(state, progress, turnBase, {
      practice,
      silence: def.harness?.silence,
      fallbackCause: "empty",
    });
  }
  if (input.text.trim() === "") {
    // Nothing understood. Ask the next scripted question rather than burning a follow-up
    // on silence; the transcript keeps the fallback cause for the reviewer.
    const nextQuestion = def.questions[progress.questionIndex + 1];
    const result = nextQuestion ? advance(nextQuestion.text) : close(def.closing);
    const last = result.state.turns[result.state.turns.length - 1];
    if (last) last.fallbackCause = "empty";
    return result;
  }
  turnBase.candidateText = input.text;

  if (def.mode === "mock-call" && harness) {
    const spoken = state.turns.flatMap((turn) => turn.prospect.text || []).slice(-3);
    const slot = progress.agreed ? spokenSlot(input.text) : {};
    const confirms = Boolean(slot.day && slot.time);
    if (!confirms && spoken.some((line) => isEchoOf(input.text, line))) {
      return unheardStep(state, progress, turnBase, { practice, echo: true });
    }
    const before = { ...state, turns: repliesOnly(def, state.turns) };
    const phrase: Phrase | null =
      interviewer instanceof FakeInterviewer
        ? null
        : (grounding, { withinMs = PHRASE_DEADLINE_MS, wordsOnly = false } = {}) =>
            withDeadline(
              (started) =>
                new Promise<InterviewerReply>((resolve, reject) => {
                  const listen: OnSpoken = (text, done) => {
                    if (!text.trim()) return;
                    started();
                    if (wordsOnly && done) resolve({ text: text.trim(), action: "follow_up" });
                  };
                  interviewer
                    .next(
                      {
                        def,
                        questionIndex: progress.questionIndex,
                        followUpsUsed: progress.followUpsUsed,
                        recentTurns: before.turns
                          .filter((t) => !t.silent)
                          .slice(-RECENT_TURN_LIMIT),
                        candidateText: input.text,
                        grounding,
                      },
                      listen,
                    )
                    .then(resolve, reject);
                }),
              withinMs,
            );
    const step = await mockTurn(def, before, progress, turnBase, input.text, phrase, practice);
    const turns = [...state.turns, ...step.state.turns.slice(state.turns.length)];
    return { ...step, state: { ...step.state, turns } };
  }

  let reply: InterviewerReply;
  try {
    reply = await interviewer.next({
      def,
      questionIndex: progress.questionIndex,
      followUpsUsed: progress.followUpsUsed,
      recentTurns: state.turns.slice(-RECENT_TURN_LIMIT),
      candidateText: input.text,
    });
  } catch {
    const nextQuestion = def.questions[progress.questionIndex + 1];
    return nextQuestion ? advance(nextQuestion.text) : close(def.closing);
  }

  const question = def.questions[progress.questionIndex];
  if (
    reply.action === "follow_up" &&
    question &&
    progress.followUpsUsed < question.followUpBudget
  ) {
    const turn: CallTurn = { ...turnBase, prospect: { lineId: null, text: reply.text } };
    return {
      state: {
        ...state,
        turns: [...state.turns, turn],
        interview: { ...progress, followUpsUsed: progress.followUpsUsed + 1 },
      },
      displayText: reply.text,
      ended: false,
    };
  }
  if (reply.action === "close") return close(def.closing);
  // next_question, or a follow_up the budget overrules.
  const nextQuestion = def.questions[progress.questionIndex + 1];
  if (!nextQuestion) return close(def.closing);
  return advance(reply.action === "next_question" ? reply.text : nextQuestion.text);
}

export const PHRASE_DEADLINE_MS = 4000;

const FINISH_WITHIN_MS = 2000;

async function withDeadline<T>(work: (started: () => void) => Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let writing = false;
  const deadline = new Promise<never>((_, reject) => {
    const giveUp = () => reject(new Error("model timeout"));
    timer = setTimeout(() => {
      if (writing) timer = setTimeout(giveUp, FINISH_WITHIN_MS);
      else giveUp();
    }, ms);
  });
  const started = () => {
    writing = true;
  };
  try {
    return await Promise.race([work(started), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
