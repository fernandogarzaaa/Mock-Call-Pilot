import type { InterviewDefinition } from "../interviewer/definition.ts";
import type { InterviewProgress, SessionState, TurnBase } from "../types/index.ts";
import { checkReply, splitSentences } from "./gate.ts";
import {
  asksToClose,
  type BankItem,
  bankItems,
  canClose,
  isSubstantive,
  routeCandidate,
  scenarioTopics,
  UNHEARD_LINE,
  unraisedRequired,
} from "./router.ts";
import { type ObjectionRule, relevanceOf, scenarioFor } from "./scenario.ts";
import {
  agreesTo,
  isBareAck,
  isQuestion,
  isRefusal,
  refusesMeeting,
  refusesSlot,
  type Slot,
  sameSlot,
  similarity,
  slotText,
  spokenSlot,
  wordsOf,
} from "./utterance.ts";

export interface MockStep {
  state: SessionState;
  displayText: string;
  ended: boolean;
}

export type Phrase = (grounding: string) => Promise<{ text: string; action: string }>;

const REPEAT_LIMIT = 0.7;

const UNHEARD = [
  UNHEARD_LINE,
  "You cut out for a second there. Say that again?",
  "Sorry, the line dropped. What was that?",
];
const CLARIFY = [
  "Sorry, who did you say you're with? What is this about?",
  "I'm not following you. Sorry, who did you say you're with?",
  "You may have the wrong number. Again, who did you say you're with?",
];
const NUDGE = [
  "Okay. So what's your answer on that?",
  "I'm still waiting on an answer there.",
  "Right. And what about what I just said?",
];
const ACK_WAIT = ["Okay. Go ahead.", "Mm-hm. What else?", "So what are you asking me for?"];
const NEXT_STEP = [
  "Alright. What would the next step look like?",
  "Okay. So where do we go from here?",
  "Fair enough. What are you proposing?",
];
const REACTIONS = [
  "Okay. And how does that help us, exactly?",
  "I'm not sure what that would change for us.",
  "What would that look like on our end?",
];
const UNKNOWN = [
  "I don't have that in front of me. What were you hoping it would change for us?",
  "Couldn't tell you off the top of my head. Why do you ask?",
  "That's not something I'd know. What are you getting at?",
];
const NO_MEETING = "Understood, no meeting. What else did you want to cover?";
const CONFIRM_AGAIN = [
  "Sorry, is that a yes for",
  "I need a yes or a no on",
  "So are we saying yes to",
];

export function say(spoken: string[], lines: string[]): string {
  const fresh = lines.find((line) => !spoken.includes(line));
  if (fresh) return fresh;
  return lines.reduce((oldest, line) =>
    spoken.lastIndexOf(line) < spoken.lastIndexOf(oldest) ? line : oldest,
  );
}

export function unheardLine(state: SessionState): string {
  return say(
    state.turns.map((turn) => turn.prospect.text),
    UNHEARD,
  );
}

