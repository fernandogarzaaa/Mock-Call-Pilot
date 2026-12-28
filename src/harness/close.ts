import type { MockStep, Turn } from "./conversation.ts";
import { missingPart, say } from "./conversation.ts";
import { says } from "./match.ts";
import { withoutCompany } from "./scenario.ts";
import {
  addressIn,
  addressKey,
  asksAddress,
  asksForOtherSlot,
  asksReceipt,
  asksToAgree,
  asksWhen,
  asksZone,
  clauses,
  isBareAck,
  isQuestion,
  mentionsInvite,
  movesMeeting,
  readsAddress,
  refusesMeeting,
  refusesSlot,
  type Slot,
  sameSlot,
  saysAddress,
  sendsIt,
  signsOff,
  slotText,
  spokenSlots,
  wordsOf,
} from "./utterance.ts";

const OTHER_ZONE = /\b(?:eastern|central|mountain|pacific)\b/i;
const THANKS = /\b(?:thank you|thanks)\b/i;
const WELCOME = ["No problem.", "Sure thing."];
const NOTED = ["Okay.", "Alright.", "Mm-hm.", "Right."];
const MOVED = "Alright. What would work instead?";
const YES = ["Yep, that's right.", "Yeah, that's it.", "Yep, we're good."];
const SEEN = ["Yep, it's here.", "Yeah, I see it.", "Yeah, I've got it."];
const NOT_YET = ["Nothing here yet.", "I don't see anything yet.", "Not yet, no."];
const ARRIVAL =
  /\b(?:invit\w+|e-?mail|inbox|spam|calendar|pop\w*|land\w*|show\w* up|c[ao]me through|accept\w*|check|got it|get it|see it|seeing it|have it|it (?:there|in))\b/i;
const CALLED_OFF = ["Alright, no problem.", "Okay, we can leave it."];

type Choice = { slot: Slot } | { partial: Slot } | { none: true } | null;

function choose(turn: Turn, offered: Slot[]): Choice {
  const { close } = turn.scenario;
  const known = turn.progress.slot ?? {};
  if (offered.length === 0) return null;
  const whole = offered.map((slot) => (turn.progress.awaitingSlot ? { ...known, ...slot } : slot));
  if (!close?.times) {
    const first = whole.find((slot) => slot.day && slot.time);
    return first ? { slot: first } : { partial: whole[0] ?? {} };
  }
  for (const time of close.times) {
    if (whole.some((slot) => slot.day && slot.time && sameSlot(time, slot))) return { slot: time };
  }
  const partial = whole.find(
    (slot) => !(slot.day && slot.time) && close.times?.some((time) => sameSlot(time, slot)),
  );
  return partial ? { partial } : { none: true };
}

const weekday = (slot: Slot): string => {
  const day = (slot.day ?? "").split(",")[0]?.trim() ?? "";
  return /^(?:to(?:day|morrow)|the )/i.test(day) ? day.toLowerCase() : day || "then";
};

const ACCEPTED = ["Yep, accepted.", "Yeah, I accepted it.", "Yes, I hit accept."];

function checkAddress(turn: Turn): { line: string; right: boolean } | null {
  const own = turn.scenario.facts
    .map((fact) => ({ fact, address: /[\w.-]+@[\w-]+(?:\.[\w-]+)+/.exec(fact.line)?.[0] }))
    .find((entry) => entry.address);
  if (!own?.address) return null;
  const key = addressKey(own.address);
  const read = turn.heard.sentences.filter(
    (sentence) => readsAddress(sentence, key) && !/\b(?:from|my|our|website)\b/i.test(sentence),
  );
  if (read.length === 0) return null;
  const said = read.find((sentence) => addressIn(sentence) !== null);
  if (said && saysAddress(said, key)) {
    return { line: say(turn.spoken, YES), right: true };
  }
  return { line: `No, ${turn.bankLine(own.fact).replace(/^It's /, "it's ")}`, right: false };
}

