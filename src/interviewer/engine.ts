import { checkReply, profileForDefinition } from "../harness/gate.ts";
import {
  bankItems,
  canClose,
  repairAnswer,
  routeCandidate,
  topicOf,
  topicsOf,
  unraisedRequired,
} from "../harness/router.ts";
import type { CallTurn, SessionState, TurnBase, TurnInput } from "../types/index.ts";
import type { InterviewDefinition } from "./definition.ts";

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
}

export interface Interviewer {
  next(input: InterviewerInput): Promise<InterviewerReply>;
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

  if (def.mode === "mock-call" && (!("text" in input) || input.text.trim() === "")) {
    const emptyTurns = (progress.emptyTurns ?? 0) + 1;
    const cause = "text" in input ? "empty" : input.sttError;
    if (emptyTurns >= 3) {
      const text = "I still can't hear you, so I'll let you go. Thanks for calling.";
      const turn: CallTurn = {
        ...turnBase,
        prospect: { lineId: null, text },
        fallbackCause: cause,
      };
      return {
        state: {
          ...state,
          turns: [...state.turns, turn],
          endReason: "prospect_ended",
          interview: { ...progress, emptyTurns },
        },
        displayText: text,
        ended: true,
      };
    }
    const text = "Sorry, I didn't catch that. Could you say that again?";
    const turn: CallTurn = { ...turnBase, prospect: { lineId: null, text }, fallbackCause: cause };
    return {
      state: {
        ...state,
        turns: [...state.turns, turn],
        interview: { ...progress, emptyTurns },
      },
      displayText: text,
      ended: false,
    };
  }
  if (!("text" in input) || input.text.trim() === "") {
    // Nothing understood. Ask the next scripted question rather than burning a follow-up
    // on silence; the transcript keeps the fallback cause for the reviewer.
    const cause = "text" in input ? "empty" : input.sttError;
    const nextQuestion = def.questions[progress.questionIndex + 1];
    const result = nextQuestion ? advance(nextQuestion.text) : close(def.closing);
    const last = result.state.turns[result.state.turns.length - 1];
    if (last) last.fallbackCause = cause;
    return result;
  }
  turnBase.candidateText = input.text;

  if (def.mode === "mock-call" && harness) {
    // Echo guard: prospect audio picked up by the mic and transcribed back
    // must not advance topics. Silence and echo wait for the candidate.
    const lastProspect = [...state.turns].reverse().find((turn) => turn.prospect?.text)
      ?.prospect?.text;
    if (lastProspect) {
      const words = (value: string) =>
        new Set(
          value
            .toLowerCase()
            .replace(/[^a-z0-9 ]/g, " ")
            .split(/\s+/)
            .filter((w) => w.length > 2),
        );
      const candidateWords = words(input.text);
      const prospectWords = words(lastProspect);
      const overlap = [...candidateWords].filter((w) => prospectWords.has(w)).length;
      if (candidateWords.size >= 2 && overlap / candidateWords.size >= 0.6) {
        const text = "Sorry, I didn't catch that. Could you say that again?";
        const turn: CallTurn = { ...turnBase, prospect: { lineId: null, text } };
        return {
          state: { ...state, turns: [...state.turns, turn], interview: { ...progress } },
          displayText: text,
          ended: false,
        };
      }
    }
  }