function lowerFirst(text: string): string {
  return /^(?:I\b|I'|[A-Z]{2}|Xpress|GPS)/.test(text)
    ? text
    : text.replace(/^[A-Z]/, (c) => c.toLowerCase());
}

function bankLine(spoken: string[], text: string): string {
  const asks = text.trim().endsWith("?");
  return say(spoken, [
    text,
    asks ? `That's my question to you. ${text}` : `Like I said, ${lowerFirst(text)}`,
    `Same answer as before. ${text}`,
    `I've told you already. ${text}`,
  ]);
}

function voices(rule: ObjectionRule, text: string): boolean {
  return (rule.fact ?? rule.mention).test(text);
}

const THEN_ASKS =
  /,?\s+\b(?:so|and|but)\s+(?=(?:can|could|would|shall|are|does|let'?s|how about|what about)\b)/i;

function statementsIn(text: string): string {
  return splitSentences(text)
    .flatMap((sentence) => sentence.split(THEN_ASKS))
    .filter((sentence) => !isQuestion(sentence) && !asksToClose(sentence))
    .join(" ");
}

export async function mockTurn(
  def: InterviewDefinition,
  state: SessionState,
  progress: InterviewProgress,
  turnBase: TurnBase,
  candidateText: string,
  phrase: Phrase | null,
): Promise<MockStep> {
  const scenario = scenarioFor(def);
  const bank = bankItems(def);
  const spoken = state.turns.map((turn) => turn.prospect.text).filter(Boolean);
  const lastLine = spoken[spoken.length - 1] ?? def.opening;
  const raised = progress.raisedBankIds ?? [];
  let open = progress.openBankIds ?? [];
  let handled = progress.handledBankIds ?? [];
  const itemOf = (id: string | undefined): BankItem | undefined =>
    bank.find((item) => item.id === id);
  const ruleOf = (topic: string | undefined): ObjectionRule | undefined =>
    scenario.rules.find((rule) => rule.topic === topic);
  const labelOf = (id: string | undefined): string => {
    const item = itemOf(id);
    return ruleOf(item?.topic)?.label ?? item?.topic.replaceAll(/[-_]/g, " ") ?? "that";
  };

  const speak = (
    text: string,
    change: { raise?: string[]; open?: string; patch?: Partial<InterviewProgress> } = {},
  ): MockStep => {
    const nextRaised = [...new Set([...raised, ...(change.raise ?? [])])];
    const nextOpen = [...new Set([...open, ...(change.open ? [change.open] : [])])];
    return {
      state: {
        ...state,
        turns: [...state.turns, { ...turnBase, prospect: { lineId: null, text } }],
        interview: {
          ...progress,
          questionIndex: nextRaised.length,
          followUpsUsed: 0,
          raisedBankIds: nextRaised,
          handledBankIds: handled,
          openBankIds: nextOpen,
          emptyTurns: 0,
          confirmPending: false,
          awaitingSlot: false,
          weakTurns: 0,
          ...(change.open ? { currentBankId: change.open } : {}),
          ...(change.patch ?? {}),
        },
      },
      displayText: text,
      ended: false,
    };
  };

  const route = routeCandidate(def, candidateText, raised);
  if (route.kind === "repair" && route.answer) {
    const line =
      route.answer === "__REPEAT_LAST__"
        ? lastLine
        : route.answer === UNHEARD_LINE
          ? unheardLine(state)
          : route.answer;
    return speak(line, {
      patch: {
        confirmPending: progress.confirmPending ?? false,
        awaitingSlot: progress.awaitingSlot ?? false,
      },
    });
  }

  const confirmSlot = (slot: Slot, lead = "Just to confirm,", tail = ""): MockStep =>
    speak(`${lead} ${slotText(slot) || "that time"} for ${scenario.meeting}${tail}?`, {
      patch: { confirmPending: true, slot },
    });
  const askForSlot = (slot: Slot): MockStep => {
    const on = slot.day && /^to/i.test(slot.day) ? slot.day.toLowerCase() : `on ${slot.day}`;
    const lines = slot.day
      ? [`What time ${on}?`, `I need an hour for that. What time ${on}?`]
      : slot.time
        ? [`What day would ${slot.time} be?`, `And which day is that, ${slot.time}?`]
        : ["What time were you thinking, and what day?", "What time and day do you have?"];
    return speak(say(spoken, lines), { patch: { awaitingSlot: true, slot } });
  };

  const accepts = (
    text: string,
    limits: { keep: string[]; newTopics: number },
  ): { ok: boolean; topics: string[] } => {
    const voiced = scenario.rules
      .filter(
        (rule) => scenario.profile.requiredObjections.includes(rule.topic) && voices(rule, text),
      )
      .map((rule) => rule.topic);
    const raisedTopics = new Set(raised.map((id) => itemOf(id)?.topic));
    const fresh = voiced.filter(
      (topic) => !raisedTopics.has(topic) && !limits.keep.includes(topic),
    );
    const keepsFacts = limits.keep.every((topic) => {
      const rule = ruleOf(topic);
      return rule ? voices(rule, text) : true;
    });
    const ok =
      checkReply(scenario.profile, text, { canClose: false }).allowed &&
      keepsFacts &&
      fresh.length <= limits.newTopics &&
      !spoken.some((prior) => similarity(prior, text) >= REPEAT_LIMIT);
    return { ok, topics: fresh };
  };
  const compose = async (
    task: string,
    limits: { keep: string[]; newTopics: number },
  ): Promise<{ text: string; topics: string[] } | null> => {
    if (!phrase) return null;
    const soFar = raised.map((id) => labelOf(id)).join("; ") || "nothing yet";
    try {
      const reply = await phrase(
        [
          task,
          `Concerns you have already voiced: ${soFar}. Do not repeat them or reuse the wording of any earlier line.`,
          `One or two short spoken sentences, at most ${scenario.profile.maxWords} words. Do not agree to a meeting, a time or an invite, and do not mention one.`,
        ].join(" "),
      );
      const text = reply.text.trim();
      if (text === "" || reply.action === "close") return null;
      const verdict = accepts(text, limits);
      return verdict.ok ? { text, topics: verdict.topics } : null;
    } catch {
      return null;
    }
  };

  const answerFor = async (): Promise<{ text: string; ids: string[] }> => {
    if (!route.item || !route.answer) {
      const reply = await compose(
        "They asked something you have no approved fact for. React the way a real person would: noncommittal, no invented figures, names, prices or promises, then turn it back to why they called.",
        { keep: [], newTopics: 0 },
      );
      return { text: reply?.text ?? say(spoken, UNKNOWN), ids: [] };
    }
    const topics = route.topics ?? [route.item.topic];
    const items = topics
      .map((topic) => bank.find((item) => item.topic === topic))
      .filter((item): item is BankItem => item !== undefined);
    const lines = items.map((item, i) =>
      bankLine(spoken, i === 0 ? (route.answer ?? item.text) : item.text),
    );
    const scripted = lines.join(" ");
    if (items.length === 1 && ruleOf(route.item.topic)?.topic === "vague_bill_volume") {
      return { text: scripted, ids: [route.item.id] };
    }
    const reply = await compose(
      `They asked a direct question. Answer it first, in your own words, keeping these facts exactly: ${lines.map((line) => `"${line}"`).join(" ")}`,
      { keep: topics, newTopics: 0 },
    );
    return { text: reply?.text ?? scripted, ids: items.map((item) => item.id) };
  };

  if (progress.confirmPending) {
    const current = progress.slot ?? {};
    const offered = spokenSlot(candidateText, true);
    const refused =
      refusesSlot(candidateText) ||
      isRefusal(candidateText) ||
      /\b(instead|reschedule|change|move it|different)\b/i.test(candidateText);
    const moved = Boolean(offered.day || offered.time) && !sameSlot(current, offered);
    if (refused || moved) {
      if (!offered.day && !offered.time) {
        return speak("No problem. What time would work instead?", {
          patch: { awaitingSlot: true, slot: {} },
        });
      }
      const slot = { ...current, ...offered };
      const placed = progress.slot === undefined || (slot.day && slot.time);
      return placed ? confirmSlot(slot, "Just to confirm,", " instead") : askForSlot(slot);
    }
    const asks = route.kind === "direct_question";
    if (asks) {
      const { text, ids } = await answerFor();
      return speak(`${text} And can you confirm ${slotText(current) || "that time"}?`, {
        raise: ids,
        patch: { confirmPending: true },
      });
    }
    if (agreesTo(current, candidateText)) {
      return {
        state: {
          ...state,
          turns: [...state.turns, { ...turnBase, prospect: { lineId: null, text: def.closing } }],
          endReason: "interview_complete",
          interview: {
            ...progress,
            questionIndex: def.questions.length,
            confirmPending: false,
            confirmedTurnIndex: turnBase.index,
          },
        },
        displayText: def.closing,
        ended: true,
      };
    }
    return speak(
      say(
        spoken,
        CONFIRM_AGAIN.map((lead) => `${lead} ${slotText(current) || "that time"}?`),
      ),
      { patch: { confirmPending: true } },
    );
  }

  const topics = scenarioTopics(def, candidateText);
  const relevance = relevanceOf(scenario, candidateText, topics);
  const ack = isBareAck(candidateText);
  if (relevance === "off") return speak(say(spoken, CLARIFY));

  const offered = spokenSlot(candidateText, progress.awaitingSlot === true);
  if (refusesMeeting(candidateText) && !offered.day && !offered.time) {
    return speak(NO_MEETING);
  }

  const raiseLine = (item: BankItem): string =>
    bankLine(spoken, ruleOf(item.topic)?.unasked ?? item.text);
  const statement = statementsIn(candidateText);
  const statementTopics = scenarioTopics(def, statement);
  const current = open.includes(progress.currentBankId ?? "") ? progress.currentBankId : undefined;
  const answered = open.filter((id) => {
    if (ack || relevance === "weak") return id === current && isSubstantive(statement);
    if (statementTopics.includes(itemOf(id)?.topic ?? "") && wordsOf(statement).length >= 3)
      return true;
    return id === current && isSubstantive(statement);
  });
  const prehandled = bank
    .filter(
      (item) => item.required && !raised.includes(item.id) && statementTopics.includes(item.topic),
    )
    .map((item) => item.id);
  handled = [...new Set([...handled, ...answered, ...prehandled])];
  open = open.filter((id) => !answered.includes(id));

  const next = unraisedRequired(def, raised)[0];
  const reask = (): MockStep | null => {
    const asked = progress.reaskedBankIds ?? [];
    const id = open.find((entry) => !asked.includes(entry)) ?? open[0];
    if (!id) return null;
    const label = labelOf(id);
    const line = say(spoken, [
      `Hold on, you skipped past ${label}. What's your answer there?`,
      `I'm not ready to set anything until I hear about ${label}.`,
      `We keep going around on this. What about ${label}?`,
    ]);
    return speak(line, {
      patch: { currentBankId: id, reaskedBankIds: [...new Set([...asked, id])] },
    });
  };

  const slot = { ...(progress.slot ?? {}), ...offered };
  const offersSlot = progress.awaitingSlot === true && Boolean(offered.day || offered.time);
  if (route.kind === "close_attempt" || offersSlot) {
    if (next) return speak(raiseLine(next), { raise: [next.id], open: next.id });
    const pushback = reask();
    if (pushback) return pushback;
    if (!canClose(def, raised, open)) return speak(say(spoken, NEXT_STEP));
    return slot.day && slot.time ? confirmSlot(slot) : askForSlot(slot);
  }
  if (route.kind === "direct_question") {
    const { text, ids } = await answerFor();
    open = open.filter((id) => !ids.includes(id));
    return speak(text, { raise: ids });
  }
  if (route.kind === "greeting" && route.answer && route.item) {
    const reply = await compose(
      `They introduced themselves. Reply in your own words and keep this fact: "${route.answer}"`,
      { keep: [route.item.topic], newTopics: 0 },
    );
    return speak(reply?.text ?? route.answer, {
      raise: [route.item.id],
      ...(route.item.required ? { open: route.item.id } : {}),
    });
  }
  if (ack && progress.awaitingSlot && !next && open.length === 0) return askForSlot(slot);
  if (ack || (current && open.includes(current) && !isSubstantive(statement))) {
    if (current && open.includes(current)) return speak(say(spoken, NUDGE));
    return speak(say(spoken, next ? ACK_WAIT : NEXT_STEP));
  }
  const weakTurns = relevance === "weak" ? (progress.weakTurns ?? 0) + 1 : 0;
  if (weakTurns > 0 && weakTurns < 3 && answered.length === 0) {
    const reply = await compose(
      "What they said does not clearly connect to your world. React briefly to their exact words and ask what it means for you. Raise no new concern.",
      { keep: [], newTopics: 0 },
    );
    return speak(reply?.text ?? say(spoken, REACTIONS), { patch: { weakTurns } });
  }

  const acknowledged = answered.map((id) => labelOf(id)).join(" and ");
  if (next) {
    const waiting = unraisedRequired(def, raised);
    const reply = await compose(
      [
        acknowledged
          ? `They just answered your concern about ${acknowledged}. Show in a few words that you heard their specific answer.`
          : "React to what they just said, specifically.",
        `Then raise one new concern, whichever follows most naturally: ${waiting.map((item) => `"${ruleOf(item.topic)?.unasked ?? item.text}"`).join(" or ")} If their words call for a follow-up first, ask that instead and raise nothing new.`,
      ].join(" "),
      { keep: [], newTopics: 1 },
    );
    if (reply) {
      const item = waiting.find((entry) => entry.topic === reply.topics[0]);
      return speak(reply.text, item ? { raise: [item.id], open: item.id } : {});
    }
    const lead = say(
      spoken.map((line) => line.split(". ")[0] ?? ""),
      ["Okay", "Alright", "I hear you", "Fair enough"],
    );
    return speak(`${lead}. ${raiseLine(next)}`, { raise: [next.id], open: next.id });
  }
  const pushback = reask();
  if (pushback) return pushback;
  const reply = await compose(
    acknowledged
      ? `They just answered your concern about ${acknowledged}. Show you heard it, then ask what they want from you.`
      : "You have no concerns left. React to what they said and ask what they want from you.",
    { keep: [], newTopics: 0 },
  );
  return speak(reply?.text ?? say(spoken, NEXT_STEP));
}