export async function arrangeMeeting(
  turn: Turn,
  justAgreed: boolean,
  given: { text: string; unsure?: true; own?: true } | null,
): Promise<MockStep> {
  const { scenario, progress, heard, spoken } = turn;
  const close = scenario.close;
  if (!close) throw new Error("arrangeMeeting needs a close block");
  const text = heard.text;
  const parts: string[] = justAgreed ? [close.agree] : [];
  const add = (line: string) => parts.push(line);
  const reply = () => turn.speak(parts.join(" "));
  const settled = () => Boolean(progress.slot?.day && progress.slot.time);
  const isSet = settled();
  const isKnown = (slot: Slot) => sameSlot(progress.slot ?? {}, slot);
  if (!justAgreed && refusesMeeting(text) && spokenSlots(text).length === 0) {
    progress.agreed = false;
    progress.asked = false;
    progress.slot = {};
    progress.calledOff = true;
    add(say(spoken, CALLED_OFF));
    return reply();
  }

  const now = spokenSlots(text, progress.awaitingSlot === true);
  const offered = justAgreed && now.length === 0 ? spokenSlots(progress.offered ?? "") : now;
  const changes = (slot: Slot) =>
    !sameSlot(progress.slot ?? {}, slot) && (movesMeeting(text) || Boolean(slot.day && slot.time));
  const named = clauses(text).flatMap((clause) => spokenSlots(clause));
  const repeats = [...offered, ...named].some((slot) => slot.day && isKnown(slot));
  const swaps = isSet && repeats ? asksForOtherSlot(text, progress.slot ?? {}) : [];
  const moving =
    isSet && (swaps.length > 0 || (offered.some(changes) && !(repeats && !movesMeeting(text))));
  if (isSet && refusesSlot(text, progress.slot) && offered.length === 0) {
    progress.slot = {};
    progress.awaitingSlot = true;
    progress.inviteSent = false;
    delete progress.confirmedTurnIndex;
    add(MOVED);
    return reply();
  }
  const times = heard.sentences.filter((sentence) => spokenSlots(sentence).length > 0).join(" ");
  const zone = close.zone && OTHER_ZONE.exec(times)?.[0];
  const wrongZone = zone && !zone.toLowerCase().startsWith(close.zone?.toLowerCase() ?? "");
  const answerZone = () => {
    if (!close.zone || !heard.sentences.some(asksZone)) return;
    const own = new RegExp(`\\b${close.zone}\\b`, "i").test(text) || !OTHER_ZONE.test(text);
    add(own ? `${close.zone}.` : `No, ${close.zone}.`);
  };
  const readBack = isSet && !moving ? checkAddress(turn) : null;
  if (!isSet || moving) {
    const choice =
      wrongZone && offered.length > 0
        ? { none: true as const }
        : choose(turn, swaps.length > 0 ? swaps : offered);
    if (choice && "slot" in choice) {
      progress.slot = choice.slot;
      delete progress.calledOff;
      progress.awaitingSlot = false;
      if (moving) delete progress.confirmedTurnIndex;
      const { day, time } = choice.slot;
      const line = close.pick.replace("{when}", slotText({ day: weekday({ day }), time }));
      add(line.charAt(0).toUpperCase() + line.slice(1));
      if (!spokenSlots(heard.questions.at(-1) ?? "").length) answerZone();
    } else if (choice && "partial" in choice) {
      progress.slot = choice.partial;
      progress.awaitingSlot = true;
      add(missingPart(spoken, choice.partial));
      return reply();
    } else if (choice) {
      add(say(spoken, close.otherTime.length > 0 ? close.otherTime : [MOVED]));
      return reply();
    } else if (asksWhen(text)) {
      add(say(spoken, close.askTimes));
      return reply();
    }
  }

  const time = settled();
  const told = heard.sentences.filter((sentence) => !asksAddress(sentence)).join(" ");
  const receipt = readBack?.right !== false && asksReceipt(told) && ARRIVAL.test(told);
  const misread = readBack?.right === false;
  const sends = !misread && (mentionsInvite(told) || sendsIt(told));
  const last = heard.sentences.findLast(isQuestion);
  if (time && sends) progress.inviteSent = true;
  if (readBack) add(readBack.line);
  if (time && progress.inviteSent && progress.confirmedTurnIndex === undefined) {
    if (receipt || (sends && !close.invite.needsAsk)) {
      progress.confirmedTurnIndex = turn.base.index;
      add(close.invite.confirm);
    } else if (sends && parts.length === 0 && !given) add(close.invite.noted);
  } else if (time && receipt && (!last || (asksReceipt(last) && ARRIVAL.test(last)))) {
    const got = /\baccept/i.test(last ?? told) ? ACCEPTED : SEEN;
    add(say(spoken, progress.inviteSent ? got : NOT_YET));
  }
  const words = wordsOf(heard.statements).length;
  const plain = !sends && offered.length === 0 && !asksReceipt(text) && !signsOff(text);
  if (
    isSet &&
    plain &&
    words >= 8 &&
    says(scenario.anchors, withoutCompany(scenario, heard.statements))
  ) {
    progress.explained = true;
  }

  const leaving = signsOff(text) && !heard.asksLast;
  const spare = given?.unsure ? parts.length > 0 : given?.own && justAgreed;
  const answered = spare ? null : given;
  if (answered && !leaving) add(answered.text);
  if (parts.length === 0 && !leaving) {
    answerZone();
    if (isSet && parts.length === 0 && asksToAgree(last ?? text)) add(say(spoken, YES));
  }

  const confirmed = progress.confirmedTurnIndex;
  const confirmedNow = confirmed === turn.base.index;
  const done = confirmed !== undefined && !confirmedNow && !answered && !moving;
  const explains = progress.purposeAsked === true && time;
  const wraps =
    leaving ||
    (!answered &&
      ((explains && !isBareAck(text) && wordsOf(text).length >= 4) ||
        (done && THANKS.test(text) && wordsOf(text).length <= 14)));
  if (wraps) {
    if (!time) return turn.speak(close.goodbye, { reason: "prospect_ended" });
    if (close.purpose && !progress.explained && !progress.purposeAsked) {
      progress.purposeAsked = true;
      add(close.purpose.line);
      return reply();
    }
    add(close.final.replace("{day}", weekday(progress.slot ?? {})));
    return turn.speak(
      parts.join(" "),
      confirmed === undefined
        ? { reason: "prospect_ended" }
        : { reason: "interview_complete", confirmedBy: confirmed },
    );
  }
  if (parts.length === 0) {
    add((await turn.remark()) ?? say(spoken, THANKS.test(text) ? WELCOME : NOTED));
  }
  return reply();
}
