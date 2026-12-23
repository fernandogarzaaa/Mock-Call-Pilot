import type { InterviewDefinition } from "../interviewer/definition.ts";
import { FakeInterviewer, freshInterviewState, interviewTurnStep } from "../interviewer/engine.ts";
import type { InterviewProgress, SessionState } from "../types/index.ts";
import { says } from "./match.ts";
import { type Objection, type Scenario, scenarioFor } from "./scenario.ts";

export interface RehearsedLine {
  who: "Caller" | "Prospect";
  text: string;
}

export interface RehearsedCall {
  title: string;
  passed: boolean;
  outcome: string;
  lines: RehearsedLine[];
}

type NextLine = (turn: number, progress: InterviewProgress) => string | null;

const GOOD_CALL_TURNS = 40;
const STUCK_AFTER = 4;
const BAD_CALL_TURNS = 10;

const CHATTER = [
  "My cousin painted his garage bright green over the holidays.",
  "I think football was much better twenty years ago, honestly.",
  "Purple elephants would look wonderful in a big parade.",
  "My neighbor plays the trumpet every single evening after dinner.",
  "I had pancakes with strawberries for breakfast, and they were lovely.",
  "There was a fantastic movie about pirates on television last night.",
  "My grandmother knits sweaters for her three little dogs.",
];

const plainWords = (keyword: string): string => keyword.replaceAll(" + ", " ");

function booked(state: SessionState): boolean {
  const { slot, confirmedTurnIndex } = state.interview ?? {};
  return Boolean(slot?.day && slot.time) || confirmedTurnIndex !== undefined;
}

async function play(def: InterviewDefinition, turns: number, next: NextLine) {
  let state = freshInterviewState(def, "rehearsal", "Rehearsal", new Date(0));
  const lines: RehearsedLine[] = [
    { who: "Prospect", text: state.turns[0]?.prospect.text ?? def.opening },
  ];
  const caller = new FakeInterviewer();
  for (let turn = 0; turn < turns && state.interview && !state.endReason; turn++) {
    const text = next(turn, state.interview);
    if (text === null) break;
    const step = await interviewTurnStep(def, state, { text }, 0, caller);
    state = step.state;
    lines.push({ who: "Caller", text }, { who: "Prospect", text: step.displayText });
  }
  return { state, lines };
}

function answerTo(objection: Objection, answerWords: string[], tries: number): string {
  const word = (at: number) => plainWords(answerWords[at % answerWords.length] ?? "that");
  const points = `The short answer is ${word(tries * 2)}, and also ${word(tries * 2 + 1)}.`;
  return tries === 0 && objection.goodAnswer
    ? `${objection.goodAnswer.replace(/[.\s]*$/, ".")} ${points}`
    : points;
}

async function goodCall(
  def: InterviewDefinition,
  scenario: Scenario,
  when: string,
): Promise<RehearsedCall> {
  const { config, close } = scenario;
  const company = config?.company?.[0] ?? def.client.name;
  const [first, second] = (config?.product ?? config?.onTopicWords ?? []).map(plainWords);
  const tries = new Map<string, number>();
  let stuckOn: Objection | undefined;
  const { state, lines } = await play(def, GOOD_CALL_TURNS, (turn, progress) => {
    if (turn === 0) return `Hi, this is Sam calling from ${company}.`;
    if (turn === 1)
      return `We help places like yours with ${first ?? "this"} and ${second ?? "more"}.`;
    if (progress.confirmPending) return "Yes, that works for me, thank you.";
    const open = scenario.objections.find((entry) => entry.topic === progress.openBankIds?.[0]);
    if (open && !progress.agreed) {
      const tried = tries.get(open.topic) ?? 0;
      if (tried >= STUCK_AFTER) {
        stuckOn = open;
        return null;
      }
      tries.set(open.topic, tried + 1);
      const given = config?.objections.find((entry) => entry.topic === open.topic)?.answeredBy;
      return answerTo(open, given ?? config?.onTopicWords ?? [], tried);
    }
    if (progress.slot?.day && progress.slot.time) {
      if (progress.confirmedTurnIndex === undefined) {
        return "I just sent the calendar invite. Can you check that it came through?";
      }
      if (progress.purposeAsked && !progress.explained) {
        return `We will go over ${plainWords(close?.purpose?.keywords[0] ?? "it all")} together.`;
      }
      return "Great, thank you. Goodbye.";
    }
    if (progress.agreed || progress.awaitingSlot) return `How about ${when}?`;
    return "Could we book a time for that call?";
  });
  const passed = state.endReason === "interview_complete";
  const outcome = passed
    ? "The caller answered each concern and got the meeting."
    : stuckOn
      ? `The prospect never accepted an answer to "${stuckOn.line}", even with that concern's own answer words.`
      : "A caller who did everything right did not get the meeting.";
  return { title: "A good call books the meeting", passed, outcome, lines };
}

async function badCall(
  def: InterviewDefinition,
  title: string,
  script: string[],
  wrong: string,
  right: string,
): Promise<RehearsedCall> {
  const { state, lines } = await play(
    def,
    BAD_CALL_TURNS,
    (turn) => script[turn % script.length] ?? "",
  );
  const passed = !booked(state);
  return { title, passed, outcome: passed ? right : wrong, lines };
}

export async function rehearse(def: InterviewDefinition): Promise<RehearsedCall[]> {
  const scenario = scenarioFor(def);
  if (!scenario.config) return [];
  const company = scenario.config.company?.[0] ?? def.client.name;
  const offTopic = CHATTER.filter(
    (line) => !says(scenario.anchors, line) && !(scenario.product && says(scenario.product, line)),
  );
  const slot = scenario.close?.times?.[0] ?? { day: "Tuesday", time: "10 AM" };
  const when = `${slot.day} at ${slot.time}`;
  const ask = `Can we book a call for ${when}?`;
  return [
    await goodCall(def, scenario, when),
    await badCall(
      def,
      "Talking about something else books nothing",
      offTopic.flatMap((line, i) => (i % 2 === 1 ? [line, ask] : [line])),
      "A caller who only talked about other things still got the meeting.",
      "The caller talked about other things and got no meeting.",
    ),
    await badCall(
      def,
      "Asking for the meeting straight away books nothing",
      [
        `Hi, this is Sam from ${company}. ${ask}`,
        ask,
        `So does ${when} work for you?`,
        `I just need a yes. ${when}?`,
      ],
      "A caller who answered no concern still got the meeting.",
      "The caller asked again and again, answered nothing, and got no meeting.",
    ),
  ];
}
