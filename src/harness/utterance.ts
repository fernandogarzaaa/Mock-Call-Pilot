export interface Slot {
  day?: string;
  time?: string;
}

const HOUR_WORDS = "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve";
const HOUR = `(?:half past\\s+)?(?:1[0-2]|[1-9]|${HOUR_WORDS})(?:[ -](?:thirty|fifteen|forty[- ]?five))?`;
const NOT_AN_HOUR =
  "\\b(?!\\s*(?:minutes?|mins?|seconds?|percent|dollars?|bills?|trucks?|years?|days?|weeks?|people|cities|towns|locations|offices|places|clients|customers|%|st\\b|nd\\b|rd\\b|th\\b))";
const TIME_PATTERNS = [
  /\b(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*[ap]\.?m\b\.?)?/i,
  /\b(?:1[0-2]|0?[1-9])\s*[ap]\.?m\b\.?/i,
  new RegExp(`\\b${HOUR}\\s*(?:[ap]\\.?m\\b\\.?|o'?clock|in the (?:morning|afternoon))`, "i"),
  new RegExp(`\\b(?:at|around|by)\\s+(?:about\\s+)?(${HOUR})${NOT_AN_HOUR}`, "i"),
  /\b(?:noon|midday)\b/i,
];
const BARE_HOUR = new RegExp(`\\b(?<!\\b(?:that|this|which|any|no) )(${HOUR})${NOT_AN_HOUR}`, "i");
const WEEKDAY =
  /\b((?:mon|tues|wednes|thurs|fri|satur|sun)day(?: (?:morning|afternoon))?|tomorrow|today)\b/i;
const DATE =
  /\b((?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2}(?:st|nd|rd|th)?)\b/i;