  if (def.mode === "mock-call" && harness) {
    return dynamicMockTurn(def, state, progress, turnBase, input.text, interviewer);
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

/** Dynamic mock-call turn. Direct questions pull the matching bank item in any
 *  order. Close is blocked until the required set is raised. Pitch or stall
 *  introduces one unraised objection. Model phrases only when router has no
 *  direct answer, and gate checks every model sentence before speech. */
async function dynamicMockTurn(
  def: InterviewDefinition,
  state: SessionState,
  progress: NonNullable<SessionState["interview"]>,
  turnBase: TurnBase,
  candidateText: string,
  interviewer: Interviewer,
): Promise<{ state: SessionState; displayText: string; ended: boolean }> {
  const raised = progress.raisedBankIds ?? [];
  const handled = progress.handledBankIds ?? [];
  const route = routeCandidate(def, candidateText, raised);
  const candidateTopics = topicsOf(candidateText);
  // Off-script exclusion vetoes every relevance clause below: a permit
  // question mentioning the city or residents is still off-script.
  const excludedTopic = /\b(permit|parking|restaurant|lunch|mayor|building|forms?|desk)\b/i.test(
    candidateText,
  );
  const newlyHandled = excludedTopic
    ? []
    : bankItems(def)
        .filter(
          (item) =>
            item.required && candidateTopics.includes(item.topic) && !raised.includes(item.id),
        )
        .map((item) => item.id);
  const nextHandled = [...handled, ...newlyHandled.filter((id) => !handled.includes(id))];
  const covered = raised; // candidate mentions never mark handled
  const profile = profileForDefinition(def.id);
  const isGary = def.id.includes("gary");
  const scenarioWords = isGary
    ? /\b(cubby|paperless|bills?|mail|utility|utilities|city|residents?|xpress|gary|centerville|farmington|approve|security|budget|older|paper)\b/i
    : /\b(can-am|telematics|gps|fleet|trucks?|tracking|john|busy|information)\b/i;
  const shortAck =
    /^(yes\b.*|yes|yeah|yep|ok|okay|sure|right|got it|understood|exactly|absolutely)[.!]?$/i.test(
      candidateText.trim(),
    );
  const relevantEarly =
    !excludedTopic &&
    (shortAck ||
      candidateTopics.length > 0 ||
      scenarioWords.test(candidateText) ||
      /\b(book|schedule|meeting|minutes|invite|calendar|hi|hello|hey|this is|my name|calling from|repeat|say that again)\b/i.test(
        candidateText,
      ));
  const hasExplicitTime =
    /\b\d{1,2}:\d{2}\s*(am|pm)?\b|\b\d{1,2}\s*(am|pm)\b|tomorrow|thursday|tuesday|wednesday|monday|friday/i.test(
      candidateText,
    );
  const speak = (
    text: string,
    itemId?: string | string[],
    extra?: { confirmPending?: boolean },
  ) => {
    const ids = itemId === undefined ? [] : Array.isArray(itemId) ? itemId : [itemId];
    const nextRaised = [...raised, ...ids.filter((id) => !raised.includes(id))];
    const turn: CallTurn = { ...turnBase, prospect: { lineId: null, text } };
    return {
      state: {
        ...state,
        turns: [...state.turns, turn],
        interview: {
          ...progress,
          questionIndex: nextRaised.length,
          followUpsUsed: 0,
          raisedBankIds: nextRaised,
          handledBankIds: nextHandled,
          emptyTurns: 0,
          ...(extra ?? {}),
        },
      },
      displayText: text,
      ended: false,
    };
  };
  const closeNow = () => {
    const turn: CallTurn = { ...turnBase, prospect: { lineId: null, text: def.closing } };
    return {
      state: {
        ...state,
        turns: [...state.turns, turn],
        endReason: "interview_complete" as const,
        interview: { ...progress, questionIndex: def.questions.length, raisedBankIds: raised },
      },
      displayText: def.closing,
      ended: true,
    };
  };

  if (!relevantEarly && route.kind !== "repair") {
    return speak("Sorry, who did you say you're with? What is this about?");
  }
  if (progress.confirmPending) {
    // A correction after a yes-prefix is not a confirmation: "Yes, but not
    // Thursday. Friday instead." re-confirms the new time, never closes.
    const correction =
      /\bbut\b[^.]*\b(not|no|instead|change|different)\b/i.test(candidateText) ||
      /\binstead\b/i.test(candidateText) ||
      /\bnot\s+(thursday|tuesday|wednesday|monday|friday|tomorrow|\d)/i.test(candidateText) ||
      /\b(change|move|reschedule)\b/i.test(candidateText);
    if (correction || /^(no|nope|not)\b/i.test(candidateText.trim())) {
      if (hasExplicitTime)
        return speak("Just to confirm, that new time works instead?", undefined, {
          confirmPending: true,
        });
      return speak("No problem. What time would work instead?", undefined, {
        confirmPending: false,
      });
    }
    if (/^(yes|yeah|yep|sure|ok|okay|correct|confirmed)\b/i.test(candidateText.trim()))
      return closeNow();
  }
  const modelPhrase = async (grounding: string | undefined, fallback: string) => {
    if (interviewer instanceof FakeInterviewer) return fallback;
    try {
      const reply = await Promise.race([
        interviewer.next({
          def,
          questionIndex: progress.questionIndex,
          followUpsUsed: progress.followUpsUsed,
          recentTurns: state.turns.slice(-RECENT_TURN_LIMIT),
          candidateText,
          grounding: `${grounding ?? ""} Conversation state: already raised topics ${raised.join(", ") || "none"}. Never repeat an objection or earlier wording. Acknowledge what the candidate just said specifically, raise at most one new concern, then wait.`,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("model timeout")), 4000),
        ),
      ]);
      const gate = profile
        ? checkReply(profile, reply.text, { canClose: canClose(def, covered) })
        : { allowed: !/\$\s?\d/.test(reply.text), violations: [] as string[] };
      if (
        gate.allowed &&
        reply.action !== "close" &&
        reply.text.trim() !== "" &&
        preservesFact(route.item?.topic, reply.text) &&
        !state.turns.some(
          (t) => t.prospect.text.trim().toLowerCase() === reply.text.trim().toLowerCase(),
        )
      ) {
        return reply.text;
      }
    } catch {
      // Deterministic bank fallback below.
    }
    return fallback;
  };

  if (route.kind === "repair" && route.answer) {
    const last = [...state.turns].reverse().find((turn) => turn.prospect.text)?.prospect.text;
    return speak(route.answer === "__REPEAT_LAST__" ? (last ?? def.opening) : route.answer);
  }
  if (route.kind === "direct_question" && route.answer) {
    if (route.item?.topic === "vague_bill_volume" && (route.topics ?? []).length <= 1)
      return speak("I'm not sure. Maybe a few thousand?", route.item.id);
    const grounding = route.item
      ? `Matched bank item [${route.item.id}] topic ${route.item.topic}: ${route.answer}. Phrase this in your own natural words, preserve the fact exactly, short, in character.`
      : "Off-script question. Improvise a plausible human reaction in character, noncommittal, no invented figures, prices, contracts, or named contacts, then steer back naturally.";
    const extraTopics = (route.topics ?? []).filter((topic) => topic !== route.item?.topic);
    const fullGrounding =
      extraTopics.length > 0
        ? `${grounding} Candidate also asked about ${extraTopics.join(", ")}. Address both briefly if you can without inventing facts. Already raised: ${raised.join(", ") || "none"}. Do not repeat earlier wording.`
        : `${grounding} Already raised: ${raised.join(", ") || "none"}. Do not repeat earlier wording.`;
    const extraItems = bankItems(def).filter((item) => extraTopics.includes(item.topic));
    const fallback =
      extraItems.length > 0
        ? [route.answer, ...extraItems.map((item) => item.text)].join(" ")
        : route.answer;
    const spoken = await modelPhrase(fullGrounding, fallback);
    const ids = [
      ...(route.item && preservesFact(route.item.topic, spoken) ? [route.item.id] : []),
      ...extraItems.filter((item) => preservesFact(item.topic, spoken)).map((item) => item.id),
    ];
    return speak(spoken, ids);
  }
  if (route.kind === "close_attempt") {
    if (
      /\b(not|no|never|don'?t|do not)\b[^.]*\b(book|schedule|meeting|invite)\b/i.test(candidateText)
    )
      return speak("Understood, no meeting. What else did you want to cover?");
    // Both scenarios confirm before closing; Johan never closes on the ask.
    if (canClose(def, covered) && hasExplicitTime)
      return speak(
        isGary
          ? "Just to confirm, that time works for 20 minutes with Gary?"
          : "Just to confirm, that time works for the meeting?",
        undefined,
        { confirmPending: true },
      );
    if (canClose(def, covered)) return speak("What time works for that 20 minutes?");
    const next = unraisedRequired(def, covered)[0];
    if (next) return speak(next.text, next.id);
    return closeNow();
  }
  if (route.kind === "greeting" && route.answer) {
    const grounding = `Matched bank item topic ${route.item?.topic}: ${route.answer}. Phrase naturally in your own words, preserve the time limit fact.`;
    return speak(await modelPhrase(grounding, route.answer), route.item?.id);
  }
  // Pitch, stall, or unknown: let the model react, gate-checked. A model line
  // that agrees early or breaks guardrails is replaced by an unraised objection.
  try {
    const reply = await Promise.race([
      interviewer.next({
        def,
        questionIndex: progress.questionIndex,
        followUpsUsed: progress.followUpsUsed,
        recentTurns: state.turns.slice(-RECENT_TURN_LIMIT),
        candidateText,
        grounding: `Already raised topics: ${raised.join(", ") || "none"}. Never repeat an objection or earlier wording. Acknowledge the candidate answer specifically first. Raise at most one new concern, then wait for their answer. Do not close or mention an invite unless they explicitly agreed to a time.`,
      }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("model timeout")), 4000)),
    ]);
    const gate = profile
      ? checkReply(profile, reply.text, { canClose: canClose(def, covered) })
      : { allowed: true, violations: [] as string[] };
    const priorLines = state.turns.map((turn) => turn.prospect.text.toLowerCase());
    const repeatedLine = priorLines.includes(reply.text.trim().toLowerCase());
    const replyTopic = topicOf(reply.text);
    const repeatedTopic =
      replyTopic !== undefined &&
      bankItems(def).some((item) => item.topic === replyTopic && raised.includes(item.id));
    if (
      gate.allowed &&
      reply.action !== "close" &&
      reply.text.trim() !== "" &&
      !repeatedLine &&
      !repeatedTopic &&
      !/keep an eye out for that invite/i.test(reply.text)
    ) {
      const topic = topicOf(reply.text);
      const item = unraisedRequired(def, covered).find((entry) => entry.topic === topic);
      return speak(reply.text, item?.id);
    }
  } catch {
    // Fall through to deterministic objection below.
  }
  const next = unraisedRequired(def, covered)[0];
  if (next) return speak(next.text, next.id);
  return speak("Alright. What would the next step look like?");
}

const FACT_PATTERNS: Record<string, RegExp> = {
  vague_bill_volume: /few thousand|not sure|don't know|do not know/i,
  xpress_bill_pay: /xpress/i,
  security: /secur|privacy|resident data/i,
  cost: /cost|price|pricing/i,
  older_residents: /older|elderly|senior|paper/i,
  too_small: /small/i,
  cannot_approve_alone: /approve|alone|decision/i,
  it_budget: /\bIT\b|budget/i,
  busy: /busy|30 seconds|thirty/i,
  thirty_seconds: /30 seconds|thirty|busy|quick/i,
  already_have_gps: /gps|tracking|telematics/i,
  send_information: /send|email|information/i,
  need_to_think: /think|consider/i,
};

function preservesFact(topic: string | undefined, text: string): boolean {
  if (!topic) return true;
  const pattern = FACT_PATTERNS[topic];
  return pattern ? pattern.test(text) : true;
}
