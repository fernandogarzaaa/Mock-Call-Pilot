import type { InterviewDefinition } from "../interviewer/definition.ts";
import type { CallTurn, InterviewProgress, SessionState, TurnBase } from "../types/index.ts";
import { arrangeMeeting } from "./close.ts";
import { checkReply, splitSentences } from "./gate.ts";
import { invents } from "./invented.ts";
import { matcher as buildMatcher, type Matcher, says } from "./match.ts";
import { asksToClose, REPEAT_LAST, repairAnswer, UNHEARD_LINE } from "./router.ts";
import {
  driftIn,
  type Objection,
  OFF_TOPIC_LINES,
  type Scenario,
  scenarioFor,
  showsProduct,
  withoutCompany,
} from "./scenario.ts";
import {
  agreesTo,
  asksAddress,
  asksPermission,
  asksReceipt,
  asksToAgree,
  asksWhen,
  asksZone,
  clauses,
  introduces,
  inventedFigure,
  isBareAck,
  isQuestion,
  isRefusal,
  isSmallTalk,
  nameCheck,
  offersMaterial,
  refusesMeeting,
  refusesSlot,
  type Slot,
  sameSlot,
  saysGoodbye,
  similarity,
  slotText,
  spokenSlot,
  spokenSlots,
  wordsOf,
} from "./utterance.ts";

export interface MockStep {
  state: SessionState;
  displayText: string;
  ended: boolean;
}

export type Phrase = (
  grounding: string,
  options?: { withinMs?: number; wordsOnly?: boolean },
) => Promise<{ text: string; action: string; pick?: string }>;

const REPEAT_LIMIT = 0.7;
const SAME_ANSWER = 0.4;
const REPLY_WORDS = 45;
const LEAD_WORDS = 32;
const VERDICT_WORDS = 25;
const OPENER_WORDS = 20;
const FULL_TURN = 15;
const OPENER_WITHIN_MS = 2000;
const ANSWER_WITHIN_MS = 5500;

const UNHEARD = [
  UNHEARD_LINE,
  "You cut out for a second there. Say that again?",
  "Sorry, the line dropped. What was that?",
  "I missed that. One more time?",
  "Sorry, you're breaking up. What did you say?",
];

const LISTEN = [
  "Okay, go on.",
  "Alright. I'm listening.",
  "Mm-hm.",
  "Right. Go ahead.",
  "Okay.",
  "I hear you. Go on.",
];

const ACKS = ["Okay.", "Alright.", "I hear you.", "Fair enough.", "Right."];

const UNKNOWN = [
  "I don't have that in front of me.",
  "Couldn't tell you off the top of my head.",
  "That's not something I'd know.",
  "I'm not sure about that one.",
];