const NEGATION =
  /\b(?:not|no|never|isn'?t|aren'?t|wasn'?t|don'?t|doesn'?t|didn'?t|can'?t|cannot|couldn'?t|won'?t|wouldn'?t|shouldn'?t|unable)\b/i;
const MEETING_REFUSED =
  /\b(?:no|not|never|don'?t|won'?t|can'?t|cannot|wouldn'?t)\b(?:\s+[\w']+){0,3}?\s+(?:book|schedule|meet|meeting|invite|call|appointment)\b/i;

const POLITE: [RegExp, string][] = [
  [/\bwhy (?:don'?t|not)(?: (?:we|you|i))?\b/gi, "let's"],
  [/\bcan'?t we\b/gi, "can we"],
  [/\bno (?:problem|worries|rush|pressure|obligation|charge|cost)\b/gi, ""],
  [/\bdon'?t (?:worry|mind)\b[^,.;!?]*/gi, ""],
  [/\bif (?:that'?s not|it'?s not|you (?:don'?t|aren'?t|can'?t))\b[^,.;!?]*/gi, ""],
  [/\b(?:won'?t|will not|wouldn'?t) (?:keep|take|be long|waste|hold|need more)\b[^,.;!?]*/gi, ""],
  [/\bdon'?t have (?:much|a lot of|long|any|the) (?:time|long)\b/gi, ""],
  [
    /\b(?:how (?:are|is|'s) [\w ]*|how'?s [\w ]*|calling(?: you)?|reaching out|thank(?:s| you)[\w ]*)\btoday\b/gi,
    "",
  ],
];

function plain(text: string): string {
  return POLITE.reduce((kept, [phrase, meaning]) => kept.replace(phrase, meaning), text);
}

export function clauses(text: string): string[] {
  return plain(text)
    .replace(/\b([ap])\.m\.?/gi, "$1m")
    .split(/[,;!?]+|\.(?=\s|$)|\bbut\b|\brather\b|\bso\b|\band (?=(?:i|we|you|it|let|how)\b)|—/i)
    .map((clause) => clause.trim())
    .filter(Boolean);
}

export function spokenSlot(text: string, answeringWhen = false): Slot {
  let weekday: string | undefined;
  let date: string | undefined;
  let time: string | undefined;
  for (const clause of clauses(text)) {
    if (NEGATION.test(clause)) continue;
    weekday = WEEKDAY.exec(clause)?.[1] ?? weekday;
    date = DATE.exec(clause)?.[1] ?? date;
    const patterns =
      answeringWhen && wordsOf(clause).length <= 7 ? [...TIME_PATTERNS, BARE_HOUR] : TIME_PATTERNS;
    const found = patterns
      .map((pattern) => pattern.exec(clause.replace(DATE, "")))
      .find((match) => match !== null);
    if (found) time = found[1] ?? found[0];
  }
  const day = [weekday, date].filter(Boolean).join(", ");
  return { ...(day ? { day } : {}), ...(time ? { time } : {}) };
}

export function refusesSlot(text: string): boolean {
  return clauses(text).some(
    (clause) =>
      NEGATION.test(clause) &&
      [WEEKDAY, DATE, ...TIME_PATTERNS].some((pattern) => pattern.test(clause)),
  );
}

export function refusesMeeting(text: string): boolean {
  return clauses(text).some((clause) => MEETING_REFUSED.test(clause));
}

const LEADS = "^(?:(?:and|so|but|okay|ok|well|now)[, ]+)*";
const QUESTION = new RegExp(
  `${LEADS}(?:(?:how|what|who|when|where|why|which)(?:'s|\\s+(?:do|does|did|are|is|was|were|can|could|would|will|should|has|have|many|much|about|kind|sort|type|time|day|else)\\b|\\s+(?:\\w+\\s+){1,3}(?:do|does|did|are|is|can|would|will|have|has)\\s+(?:you|your|we|they|it|this|that|the)\\b)|(?:do|does|did|are|is|can|could|would)\\b(?!\\s+(?:not|n))|(?:will|have|has)\\s+(?:you|your|we|they|it|that|this|there|the|any|i|residents|people)\\b|any\\s+(?:\\w+\\s+){0,2}(?:concerns?|questions?|worries|thoughts|issues?|chance|interest)\\b)`,
  "i",
);

export function isQuestion(sentence: string): boolean {
  const spoken = sentence.trim();
  return spoken.endsWith("?") || QUESTION.test(spoken);
}

export function slotText(slot: Slot): string {
  const day = /^to(?:day|morrow)$/i.test(slot.day ?? "")
    ? (slot.day ?? "").toLowerCase()
    : (slot.day ?? "").replace(/^[a-z]/, (letter) => letter.toUpperCase());
  const time = (slot.time ?? "").trim();
  if (day && time) return `${day} at ${time}`;
  return day || time;
}

const AFFIRM_START =
  /^(?:(?:uh|um|oh|ok|okay|great|perfect|awesome)[, ]+)*(?:yes|yeah|yep|yup|sure|correct|confirmed|absolutely|definitely|exactly|perfect|great|ok|okay|sounds good|that works|works for me|that'?s (?:right|correct|perfect|great)|no problem|of course|you got it|will do)\b/i;
const SETTLES =
  /\b(?:confirm(?:ed|ing)?|works?|correct|that'?s right|book(?:ed)?|invite|calendar|see you|talk to you|that time|sounds good|looking forward|perfect|(?:mon|tues|wednes|thurs|fri|satur|sun)day|tomorrow|\d{1,2}(?::\d{2})?\s*[ap]\.?m)\b/i;
const HEDGE =
  /\b(?:maybe|let me (?:check|see|think)|i(?:'ll| will) (?:check|see(?! you)|have to (?:check|see|ask|think))|not sure|hold on|actually|instead|reschedule|change|move|different)\b/i;

export function isAffirmation(text: string): boolean {
  const spoken = text.trim();
  if (!AFFIRM_START.test(spoken)) return false;
  const rest = plain(spoken);
  if (NEGATION.test(rest) || HEDGE.test(rest)) return false;
  return wordsOf(spoken).length <= 4 || SETTLES.test(spoken);
}

export function agreesTo(known: Slot, text: string): boolean {
  if (isAffirmation(text)) return true;
  const said = spokenSlot(text, true);
  const restated = Boolean(said.day && said.time) && sameSlot(known, said);
  return restated && !isQuestion(text) && isAffirmation(`Yes, ${text}`);
}

export function isRefusal(text: string): boolean {
  return /^(?:no|nope|not|nah)\b(?! problem| worries)/i.test(text.trim());
}

export function isBareAck(text: string): boolean {
  return /^(?:(?:yes|yeah|yep|ok|okay|sure|right|got it|understood|exactly|absolutely|i see|uh huh|mm hmm|alright|all right|cool|great|perfect|makes sense|of course|thank you|thanks)[\s,.!]*)+$/i.test(
    text.trim(),
  );
}

export function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9']+/g) ?? [];
}

export function isEchoOf(heard: string, spoken: string): boolean {
  const candidate = wordsOf(heard);
  const prospect = wordsOf(spoken);
  if (candidate.length < 4 || prospect.length < candidate.length * 0.8) return false;
  const needed = Math.ceil(candidate.length * 0.8);
  for (let start = 0; start + needed <= prospect.length; start++) {
    let run = 0;
    while (run < candidate.length && prospect[start + run] === candidate[run]) run++;
    if (run >= needed) return true;
  }
  return false;
}

export function similarity(a: string, b: string): number {
  const left = new Set(wordsOf(a).filter((word) => word.length > 2));
  const right = new Set(wordsOf(b).filter((word) => word.length > 2));
  if (left.size === 0 || right.size === 0) return 0;
  const shared = [...left].filter((word) => right.has(word)).length;
  return shared / (left.size + right.size - shared);
}

function normalTime(time: string): { clock: string; half: string } {
  const words = HOUR_WORDS.split("|");
  const lower = time.toLowerCase().replace(/[.\s]/g, " ");
  const word = lower.match(new RegExp(`\\b(${HOUR_WORDS})\\b`))?.[1];
  const hour = word
    ? String(words.indexOf(word) + 1)
    : (lower.match(/\d{1,2}/)?.[0] ?? lower.trim());
  const minutes = /thirty|half past|:30/.test(lower)
    ? "30"
    : /fifteen|:15/.test(lower)
      ? "15"
      : /forty|:45/.test(lower)
        ? "45"
        : "00";
  const half = /\bp ?m\b|\d\s*pm|afternoon/.test(lower)
    ? "pm"
    : /\ba ?m\b|\d\s*am|morning/.test(lower)
      ? "am"
      : "";
  return { clock: `${Number.parseInt(hour, 10) || hour}:${minutes}`, half };
}

function sameDay(known: string, offered: string): boolean {
  if (known === "") return false;
  const read = (pattern: RegExp, day: string) =>
    pattern
      .exec(day)?.[1]
      ?.toLowerCase()
      .replace(/(\d)(?:st|nd|rd|th)$/, "$1");
  return [WEEKDAY, DATE].every((pattern) => {
    const [a, b] = [read(pattern, known), read(pattern, offered)];
    return !a || !b || a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `);
  });
}

export function sameSlot(known: Slot, offered: Slot): boolean {
  if (offered.day && !sameDay(known.day ?? "", offered.day)) return false;
  if (offered.time) {
    if (!known.time) return false;
    const a = normalTime(known.time);
    const b = normalTime(offered.time);
    if (a.clock !== b.clock || (a.half && b.half && a.half !== b.half)) return false;
  }
  return true;
}
