import type { MockStep, Turn } from "./conversation.ts";
import { missingPart, say } from "./conversation.ts";
import {
  asksReceipt,
  asksWhen,
  isBareAck,
  mentionsInvite,
  refusesMeeting,
  refusesSlot,
  type Slot,
  sameSlot,
  sendsIt,
  signsOff,
  slotText,
  spokenSlots,
  wordsOf,
} from "./utterance.ts";

const OTHER_ZONE = /\b(?:eastern|central|mountain|pacific)\b/i;
const THANKS = /\b(?:thank you|thanks)\b/i;
const NOTED = ["Okay.", "Alright.", "Mm-hm.", "Right."];
const MOVED = "Alright. What would work instead?";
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

export function arrangeMeeting(
  turn: Turn,
  justAgreed: boolean,
  given: { text: string; unsure?: true } | null,
): MockStep {
  const { scenario, progress, heard, spoken } = turn;
  const close = scenario.close;
  if (!close) throw new Error("arrangeMeeting needs a close block");
  const text = heard.text;
  const parts: string[] = justAgreed ? [close.agree] : [];
  const add = (line: string) => parts.push(line);
  const reply = () => turn.speak(parts.join(" "));
  const settled = () => Boolean(progress.slot?.day && progress.slot.time);
  const isSet = settled();

  if (!justAgreed && refusesMeeting(text) && spokenSlots(text).length === 0) {
    progress.agreed = false;
    progress.asked = false;
    progress.slot = {};
    add(say(spoken, CALLED_OFF));
    return reply();
  }

  const offered = spokenSlots(text, progress.awaitingSlot === true);
  const moving =
    isSet && offered.length > 0 && !offered.some((s) => sameSlot(progress.slot ?? {}, s));
  if (isSet && refusesSlot(text) && offered.length === 0) {
    progress.slot = {};
    progress.awaitingSlot = true;
    progress.inviteSent = false;
    delete progress.confirmedTurnIndex;
    add(MOVED);
    return reply();
  }
  const zone = close.zone && OTHER_ZONE.exec(text)?.[0];
  const wrongZone = zone && !zone.toLowerCase().startsWith(close.zone?.toLowerCase() ?? "");
  if (!isSet || moving) {
    const choice =
      wrongZone && offered.length > 0 ? { none: true as const } : choose(turn, offered);
    if (choice && "slot" in choice) {
      progress.slot = choice.slot;
      progress.awaitingSlot = false;
      if (moving) delete progress.confirmedTurnIndex;
      const { day, time } = choice.slot;
      const line = close.pick.replace("{when}", slotText({ day: weekday({ day }), time }));
      add(line.charAt(0).toUpperCase() + line.slice(1));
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
  if (time && (mentionsInvite(text) || sendsIt(text))) {
    progress.inviteSent = true;
    if (progress.confirmedTurnIndex === undefined) {
      if (!close.invite.needsAsk || asksReceipt(text)) {
        progress.confirmedTurnIndex = turn.base.index;
        add(close.invite.confirm);
      } else add(close.invite.noted);
    }
  } else if (time && progress.inviteSent && progress.confirmedTurnIndex === undefined) {
    if (asksReceipt(text)) {
      progress.confirmedTurnIndex = turn.base.index;
      add(close.invite.confirm);
    }
  }
  const leaving = signsOff(text);
  const answered = given?.unsure && parts.length > 0 ? null : given;
  if (answered && !leaving) add(answered.text);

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
  if (parts.length === 0) add(say(spoken, NOTED));
  return reply();
}
