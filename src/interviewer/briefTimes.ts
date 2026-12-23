import { normalTime, type Slot, sameSlot, spokenSlot } from "../harness/utterance.ts";

const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const DAY_NAMES = "monday|tuesday|wednesday|thursday|friday|saturday|sunday".split("|");
const MONTH_NAMES =
  "january|february|march|april|may|june|july|august|september|october|november|december".split(
    "|",
  );
const NUMBERED = /\d|\b(?:first|second|third|\w+th|twent(?:y|ieth)|thirt(?:y|ieth))\b/i;
const ZONE_NAMES = ["eastern", "central", "mountain", "pacific"];

const spelled = (text: string): string =>
  text
    .replace(/\b((?:mon|tues|wednes|thurs|fri|satur|sun)day)s\b/gi, "$1")
    .replace(
      /\b(mon|tues?|weds?|thu(?:rs?)?|fri|sat|sun)\b\.?(?=[\s,]+(?:(?:at|or|and|the)\s+)?(?:\d|[a-z]{3,9}\.?\s+\d))/gi,
      (short) => DAY_NAMES[DAYS.indexOf(short.slice(0, 3).toLowerCase())] ?? short,
    )
    .replace(
      /\b(jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\b\.?(?=\s+\d)/gi,
      (short) =>
        MONTH_NAMES.find((month) => month.startsWith(short.slice(0, 3).toLowerCase())) ?? short,
    )
    .replace(
      new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? (${MONTH_NAMES.join("|")})\\b`, "gi"),
      "$2 $1",
    )
    .replace(
      new RegExp(`\\b(${DAY_NAMES.join("|")}),? (?=the \\d|${MONTH_NAMES.join("|")})`, "gi"),
      "$1 ",
    )
    .replace(/\b([ap])\.m\.?/gi, "$1m");

function slotsIn(text: string): Slot[] {
  return spelled(text)
    .split(/[;\n]+|[.?!](?=\s|$)/)
    .flatMap((sentence) => {
      const slots = sentence
        .split(/[,/]|\b(?:or|and)\b/i)
        .map((part) => spokenSlot(part))
        .filter((slot) => slot.day || slot.time);
      return slots.map((slot, i) => {
        const day = slot.day ?? slots.slice(0, i).findLast((other) => other.day)?.day;
        const time = slot.time ?? slots.slice(i + 1).find((other) => other.time)?.time;
        return { ...(day ? { day } : {}), ...(time ? { time } : {}) };
      });
    });
}

const officeHalf = (time: string): string => {
  const { clock, half } = normalTime(time);
  const hour = Number.parseInt(clock, 10);
  return half || (hour >= 7 && hour < 12 ? "am" : "pm");
};
const sameHalf = (given = "", said = ""): boolean =>
  !normalTime(said).half || officeHalf(given) === officeHalf(said);

const covers = (given: Slot, said: Slot): boolean =>
  (!said.day || Boolean(given.day)) &&
  (!NUMBERED.test(said.day ?? "") || NUMBERED.test(given.day ?? "")) &&
  sameHalf(given.time, said.time) &&
  sameSlot(given, said);

export function briefGivesTime(day: string, time: string, material: string): boolean {
  const said = spokenSlot(spelled(`${day} at ${time}`));
  return Boolean(said.day && said.time) && slotsIn(material).some((given) => covers(given, said));
}

export function namesOtherTime(line: string, material: string): boolean {
  const given = slotsIn(material);
  return slotsIn(line)
    .filter(({ day, time }) => time || !/^to(?:day|morrow)$/i.test(day ?? ""))
    .some((said) => !given.some((slot) => covers(slot, said)));
}

const anyCase = (text: string): string =>
  text.replace(/[a-z]/gi, (letter) => `[${letter.toUpperCase()}${letter.toLowerCase()}]`);
const AFTER_TIME =
  "(?:\\d|\\}|\\w{3,6}day|\\b(?:[apAP]\\.?[mM]\\.?|o'?clock|noon|morning|afternoon)),?\\s+";
const ZONES = ZONE_NAMES.map((name) => {
  const word = anyCase(name);
  const two = `${name.charAt(0)}t`;
  const three = `${anyCase(name.charAt(0))}[SsDd][Tt]\\b(?!\\.?\\s*(?:in\\s+)?\\d{4}\\b)`;
  const afterTime = `${AFTER_TIME}(?:${word}|${two.toUpperCase()}|${two})\\b`;
  const whole = `${word}(?= (?:standard |daylight )?time\\b|\\s*(?:[.,?!]|$))`;
  return {
    given: new RegExp(`${afterTime}|\\b(?:${word}|${two.toUpperCase()})\\b|\\b${three}`),
    said: new RegExp(`${afterTime}|\\b(?:${whole}|${three})`),
  };
});

export function briefGivesZone(zone: string, material: string): boolean {
  const known = ZONES.find(({ given }) => given.test(zone.toUpperCase()))?.given;
  return known ? known.test(material) : material.toLowerCase().includes(zone.toLowerCase());
}

export const namesOtherZone = (line: string, material: string): boolean =>
  ZONES.some(({ given, said }) => said.test(line) && !given.test(material));
