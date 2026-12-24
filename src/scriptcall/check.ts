import { figuresIn, unknownNames } from "../harness/invented.ts";
import { sentencesOf } from "../tts/chunk.ts";
import { isInScript, wordsOf } from "./script.ts";

const MAX_WORDS = 45;
const READ_OUT_WORDS = 12;
const QUOTED = /["“][^"“”]*["”]/g;
const ADDRESS = /[^\s@]+@[^\s@]+\w/g;

const ORDINALS =
  "first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth".split(
    " ",
  );
const DAYS = new Map([
  ...ORDINALS.map((word, at) => [word, at + 1] as const).slice(3),
  ["twentieth", 20] as const,
  ...ORDINALS.slice(0, 9).map((word, at) => [`twenty-${word}`, at + 21] as const),
  ["thirtieth", 30] as const,
  ["thirty-first", 31] as const,
]);
const SPOKEN_DAY = new RegExp(`\\b(?:${[...DAYS.keys()].reverse().join("|")})\\b`, "gi");

const CALENDAR =
  "Monday Tuesday Wednesday Thursday Friday Saturday Sunday January February March April June July August September October November December".split(
    " ",
  );

const calendarWords = (text: string): string =>
  CALENDAR.filter((word) =>
    new RegExp(`\\b(?:${word.slice(0, 3)}|${word.slice(0, 4)})s?\\b`, "i").test(text),
  ).join(" ");

const numbersIn = (text: string): string[] =>
  figuresIn(
    text
      .replace(/\b(twenty|thirty) (?=\w+(?:st|nd|rd|th)\b)/gi, "$1-")
      .replace(SPOKEN_DAY, (word) => String(DAYS.get(word.toLowerCase()))),
  );

export const NOT_SURE = "I couldn't tell you that off the top of my head.";

function readsOut(sentence: string, script: string): boolean {
  const instructions = script.replace(QUOTED, " | ");
  const words = wordsOf(sentence);
  return words.some(
    (_, at) =>
      at + READ_OUT_WORDS <= words.length &&
      isInScript(words.slice(at, at + READ_OUT_WORDS).join(" "), instructions),
  );
}

export function unsupported(sentence: string, script: string, heard: string): boolean {
  if (script.match(QUOTED)?.some((line) => isInScript(sentence, line))) return false;
  const known = `${script}\n${heard}\n${calendarWords(script)}`;
  const figures = new Set([...numbersIn(known), "0"]);
  const addresses = sentence.match(ADDRESS) ?? [];
  return (
    numbersIn(sentence).some((figure) => !figures.has(figure)) ||
    addresses.some((address) => !known.toLowerCase().includes(address.toLowerCase())) ||
    unknownNames(sentence, known, script).length > 0 ||
    readsOut(sentence, script)
  );
}

export interface Checked {
  text: string;
  removed: string[];
  empty: boolean;
}

export function checkedLine(say: string, script: string, heard: string): Checked {
  const removed: string[] = [];
  const kept: string[] = [];
  let words = 0;
  for (const sentence of sentencesOf(say)) {
    const length = wordsOf(sentence).length;
    if (unsupported(sentence, script, heard)) removed.push(sentence);
    else if (kept.length > 0 && words + length > MAX_WORDS) break;
    else {
      kept.push(sentence);
      words += length;
    }
  }
  return { text: kept.join(" ") || NOT_SURE, removed, empty: kept.length === 0 };
}