const FILLER_SENTENCE =
  /^(?:yeah|yep|well|honestly|look)?[,.]?\s*(?:i (?:don'?t|do not) know|i'?m not sure(?: about (?:that|it|that one))?|couldn'?t tell you|not sure)[.!]?$/i;
const FILLER_LEAD = /^(?:yeah|yep|well|honestly|look)?[,.]?\s*i (?:don'?t|do not) know,\s+/i;

/** Model hedging ("I don't know") is filler once the same reply already
 * answers. Drop it only when a substantive sentence remains, so a genuine
 * unknown still says so. Bank objection lines are added after this, so the
 * scripted "I don't know. Let me think about it." is never doubled. */
export function stripUncertaintyFiller(text: string): string {
  const kept = splitSentences(text)
    .filter((sentence) => !FILLER_SENTENCE.test(sentence.trim()))
    .map((sentence) => {
      const stripped = sentence.replace(FILLER_LEAD, "").replace(/,\s*i guess([.!]?)$/i, "$1");
      return stripped === sentence
        ? sentence
        : stripped.charAt(0).toUpperCase() + stripped.slice(1);
    })
    .filter((sentence) => sentence.trim().length > 0);
  return kept.length > 0 ? kept.join(" ") : text;
}

const HERE = ["Yeah, I'm here.", "Yep, still here.", "I can hear you."];
const LINE_CHECK =
  /^(?:(?:hello|hi|hey|sorry|okay|ok)[\s,.!?]*)*(?:[a-z]+[\s,]+)?(?:(?:are )?you (?:still )?there|(?:can|do) you (?:still )?hear me(?: (?:okay|ok|now|clearly|well))?|hello)[\s.?!]*$/i;
const FINE = "Doing alright.";
const FINE_TOO = ["Doing alright, thanks.", "Can't complain."];

const NO_MEETING = ["Understood, no meeting.", "Okay. No meeting, then."];
const GOODBYE = "Alright. Take care.";

const CONFIRM_AGAIN = [
  "Sorry, is that a yes for",
  "I need a yes or a no on",
  "So are we saying yes to",
];

const NUDGES_FOR_A_NEXT_STEP =
  /\b(?:next step|what are you (?:asking|proposing|offering|looking)|should we|(?:do|would) you (?:want|like) to (?:meet|set|book|send)|set (?:up|something)|when would|what day|what time|tell me about the (?:price|cost))\b/i;
const CONCERNS =
  /\b(?:concerns?|hesita\w+|worr(?:y|ies|ied)|holding you back|(?:any|other) questions|questions (?:for me|about)|what do you think|your thoughts|any thoughts)\b/i;
const CHOOSES =
  /\bwhich (?:one|of|works?|is|would)\b|\b(?:easier|better|best) for you\b|\byou (?:pick|choose)\b/i;
const ANYTHING =
  /\banything (?:else )?(?:(?:that )?(?:you(?:'d| would)?|we|i) (?:want|need|like|should|can|could)|for (?:us|me)|else)\b/i;
const CLAIMS =
  /\b(?:contract|signed|approved|we (?:pay|spend|mail|send|use|have been|already)|our (?:vendor|provider|contract|budget)|(?:council|mayor|board|staff|guys|crew) (?:would|will|wants?|loves?)|I can (?:sign|approve|decide|authorize)|I(?:'m| am) (?:the|a|an) \w+)\b/i;
const WON_OVER =
  /\b(?:convinced|sold|i'?m in|count me in|sounds (?:really |pretty |actually )?(?:great|good|perfect|interesting|useful|helpful|nice|amazing)|(?:great|good) idea|love (?:that|this|it|to)|(?:would|could) (?:really )?help us|tell me more|you'?re right|we (?:need|could use) (?:that|this|it))\b/i;

const LIMITS_OF_A_REACTION =
  "Raise no concern of your own, do not agree to anything, do not mention a meeting, a time, an invite, a price or a figure, and do not suggest what they should say or do next.";

const WHOLE_TURN =
  "Take in everything they said in this turn, not only the last sentence. If they asked more than one thing, answer each one. If they made more than one point, react to what matters most to you.";
const MATCH_LENGTH =
  "Match their length: a quick remark gets a few words, a long turn gets two or three short spoken sentences.";

const CHAT_LIMIT = 2;
export const OFFER_LIMIT = 300;

export function say(spoken: string[], lines: readonly string[]): string {
  const at = (line: string) => spoken.findLastIndex((text) => text.includes(line));
  return lines.reduce((best, line) => (at(line) < at(best) ? line : best));
}

const fresh = (spoken: string[], lines: readonly string[]): string | undefined =>
  lines.find((line) => !spoken.some((text) => text.includes(line)));

export function unheardLine(state: SessionState, silence?: readonly string[]): string {
  return say(
    state.turns.map((turn) => turn.prospect.text),
    silence ?? UNHEARD,
  );
}

export const MIC_CHECK_LINE =
  "I still can't hear you. Check your microphone is unmuted and close to you, then try again.";
const MIC_AGAIN_LINE = "Still nothing on this end. Check your microphone, then say that once more.";
export const MIC_END_LINE =
  "I still can't hear you, so I need to end this call. Please check your microphone and try again.";
export const SERVICE_CHECK_LINE =
  "Something isn't working on our side. It's not your microphone. Please say that once more.";
export const SERVICE_END_LINE =
  "Our system still can't turn speech into text, so this call has to stop. It's not you or your microphone. Please come back later.";

const SERVICE_STOP = 3;
const SERVICE_OUTAGE = 2;

function failedRun(all: readonly CallTurn[]): number {
  const turns = all.filter((turn) => !turn.silent);
  const readable = turns.findLastIndex(
    (turn) => turn.fallbackCause !== "stt_error" && turn.fallbackCause !== "stt_timeout",
  );
  return turns.length - 1 - readable;
}

export const transcriptionOutage = (state: SessionState): boolean =>
  failedRun(state.turns) >= SERVICE_OUTAGE;

export function unreadStep(
  state: SessionState,
  progress: InterviewProgress,
  turnBase: TurnBase,
  fallbackCause: "stt_error" | "stt_timeout",
): MockStep {
  const run = failedRun(state.turns) + 1;
  const ended = run >= SERVICE_STOP;
  const later = ended ? SERVICE_END_LINE : SERVICE_CHECK_LINE;
  const text = run >= SERVICE_OUTAGE ? later : unheardLine(state);
  const turn: CallTurn = { ...turnBase, prospect: { lineId: null, text }, fallbackCause };
  return {
    state: {
      ...state,
      turns: [...state.turns, turn],
      ...(ended ? { endReason: "prospect_ended" } : {}),
      interview: progress,
    },
    displayText: text,
    ended,
  };
}

/** One counter for every unheard cause: empty, STT error, filler, hallucination, echo.
 *  Practice ends at three so a broken mic path cannot loop. A final never hangs up on
 *  the candidate for a transcription outage; it repeats the mic check instead. */
export function unheardStep(
  state: SessionState,
  progress: InterviewProgress,
  turnBase: TurnBase,
  options: {
    practice?: boolean;
    silence?: readonly string[];
    fallbackCause?: string;
    echo?: boolean;
  } = {},
): MockStep {
  const emptyTurns = (progress.emptyTurns ?? 0) + 1;
  const ended = options.practice === true && emptyTurns >= 3;
  const text = ended
    ? MIC_END_LINE
    : emptyTurns >= 2
      ? say(
          state.turns.map((turn) => turn.prospect.text),
          [MIC_CHECK_LINE, MIC_AGAIN_LINE],
        )
      : unheardLine(state, options.silence);
  const turn = {
    ...turnBase,
    prospect: { lineId: null, text },
    ...(options.fallbackCause ? { fallbackCause: options.fallbackCause } : {}),
    ...(options.echo ? { echo: true } : {}),
  } as SessionState["turns"][number];
  return {
    state: {
      ...state,
      turns: [...state.turns, turn],
      ...(ended ? { endReason: "prospect_ended" as const } : {}),
      interview: { ...progress, emptyTurns },
    },
    displayText: text,
    ended,
  };
}

const join = (...parts: (string | null | undefined)[]): string => parts.filter(Boolean).join(" ");

const without = (text: string, line: string): string =>
  splitSentences(text)
    .filter((said) => !splitSentences(line).some((told) => similarity(said, told) >= SAME_ANSWER))
    .join(" ");

const leadInto = (lead: string | null | undefined, line: string): string =>
  lead?.includes(line) ? lead : join(without(lead ?? "", line), line);

export interface Heard {
  text: string;
  sentences: string[];
  statements: string;
  questions: string[];
  ask: boolean;
  ack: boolean;
  goodbye: boolean;
  smallTalk: boolean;
  polite: boolean;
  asksLast: boolean;
}

const withoutGreeting = (sentence: string): string[] => {
  if (!isSmallTalk(sentence)) return [sentence];
  const parts = sentence.split(/,\s*|(?=\bhow(?:'s| are| is)\b)/i).filter((part) => part.trim());
  const rest = parts.filter((part) => !isSmallTalk(part)).join(", ");
  return wordsOf(rest).length >= 4 ? [rest, ...parts.filter(isSmallTalk)] : [sentence];
};

export function hear(text: string, agreed = false): Heard {
  const sentences = splitSentences(text).flatMap(withoutGreeting);
  const polite = sentences.filter((sentence) => isSmallTalk(sentence));
  const rest = sentences.filter((sentence) => !polite.includes(sentence));
  const refused = refusesMeeting(text);
  const namesTime = (sentence: string) =>
    isQuestion(sentence) && spokenSlots(sentence).some((slot) => slot.day && slot.time);
  const asks = refused
    ? []
    : rest.filter((sentence) => asksToClose(sentence) || namesTime(sentence));
  const questions = rest.filter(
    (sentence) =>
      (isQuestion(sentence) || asksAddress(sentence)) &&
      (agreed || !asks.includes(sentence)) &&
      !asksPermission(sentence),
  );
  return {
    text,
    sentences,
    statements: rest.filter((sentence) => !questions.includes(sentence)).join(" "),
    questions,
    ask: asks.length > 0,
    ack: isBareAck(text),
    goodbye: saysGoodbye(text),
    smallTalk: polite.length > 0 && rest.length === 0,
    polite: polite.length > 0,
    asksLast: questions.length > 0 && questions.at(-1) === rest.at(-1),
  };
}

export class Turn {
  readonly def: InterviewDefinition;
  readonly scenario: Scenario;
  readonly state: SessionState;
  readonly base: TurnBase;
  readonly heard: Heard;
  readonly spoken: string[];
  readonly progress: InterviewProgress;
  readonly #phrase: Phrase | null;
  lead: string[] = [];
  reaction: string | null = null;
  verdict: boolean | null = null;
  failed = false;
  settled = false;
  #asked = false;

  constructor(
    def: InterviewDefinition,
    state: SessionState,
    progress: InterviewProgress,
    base: TurnBase,
    text: string,
    phrase: Phrase | null,
  ) {
    this.def = def;
    this.scenario = scenarioFor(def);
    this.state = state;
    this.base = base;
    this.heard = hear(text, progress.agreed === true);
    this.spoken = state.turns.map((turn) => turn.prospect.text).filter(Boolean);
    this.progress = {
      ...progress,
      raisedBankIds: [...(progress.raisedBankIds ?? [])],
      handledBankIds: [...(progress.handledBankIds ?? [])],
      openBankIds: [...(progress.openBankIds ?? [])],
      reaskedBankIds: [...(progress.reaskedBankIds ?? [])],
      askedBankIds: [...(progress.askedBankIds ?? [])],
      onceIds: [...(progress.onceIds ?? [])],
      emptyTurns: progress.emptyTurns ?? 0,
      confirmPending: progress.confirmPending ?? false,
    };
    this.#phrase = phrase;
  }

  speak(line: string, ending?: { reason: SessionState["endReason"]; confirmedBy?: number }) {
    const { state, progress } = this;
    const text = ending ? line : join(...this.lead, line);
    return {
      state: {
        ...state,
        turns: [...state.turns, { ...this.base, prospect: { lineId: null, text } }],
        ...(ending ? { endReason: ending.reason } : {}),
        interview: {
          ...progress,
          questionIndex: ending
            ? this.def.questions.length
            : (progress.raisedBankIds ?? []).filter((id) =>
                this.scenario.profile.requiredObjections.includes(id),
              ).length,
          followUpsUsed: 0,
          ...(ending?.confirmedBy === undefined ? {} : { confirmedTurnIndex: ending.confirmedBy }),
        },
      },
      displayText: text,
      ended: ending !== undefined,
    } satisfies MockStep;
  }

  objection(topic: string | undefined): Objection | undefined {
    return this.scenario.objections.find((objection) => objection.topic === topic);
  }

  get open(): Objection | undefined {
    return this.objection(this.progress.openBankIds?.[0]);
  }

  mark(
    list: "raisedBankIds" | "handledBankIds" | "reaskedBankIds" | "askedBankIds" | "onceIds",
    id: string,
  ): void {
    const ids = this.progress[list] ?? [];
    if (!ids.includes(id)) this.progress[list] = [...ids, id];
  }

  settle(objection: Objection): void {
    this.mark("handledBankIds", objection.topic);
    this.settled = true;
    this.progress.openBankIds = [];
  }

  voice(objection: Objection): string {
    this.mark("raisedBankIds", objection.topic);
    if (this.scenario.config?.close === undefined || !this.stays(objection)) {
      this.progress.openBankIds = [objection.topic];
      this.progress.currentBankId = objection.topic;
    }
    return this.bankLine(objection);
  }

  stays(objection: Objection): boolean {
    return (this.progress.handledBankIds ?? []).includes(objection.topic);
  }

  bankLine(item: { line: string; again: string[] }): string {
    return (
      fresh(this.spoken, [item.line, ...item.again]) ??
      say(this.spoken, [`Like I said. ${item.line}`, `Same answer as before. ${item.line}`])
    );
  }

  restate(objection: Objection): string {
    this.mark("reaskedBankIds", objection.topic);
    const line = fresh(this.spoken, objection.again);
    if (line) return line;
    if (objection.again.length > 0) return say(this.spoken, objection.again);
    const { label, line: first } = objection;
    return say(this.spoken, [
      `Like I said. ${first}`,
      `I'm still thinking about ${label}.`,
      `We keep going around on this. ${first}`,
    ]);
  }

  async compose(
    task: string,
    limits: { words: number; question: boolean; about?: string; opener?: boolean },
    prepared = "",
  ): Promise<string | null> {
    if (!this.#phrase || this.#asked) return null;
    this.#asked = true;
    const persona = this.scenario.config?.persona ?? [];
    try {
      const reply = await this.#phrase(
        [
          task,
          WHOLE_TURN,
          limits.opener ? "One short spoken sentence." : MATCH_LENGTH,
          `At most ${this.#most(limits.words)} words.`,
          limits.question && !this.scenario.close ? "" : "Do not ask a question.",
          this.#limits(),
          prepared,
        ]
          .filter(Boolean)
          .join(" "),
        {
          wordsOnly: !prepared,
          ...(limits.opener ? { withinMs: OPENER_WITHIN_MS } : {}),
          ...(prepared ? { withinMs: ANSWER_WITHIN_MS } : {}),
        },
      );
      const picked = prepared ? this.#picked(reply.pick) : null;
      if (picked) return this.#withRest(picked, reply.text, persona, limits);
      return reply.action === "close" ? null : this.#usable(reply.text, persona, limits);
    } catch {
      this.failed = true;
      return null;
    }
  }

  #most(words: number): number {
    return Math.min(words, this.scenario.profile.maxWords);
  }

  #usable(
    said: string,
    persona: string[],
    limits: { words: number; question: boolean; about?: string },
  ): string | null {
    if (/^none\W*$/i.test(said.trim())) return null;
    const sentences = splitSentences(stripUncertaintyFiller(this.#told(said)));
    for (let end = sentences.length; end > 0; end--) {
      const text = sentences.slice(0, end).join(" ");
      if (this.#keeps(text, persona, limits)) return text;
    }
    return null;
  }

  #withRest(
    picked: string,
    said: string,
    persona: string[],
    limits: { words: number; question: boolean; about?: string },
  ): string {
    const rest = this.#full ? this.#usable(said, persona, limits) : null;
    return join(picked, without(rest ?? "", picked));
  }

  #told(text: string): string {
    if (!this.scenario.close) return text.trim();
    return splitSentences(text)
      .filter((sentence) => !sentence.endsWith("?"))
      .join(" ");
  }

  #rebooks(text: string): boolean {
    const claimed =
      this.progress.confirmedTurnIndex === undefined &&
      /\b(?:invit\w+|accept\w*|got it|calendar|inbox)\b/i.test(text);
    const other = spokenSlots(text).some((slot) => !sameSlot(this.progress.slot ?? {}, slot));
    const backsOut =
      /\b(?:pass on|cancel|call (?:it|this) off|not (?:do|going to) (?:it|this|do)|changed my mind|rather not)\b/i;
    return claimed || other || backsOut.test(text);
  }

  #limits(): string {
    if (!this.progress.agreed) return LIMITS_OF_A_REACTION;
    const { day = "", time = "" } = this.progress.slot ?? {};
    const when = day && time ? ` on ${slotText({ day, time })}` : "";
    return `You have already agreed to ${this.scenario.meeting}${when}. Do not change it, back out, or add anything to it, and do not suggest what they should say or do next.`;
  }

  #prepared(): string {
    const { facts } = this.scenario;
    if (facts.length === 0) return "";
    return `Prepared answers: ${facts.map((fact) => `${fact.id}: "${fact.line}"`).join(" ")} If one of them answers what they asked, whatever words they used, set pick to its id. It is then said first, word for word, and text is only what it leaves out: the rest of what they asked, or your reaction to the rest of what they said. If it leaves nothing out, text is only the word none. Otherwise set pick to none.`;
  }

  #picked(pick: string | undefined): string | null {
    const fact = this.scenario.facts.find((entry) => entry.id === pick);
    return fact ? this.bankLine(fact) : null;
  }

  async respond(): Promise<string | null> {
    if (this.reaction) return this.reaction;
    const agreed = this.progress.agreed === true;
    return this.compose(
      "They asked you something. Answer it the way a busy real person would, from what you know. If you truly do not know, say so in your own words, and only then: never add an I-don't-know as filler before or after an answer you did give.",
      {
        words: REPLY_WORDS,
        question: true,
        ...(this.open && !agreed ? { about: this.open.topic } : {}),
      },
      this.#prepared(),
    );
  }

  #keeps(
    text: string,
    persona: string[],
    limits: { words: number; question: boolean; about?: string },
  ): boolean {
    const { scenario, spoken } = this;
    if (wordsOf(text).length > limits.words) return false;
    if ((!limits.question || scenario.close) && text.includes("?")) return false;
    if (!this.progress.agreed && WON_OVER.test(text)) return false;
    if ((text.match(/\?/g) ?? []).length > 1) return false;
    const canClose = this.progress.agreed === true;
    if (canClose && this.#rebooks(text)) return false;
    if (!checkReply(scenario.profile, text, { canClose }).allowed) return false;
    if (!canClose && (asksToClose(text) || offersMaterial(text))) return false;
    if (NUDGES_FOR_A_NEXT_STEP.test(text)) return false;
    if (driftIn(scenario, splitSentences(text))) return false;
    if (spoken.some((prior) => similarity(prior, text) >= REPEAT_LIMIT)) return false;
    const voiced = scenario.objections.filter((objection) => says(objection.mentions, text));
    const raised = (objection: Objection) =>
      objection.topic === limits.about || says(objection.mentions, this.heard.text);
    if (!voiced.every(raised)) return false;
    if (!scenario.profile.strictFigures) return true;
    if (persona.length > 0 && CLAIMS.test(text)) return false;
    const { day = "", time = "" } = (canClose && this.progress.slot) || {};
    return !invents(this.def, text, this.heard.text, `${day} ${time}`);
  }

  async judge(objection: Objection): Promise<boolean | null> {
    if (!this.#phrase || this.#asked || !objection.goodAnswer) return null;
    this.#asked = true;
    const asked = this.heard.questions.length > 0;
    const words = asked ? REPLY_WORDS : VERDICT_WORDS;
    try {
      const reply = await this.#phrase(
        [
          `VERDICT NEEDED. You raised this concern: "${objection.line}" Decide whether what the candidate just said answers it, as a busy, sceptical, fair person would.`,
          `It is answered when they give a real reason or solution, in any wording, such as: ${objection.goodAnswer}`,
          "It is not answered by a promise that it is worth it, by repeating the pitch, by asking for the meeting without dealing with the concern, by changing the subject, or by pressure or insults. Speech-to-text may have garbled words, so go by the meaning.",
          "Set action to next_question if it is answered and follow_up if it is not.",
          asked
            ? "They also asked you something. text answers everything they asked the way a busy real person would, and shows you heard the rest. If you truly do not know, say so in your own words, and only then: never add an I-don't-know as filler before or after an answer you did give."
            : "text is your reaction, and shows you heard the specific things they said.",
          WHOLE_TURN,
          `text is ${asked ? "one to three" : "one or two"} short spoken sentences, at most ${this.#most(words)} words.`,
          "No question. You are not won over. Do not repeat the concern, raise another, agree to anything, or mention a meeting, a time, a price or a figure.",
          asked ? this.#prepared() : "",
        ]
          .filter(Boolean)
          .join(" "),
        asked ? { withinMs: ANSWER_WITHIN_MS } : {},
      );
      if (reply.action === "close") return null;
      const limits = { words, question: false, about: objection.topic };
      const persona = this.scenario.config?.persona ?? [];
      const picked = asked ? this.#picked(reply.pick) : null;
      this.reaction = picked
        ? this.#withRest(picked, reply.text, persona, limits)
        : this.#usable(reply.text, persona, limits);
      this.verdict = reply.action === "next_question";
      return this.verdict;
    } catch {
      this.failed = true;
      return null;
    }
  }

  async acknowledge(settled: Objection): Promise<string> {
    if (this.reaction) return this.reaction;
    if (settled.goodAnswer && !this.#full) return say(this.spoken, ACKS);
    const reply = await this.compose(
      `They just answered your concern about ${settled.label}. Show you heard the specific things they said. You are neither convinced nor won over.`,
      { words: LEAD_WORDS, question: false, about: settled.topic },
    );
    return reply ?? say(this.spoken, ACKS);
  }

  async listen(): Promise<string> {
    const reply = await this.compose(
      "React in character to what they just said, then let them carry on.",
      { words: LEAD_WORDS, question: true, ...(this.open ? { about: this.open.topic } : {}) },
    );
    return reply ?? say(this.spoken, LISTEN);
  }

  get #full(): boolean {
    return wordsOf(this.heard.text).length >= FULL_TURN;
  }

  async remark(): Promise<string | null> {
    if (!this.#full) return null;
    return this.compose("React in character to what they just said.", {
      words: LEAD_WORDS,
      question: false,
    });
  }

  async follow(line: string): Promise<MockStep> {
    const { reaction } = this;
    if (reaction && line.includes(reaction)) return this.speak(line);
    if (reaction || !this.#full) return this.speak(leadInto(reaction, line));
    const lead = await this.compose(
      `Right after your words you will say this line, word for word: "${line}" Give only the part that comes before it: react to what they said, and answer anything they asked that the line does not. Do not repeat the line, give it away or argue with it. If the line already covers everything they said, text is only the word none.`,
      {
        words: OPENER_WORDS,
        question: false,
        opener: true,
        ...(this.open ? { about: this.open.topic } : {}),
      },
    );
    return this.speak(leadInto(lead, line));
  }
}

async function addresses(turn: Turn, objection: Objection, pushing: boolean): Promise<boolean> {
  const { heard, scenario, progress, spoken } = turn;
  const ends = scenario.config?.materials?.ends?.topic === objection.topic;
  const told = heard.sentences.filter((sentence) => !heard.questions.includes(sentence));
  const said = told.filter((sentence) => !ends || !offersMaterial(sentence)).join(" ");
  const words = wordsOf(said).length;
  if (heard.ack || pushing) return false;
  if (objection.askAnswers && heard.ask) return true;
  if (words < 3) return false;
  const tries = objection.again.filter((line) => spoken.some((text) => text.includes(line))).length;
  if (scenario.close && !objection.required && tries >= 2 && words >= 4) return true;
  const verdict = await turn.judge(objection);
  if (verdict !== null) return verdict;
  if (!objection.answers) {
    const statement = heard.sentences
      .flatMap((sentence) => (asksToClose(sentence) ? clauses(sentence) : sentence))
      .filter((part) => !isQuestion(part) && !asksToClose(part))
      .join(" ");
    return wordsOf(statement).length >= 5 && (!scenario.known || says(scenario.anchors, statement));
  }
  if (words >= 4 && says(objection.answers, said)) return true;
  const tried =
    (progress.reaskedBankIds ?? []).includes(objection.topic) && (!scenario.close || tries >= 2);
  const argued = told.filter((sentence) => !offersMaterial(sentence)).join(" ");
  return (
    tried &&
    wordsOf(argued).length >= 8 &&
    !heard.ask &&
    says(scenario.anchors, withoutCompany(scenario, argued))
  );
}

function nextUp(turn: Turn): Objection | undefined {
  const { progress, scenario } = turn;
  const raised = progress.raisedBankIds ?? [];
  const ready = {
    intro: progress.introduced === true,
    pitch: progress.pitched === true || (scenario.product === null && progress.introduced === true),
    ask: false,
  };
  return scenario.objections.find(
    (objection) =>
      objection.required &&
      !raised.includes(objection.topic) &&
      (progress.asked === true || ready[objection.after]),
  );
}

export function handledTooEasily(scenario: Scenario, progress: InterviewProgress): boolean {
  const raised = progress.raisedBankIds ?? [];
  const optional = scenario.objections.filter((objection) => !objection.required);
  return (
    optional.length > 0 &&
    !optional.some((objection) => raised.includes(objection.topic)) &&
    scenario.profile.requiredObjections.every(
      (topic) =>
        (progress.handledBankIds ?? []).includes(topic) &&
        !(progress.reaskedBankIds ?? []).includes(topic),
    )
  );
}

function lastCheck(turn: Turn): Objection | undefined {
  if (!handledTooEasily(turn.scenario, turn.progress)) return undefined;
  const covered = turn.progress.handledBankIds ?? [];
  return turn.scenario.objections.find(
    (objection) => !objection.required && !covered.includes(objection.topic),
  );
}

function noteCovered(turn: Turn): void {
  const { heard, progress, scenario } = turn;
  if (heard.ack || heard.statements === "") return;
  for (const objection of scenario.objections) {
    if (objection === turn.open || progress.raisedBankIds?.includes(objection.topic)) continue;
    if (objection.required && scenario.close) continue;
    if (!says(objection.mentions, heard.statements)) continue;
    const answered = objection.answers
      ? says(objection.answers, heard.statements)
      : wordsOf(heard.statements).length >= 8;
    if (answered) turn.mark("handledBankIds", objection.topic);
  }
}

type Answer = { text: string; from: Objection | null; unsure?: true; own?: true };

const DISCLAIMER = /\bnot (?:asking|talking|calling|here) (?:about|to talk about)\b/i;
const withoutDisclaimers = (text: string): string =>
  text
    .split(",")
    .filter((clause) => !DISCLAIMER.test(clause))
    .join(",");

function inOrder<T extends { mentions: Matcher }>(entries: T[], text: string): T[] {
  return entries
    .map((entry) => ({ entry, at: entry.mentions(text) }))
    .filter((hit) => hit.at >= 0)
    .sort((a, b) => a.at - b.at)
    .map((hit) => hit.entry);
}

function topicLine(turn: Turn, topic: Objection): string {
  if (turn.open === topic) return turn.restate(topic);
  if (topic.required) return turn.voice(topic);
  turn.mark("raisedBankIds", topic.topic);
  turn.mark("askedBankIds", topic.topic);
  return turn.bankLine(topic);
}

async function answer(turn: Turn): Promise<Answer | null> {
  const { heard, scenario, progress } = turn;
  if (heard.questions.length === 0) return null;
  const concerned = heard.questions.some((question) => CONCERNS.test(question));
  const asked = heard.questions.map(withoutDisclaimers).join(" ");
  const last = heard.questions.at(-1) ?? "";
  const address = heard.questions.some(asksAddress);
  const known = heard.questions.flatMap((question) =>
    inOrder(scenario.facts, withoutDisclaimers(question)),
  );
  const facts = [...new Set(known)]
    .filter((fact) => address || !/^e-?mail/i.test(fact.id) || !asksReceipt(last))
    .slice(0, 2)
    .map((fact) => turn.bankLine(fact));
  const arranging =
    asksWhen(last) ||
    spokenSlots(last).length > 0 ||
    asksReceipt(last) ||
    asksToAgree(last) ||
    CHOOSES.test(last) ||
    (asksZone(last) && scenario.close?.zone);
  if (progress.agreed && facts.length === 0 && !concerned && arranging) return null;
  const topic = facts.length > 1 ? undefined : inOrder(scenario.objections, asked)[0];
  if (topic && !progress.agreed && !(facts.length > 0 && turn.open)) {
    const said = progress.raisedBankIds?.includes(topic.topic);
    const reply = said && facts.length === 0 ? await turn.respond() : null;
    if (reply) return { text: reply, from: null };
    if (said && facts.length > 0) return { text: facts.join(" "), from: null };
    return { text: join(...facts, topicLine(turn, topic)), from: topic };
  }
  if (facts.length > 0) return { text: facts.join(" "), from: null };
  if (progress.agreed && (CONCERNS.test(asked) || ANYTHING.test(last))) {
    const reply = CONCERNS.test(asked) ? null : await turn.respond();
    const none = scenario.config?.noQuestions ?? "No, I think that's it.";
    return { text: reply ?? none, from: null };
  }
  if (CONCERNS.test(asked)) {
    if (turn.open) return { text: turn.restate(turn.open), from: turn.open };
    const raised = turn.progress.raisedBankIds ?? [];
    const next = scenario.objections.find(
      (entry) =>
        !raised.includes(entry.topic) && (entry.after !== "ask" || progress.asked === true),
    );
    if (next) return { text: turn.voice(next), from: next };
  }
  const told = wordsOf(heard.statements).length >= 5;
  const strays =
    !progress.agreed &&
    scenario.product !== null &&
    !says(scenario.anchors, asked) &&
    wordsOf(asked).length >= 5;
  const chats = (progress.chatTurns ?? 0) + 1;
  const limit = turn.open ? 2 * CHAT_LIMIT : CHAT_LIMIT;
  if (strays) progress.chatTurns = chats;
  if (told && !progress.agreed) {
    const reply = strays && chats > limit ? null : await turn.respond();
    if (reply) return { text: reply, from: null, own: true };
    return turn.failed && !turn.settled
      ? { text: say(turn.spoken, UNKNOWN), from: null, unsure: true }
      : null;
  }
  if (strays) {
    const reply = progress.introduced && chats <= limit ? await turn.respond() : null;
    if (reply) return { text: reply, from: null, own: true };
    return { text: say(turn.spoken, scenario.config?.offProduct ?? OFF_TOPIC_LINES), from: null };
  }
  const reply = await turn.respond();
  if (reply) return { text: reply, from: null, own: true };
  return { text: say(turn.spoken, UNKNOWN), from: null, unsure: true };
}

function rememberOffer(turn: Turn): void {
  const offered = spokenSlots(turn.heard.text);
  if (offered.some((slot) => slot.day && slot.time)) {
    turn.progress.offered = turn.heard.text.slice(-OFFER_LIMIT);
  }
}

function challenge(turn: Turn, lines: readonly string[]): MockStep {
  const { progress, scenario, open } = turn;
  const count = (progress.driftTurns ?? 0) + 1;
  progress.driftTurns = count;
  const line = say(turn.spoken, lines);
  if (open) {
    turn.mark("reaskedBankIds", open.topic);
    return turn.speak(count % 2 === 1 ? join(line, turn.restate(open)) : line);
  }
  if (!progress.pitched)
    return turn.speak(join(line, count === 1 ? "Who did you say you're with?" : ""));
  const back = fresh(turn.spoken, scenario.config?.backToTopic ?? []);
  return turn.speak(join(line, count % 2 === 1 ? back : ""));
}

export async function mockTurn(
  def: InterviewDefinition,
  state: SessionState,
  given: InterviewProgress,
  turnBase: TurnBase,
  candidateText: string,
  phrase: Phrase | null,
  practice = false,
): Promise<MockStep> {
  const turn = new Turn(def, state, given, turnBase, candidateText, phrase);
  const { scenario, progress, heard, spoken } = turn;
  const config = scenario.config;

  if (config?.pickup && !progress.introduced) {
    const kind = nameCheck(candidateText, def.interviewer.name);
    if (kind) return turn.speak(config.pickup[kind]);
  }
  if (LINE_CHECK.test(candidateText.trim())) return turn.speak(say(spoken, HERE));

  const repair = repairAnswer(candidateText, config?.simulation);
  if (repair === UNHEARD_LINE) {
    return unheardStep(state, given, turnBase, { practice });
  }
  // A substantive heard turn resets the unheard counter.
  progress.emptyTurns = 0;
  if (repair) {
    const last = spoken[spoken.length - 1] ?? def.opening;
    return turn.speak(repair === REPEAT_LAST ? last : repair);
  }

  if (progress.confirmPending) return confirmLegacy(turn);

  const pushing = Boolean(
    config?.pushy && !progress.agreed && says(turnMatcher(config.pushy.keywords), candidateText),
  );
  if (!pushing && !heard.ack) progress.pushyTurns = 0;

  if (config?.pushy && pushing) {
    progress.pushyTurns = (progress.pushyTurns ?? 0) + 1;
    if (progress.pushyTurns >= config.pushy.limit) {
      return turn.speak(config.pushy.line, { reason: "prospect_ended" });
    }
  }

  const drift = driftIn(scenario, heard.sentences);
  if (drift && !(progress.agreed && heard.goodbye)) return challenge(turn, drift.lines);

  if (scenario.purpose && says(scenario.purpose, candidateText)) progress.explained = true;
  if (heard.polite && !heard.smallTalk && !spoken.some((line) => line.includes(FINE))) {
    turn.lead.push(FINE);
  }
  const warm = scenario.warm.find(
    (entry) =>
      says(entry.match, candidateText) && !spoken.some((text) => text.includes(entry.line)),
  );
  if (warm) turn.lead.push(warm.line);
  if (progress.agreed && heard.smallTalk && !heard.goodbye)
    return turn.speak(say(spoken, FINE_TOO));
  if (progress.agreed) return arrangeMeeting(turn, false, await answer(turn));

  if (heard.smallTalk) {
    return turn.speak(
      progress.introduced ? "Doing alright, thanks." : "Doing alright. Who's this?",
    );
  }

  const introducedBefore = progress.introduced === true;
  const words = wordsOf(candidateText).length;
  if (introduces(candidateText) || words >= 4) progress.introduced = true;
  if (
    scenario.product &&
    !progress.pitched &&
    heard.sentences.some(
      (sentence) =>
        !heard.questions.includes(sentence) &&
        wordsOf(sentence).length >= 6 &&
        showsProduct(scenario, sentence),
    )
  ) {
    progress.pitched = true;
  }

  if (heard.goodbye && !heard.ask && !heard.asksLast) {
    return turn.speak(scenario.close?.goodbye ?? GOODBYE, { reason: "prospect_ended" });
  }
  if (progress.sendOver && !heard.ask) {
    const last = await answer(turn);
    if (last) return turn.speak(last.text);
    return turn.speak(scenario.close?.goodbye ?? GOODBYE, { reason: "prospect_ended" });
  }
  progress.sendOver = false;

  if (refusesMeeting(candidateText) && spokenSlots(candidateText).length === 0) {
    return turn.speak(say(spoken, NO_MEETING));
  }

  const open = turn.open;
  if (config?.figures && inventedFigure(candidateText, config.figures.approved)) {
    const count = (progress.figureTurns ?? 0) + 1;
    progress.figureTurns = count;
    if (count <= 2) {
      const line = say(spoken, config.figures.lines);
      if (open) return turn.speak(join(line, count === 1 ? turn.restate(open) : null));
      const due = nextUp(turn);
      return turn.speak(join(line, due ? turn.voice(due) : null));
    }
  }

  if (open?.yields && says(open.yields.match, candidateText) && !heard.ask) {
    turn.settle(open);
    return turn.speak(open.yields.line);
  }
  const argues =
    open?.resists &&
    says(open.resists.match, heard.statements) &&
    !heard.ask &&
    !progress.onceIds?.includes(open.topic);
  const won = open !== undefined && (await addresses(turn, open, pushing));
  if (open?.resists && argues && !(won && turn.verdict)) {
    turn.mark("onceIds", open.topic);
    turn.mark("reaskedBankIds", open.topic);
    return turn.speak(open.resists.line);
  }
  noteCovered(turn);
  const settled = won ? open : undefined;
  const heardAs = settled ? null : turn.reaction;
  if (settled) turn.settle(settled);
  if (heard.ask) progress.asked = true;

  if (config?.materials && offersMaterial(candidateText) && !heard.ask && !settled) {
    const { lines, ends } = config.materials;
    if (ends && open?.topic === ends.topic) {
      progress.sendOver = true;
      return turn.speak(ends.line);
    }
    const count = (progress.materialTurns ?? 0) + 1;
    progress.materialTurns = count;
    const due = open ? undefined : nextUp(turn);
    return turn.follow(
      join(
        say(spoken, lines),
        open && count % 2 === 1 ? turn.restate(open) : null,
        due ? turn.voice(due) : null,
      ),
    );
  }

  const answered = await answer(turn);
  const raise = async (objection: Objection): Promise<MockStep> => {
    const lead = answered?.text ?? (settled ? await turn.acknowledge(settled) : null);
    rememberOffer(turn);
    const line = turn.voice(objection);
    return lead ? turn.speak(leadInto(lead, line)) : turn.follow(line);
  };
  const agree = (): Promise<MockStep> | MockStep => {
    if (scenario.close) {
      progress.agreed = true;
      return arrangeMeeting(turn, true, answered);
    }
    return offerSlot(turn);
  };
  const conclude = (): Promise<MockStep> | MockStep => {
    const extra = lastCheck(turn);
    return extra ? raise(extra) : agree();
  };

  const offersTimes =
    !turn.open &&
    (progress.asked === true || CHOOSES.test(candidateText)) &&
    spokenSlots(candidateText).some((slot) => slot.day && slot.time);
  if (offersTimes) progress.asked = true;
  if (heard.ask || offersTimes || progress.awaitingSlot) {
    if (answered?.from) return turn.follow(answered.text);
    const still = turn.open;
    if (still) {
      const line = turn.restate(still);
      return answered ? turn.speak(leadInto(answered.text, line)) : turn.follow(line);
    }
    const due = nextUp(turn);
    if (due) return raise(due);
    if (heard.ask || scenario.close || spokenSlots(candidateText, true).length > 0 || heard.ack) {
      return conclude();
    }
  }
  if (answered) {
    const pitch = !turn.open && wordsOf(heard.statements).length >= 5;
    const due = pitch ? nextUp(turn) : undefined;
    return due ? raise(due) : turn.follow(answered.text);
  }
  if (settled) {
    const due = nextUp(turn);
    if (due) return raise(due);
    if (progress.asked) return conclude();
    return turn.speak(turn.reaction ?? (await turn.listen()));
  }

  const still = turn.open;
  const anchored = says(scenario.anchors, withoutCompany(scenario, candidateText));
  const timed = spokenSlots(candidateText).some((slot) => slot.day && slot.time);
  if (
    config &&
    !heardAs &&
    words >= 6 &&
    !anchored &&
    !timed &&
    !introduces(candidateText) &&
    introducedBefore
  ) {
    return challenge(turn, config.offProduct ?? OFF_TOPIC_LINES);
  }
  if (still) {
    if (heard.ack && progress.reaskedBankIds?.includes(still.topic)) {
      return turn.speak(say(spoken, LISTEN));
    }
    return turn.follow(turn.restate(still));
  }

  if (
    config?.intro &&
    !progress.pitched &&
    !spoken.some((text) => text.includes(config.intro ?? ""))
  ) {
    return turn.speak(config.intro);
  }
  if (!heard.ack) {
    const due = nextUp(turn);
    if (due) return raise(due);
  }
  return turn.speak(await turn.listen());
}

const matchers = new WeakMap<readonly string[], ReturnType<typeof buildMatcher>>();
function turnMatcher(keywords: readonly string[]) {
  let match = matchers.get(keywords);
  if (!match) {
    match = buildMatcher(keywords);
    matchers.set(keywords, match);
  }
  return match;
}

function confirmSlot(turn: Turn, slot: Slot, tail = ""): MockStep {
  turn.progress.confirmPending = true;
  turn.progress.awaitingSlot = false;
  turn.progress.slot = slot;
  return turn.speak(
    `Just to confirm, ${slotText(slot) || "that time"} for ${turn.scenario.meeting}${tail}?`,
  );
}

export function missingPart(spoken: string[], slot: Slot): string {
  if (slot.day) {
    const on = /^to/i.test(slot.day) ? slot.day.toLowerCase() : `on ${slot.day}`;
    return say(spoken, [`What time ${on}?`, `I need an hour for that. What time ${on}?`]);
  }
  if (slot.time) {
    return say(spoken, [`What day would ${slot.time} be?`, `And which day is that, ${slot.time}?`]);
  }
  return say(spoken, [
    "What time were you thinking, and what day?",
    "What time and day do you have?",
  ]);
}

function offerSlot(turn: Turn): MockStep {
  const { progress, heard, spoken } = turn;
  const slot = { ...(progress.slot ?? {}), ...spokenSlot(heard.text, progress.awaitingSlot) };
  if (slot.day && slot.time) return confirmSlot(turn, slot);
  progress.awaitingSlot = true;
  progress.slot = slot;
  return turn.speak(missingPart(spoken, slot));
}

async function confirmLegacy(turn: Turn): Promise<MockStep> {
  const { progress, heard, spoken, def } = turn;
  const current = progress.slot ?? {};
  const offered = spokenSlot(heard.text, true);
  const refused =
    refusesSlot(heard.text) ||
    isRefusal(heard.text) ||
    /\b(instead|reschedule|change|move it|different)\b/i.test(heard.text);
  const moved = Boolean(offered.day || offered.time) && !sameSlot(current, offered);
  if (refused || moved) {
    progress.confirmPending = false;
    if (!offered.day && !offered.time) {
      progress.awaitingSlot = true;
      progress.slot = {};
      return turn.speak("No problem. What time would work instead?");
    }
    const slot = { ...current, ...offered };
    if (progress.slot === undefined || (slot.day && slot.time)) {
      return confirmSlot(turn, slot, " instead");
    }
    progress.awaitingSlot = true;
    progress.slot = slot;
    return turn.speak(missingPart(spoken, slot));
  }
  const answered = await answer(turn);
  if (answered) {
    return turn.speak(`${answered.text} And can you confirm ${slotText(current) || "that time"}?`);
  }
  if (agreesTo(current, heard.text)) {
    progress.confirmPending = false;
    return turn.speak(def.closing, {
      reason: "interview_complete",
      confirmedBy: turn.base.index,
    });
  }
  return turn.speak(
    say(
      spoken,
      CONFIRM_AGAIN.map((lead) => `${lead} ${slotText(current) || "that time"}?`),
    ),
  );
}
