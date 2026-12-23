export interface Slot {
  day?: string;
  time?: string;
}

const HOUR_WORDS = "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve";
const HOUR = `(?:half past\\s+)?(?:1[0-2]|[1-9]|${HOUR_WORDS})(?:[ -](?:thirty|fifteen|forty[- ]?five))?`;
const NOT_AN_HOUR =
  "\\b(?!\\s*(?:minutes?|mins?|seconds?|percent|dollars?|bills?|trucks?|years?|days?|weeks?|people|cities|towns|locations|offices|places|clients|customers|%|st\\b|nd\\b|rd\\b|th\\b))";
const TIME_PATTERNS = [
  /\b(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*[ap]\.?\s?m\b\.?)?/i,
  /\b(?:1[0-2]|0?[1-9])\s*[ap]\.?\s?m\b\.?/i,
  new RegExp(`\\b${HOUR}\\s*(?:[ap]\\.?\\s?m\\b\\.?|o'?clock|in the (?:morning|afternoon))`, "i"),
  new RegExp(
    `\\b(?!one\\b)${HOUR} (?:morning|afternoon)\\b(?!\\s+[a-z]*(?:slot|opening|spot|time|option|appointment|meeting|call)s?\\b)`,
    "i",
  ),
  new RegExp(
    `day (?!one\\b(?! ?(?:[ap]\\.?m|thirty|fifteen)))(?:at |the )?(${HOUR})${NOT_AN_HOUR}(?! (?:or|and) (?:${HOUR_WORDS}|\\d)\\b(?! ?(?:on|[ap]\\.?m)))`,
    "i",
  ),
  new RegExp(`\\b(?:at|around|by)\\s+(?:about\\s+)?(${HOUR})${NOT_AN_HOUR}`, "i"),
  /\b(?:noon|midday)\b/i,
  new RegExp(`\\b(${HOUR}) on (?:mon|tues|wednes|thurs|fri|satur|sun)day\\b`, "i"),
];
const BARE_HOUR = new RegExp(`\\b(?<!\\b(?:that|this|which|any|no) )(${HOUR})${NOT_AN_HOUR}`, "i");
const WEEKDAY =
  /\b((?:mon|tues|wednes|thurs|fri|satur|sun)day(?: (?:morning|afternoon))?|tomorrow|today)\b/i;
const MONTHS =
  "january|february|march|april|may|june|july|august|september|october|november|december";
const ORDINALS =
  "first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|twenty[- ]first|twenty[- ]second|twenty[- ]third|twenty[- ]fourth|twenty[- ]fifth|twenty[- ]sixth|twenty[- ]seventh|twenty[- ]eighth|twenty[- ]ninth|thirtieth|thirty[- ]first";
const DATE = new RegExp(
  `\\b(the (?:\\d{1,2}(?:st|nd|rd|th)|(?:${ORDINALS})(?=\\s*(?:$|[,.;!?]|(?:at|of|or|around|by|works?|instead)\\b)))|(?:${MONTHS})\\s+(?:the )?(?:\\d{1,2}(?:st|nd|rd|th)?|(?:${ORDINALS})))\\b`,
  "i",
);
export const NEGATION =
  /\b(?:not|no|never|isn'?t|aren'?t|wasn'?t|don'?t|doesn'?t|didn'?t|can'?t|cannot|couldn'?t|won'?t|wouldn'?t|shouldn'?t|unable)\b/i;
const NEGATION_ALL = new RegExp(NEGATION.source, "gi");
const MEETING_REFUSED =
  /\b(?:no|not|never|don'?t|won'?t|can'?t|cannot|wouldn'?t)\b(?:\s+[\w']+){0,3}?\s+(?:book|schedule|meet|meeting|invite|call|appointment)\b/i;

const POLITE: [RegExp, string][] = [
  [/\bwhy (?:don'?t|not)(?: (?:we|you|i))?\b/gi, "let's"],
  [/\bcan'?t we\b/gi, "can we"],
  [/\bno (?:problem|worries|rush|pressure|obligation|charge|cost)\b/gi, ""],
  [/\bdon'?t (?:worry|mind)\b[^,.;!?]*/gi, ""],
  [/\b(?:even )?if you (?:never|don'?t|decide not|choose not)\b[^,.;!?]*/gi, ""],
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

export function refusesSlot(text: string, known?: Slot): boolean {
  return clauses(text).some(
    (clause) =>
      NEGATION.test(clause) &&
      [WEEKDAY, DATE, ...TIME_PATTERNS].some((pattern) => pattern.test(clause)) &&
      (!known || sameSlot(known, namedSlot(clause))),
  );
}

function namedSlot(clause: string): Slot {
  return spokenSlot(clause.replace(NEGATION_ALL, ""));
}

const SAYS_WHAT_IT_IS_NOT =
  /(?:\b(?:is|are|was)|'s) not (?:a|an|that|your|one of|just|really|exactly|some)\b(?: [\w-]+){0,3}? (?:call|meeting|appointment)\b/i;
const SPARES_THEM_A_CALL =
  /\b(?:you|no one|nobody|anyone|anybody|someone|somebody)\b(?:(?!\b(?:book|schedule|meeting|invite|appointment)\b).){0,40}?\b(?:call|meet (?:with )?(?:\d+|two|three|four|five|ten|several|multiple|different|other|another|every\w*|a (?:bunch|lot|dozen|different|new))\b)/i;
const TURNS_DOWN_THE_CALL =
  /\b(?:want|do|take|join) (?:(?:the|an?|this|that|any|your|our|my) )?(?:sales |phone |quick |short )?call\b(?! (?:center|service|list|log|back)\b)/i;

export function refusesMeeting(text: string): boolean {
  return clauses(text).some(
    (clause) =>
      MEETING_REFUSED.test(clause) &&
      !SAYS_WHAT_IT_IS_NOT.test(clause) &&
      (!SPARES_THEM_A_CALL.test(clause) || TURNS_DOWN_THE_CALL.test(clause)),
  );
}

const LEADS =
  "^(?:(?:and|so|but|okay|ok|well|now|just curious|out of curiosity|quick question|about|around|roughly|approximately)[,: ]+)*";
const QUESTION = new RegExp(
  `${LEADS}(?:(?:how|what|who|when|where|why|which)(?:'s|\\s+(?:do|does|did|are|is|was|were|can|could|would|will|should|has|have|many|much|about|kind|sort|type|time|day|else)\\b|\\s+(?:\\w+\\s+){1,3}(?:do|does|did|are|is|can|would|will|have|has)\\s+(?:you|your|we|they|it|this|that|the)\\b)|(?:do|does|did|are|is|can|could|would)\\b(?!\\s+(?:not|n))|(?:will|have|has)\\s+(?:you|your|we|they|it|that|this|there|the|any|i|residents|people)\\b|any\\s+(?:\\w+\\s+){0,2}(?:concerns?|questions?|worries|thoughts|issues?|chance|interest)\\b)`,
  "i",
);

const TELLS =
  /^(?:(?:and|so|but|okay|ok|well|now|see|because|basically)[, ]+)*(?:what|how) (?:we|i|it|they|this|happens|happened|makes|you'll|[a-z]+ (?:does|did|built|offers)(?= (?:is|was)\b))\b[^?]*\b(?:is|was|are|does)\b[^?]*$/i;
const SUGGESTS =
  /^(?:(?:and|so|but|okay|ok|well|then)[, ]+)*(?:what if|how about|why (?:don'?t|not)|can we|could we|maybe we)\b[^?]*\b(?:include|invite|bring|loop|share|send|show|present|pass|involve|add)\b/i;

export function isQuestion(sentence: string): boolean {
  const spoken = sentence.trim();
  if (TELLS.test(spoken) || SUGGESTS.test(spoken)) return false;
  return spoken.endsWith("?") || QUESTION.test(spoken);
}

export function slotText(slot: Slot): string {
  const day = /^to(?:day|morrow)$/i.test(slot.day ?? "")
    ? (slot.day ?? "").toLowerCase()
    : (slot.day ?? "").replace(/^[a-z]/, (letter) => letter.toUpperCase());
  const time = (slot.time ?? "").trim().replace(/(?<!the) (morning|afternoon)$/i, " in the $1");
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

export function normalTime(time: string): { clock: string; half: string } {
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
  const read = (day: string) => {
    const date = DATE.exec(day)?.[1]?.toLowerCase() ?? "";
    const ordinal = ORDINALS.split("|").findIndex((word) =>
      new RegExp(`(?:^| )${word}$`).test(date),
    );
    return {
      weekday: WEEKDAY.exec(day)?.[1]?.toLowerCase().split(" ")[0],
      part: /\b(?:morning|afternoon)\b/i.exec(day)?.[0].toLowerCase(),
      month: MONTHS.split("|").find((month) => date.startsWith(month)),
      number: ordinal >= 0 ? ordinal + 1 : Number(/\d+/.exec(date)?.[0] ?? 0) || undefined,
    };
  };
  const [a, b] = [read(known), read(offered)];
  return (["weekday", "part", "month", "number"] as const).every(
    (field) => !a[field] || !b[field] || a[field] === b[field],
  );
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

export function spokenSlots(text: string, answeringWhen = false): Slot[] {
  const parts = text.split(/\b(?:or|otherwise|alternatively)\b/i);
  const slots = parts
    .map((part) => spokenSlot(part, answeringWhen))
    .filter((slot) => slot.day || slot.time);
  return slots.map((slot, i) => {
    const day = slot.day ?? slots.slice(0, i).findLast((other) => other.day)?.day;
    const time = slot.time ?? slots.slice(i + 1).find((other) => other.time)?.time;
    return { ...(day ? { day } : {}), ...(time ? { time } : {}) };
  });
}

const GOODBYE =
  /\b(?:good ?bye(?! to\b)|bye(?: bye)?|take care(?! of\b)|have a (?:very |really )?(?:good|great|nice|wonderful|lovely|blessed)(?: and (?:good|great|nice|wonderful|lovely|blessed|safe))? (?:one|rest|day|night|morning|afternoon|evening|week|weekend|time|holidays?|christmas|new year|thanksgiving|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b(?! (?:slot|spot|works?|open|to|in mind|for)\b)|enjoy the rest of)/i;
const SIGN_OFF =
  /\b(?:see you|talk to you|speak (?:to|with) you|talk) (?:then|there|soon|later|on |(?:mon|tues|wednes|thurs|fri)day)/i;

export const saysGoodbye = (text: string): boolean => GOODBYE.test(text);
export const signsOff = (text: string): boolean => GOODBYE.test(text) || SIGN_OFF.test(text);

const MATERIAL =
  "one[- ]?pagers?|one[- ]page(?: \\w+)?|sample(?: \\w+)?|brochures?|flyers?|leaflets?";
const OFFER = new RegExp(
  `\\b(?:i|we|i'?ll|we'?ll|i'?d|let me|happy to|me to)\\b[^.?!]{0,30}\\b(?:send|e-?mail|mail|share|forward|shoot|drop|text|leave)\\b[^.?!]{0,50}\\b(?:${MATERIAL}|pages?|overview|pdf|summary|info(?:rmation)?|materials?|details|emails?|links?|it over|it to you|that over|that to you|something|documents?|deck)\\b|\\b(?:${MATERIAL})\\b|\\b(?:i|we)(?:'?ll| can| will)? (?:just )?(?:e-?mail|text) (?:you|it|that|them)\\b`,
  "i",
);
const INVITE = /\b(?:invites?|invitation|calendar|meeting link)\b/i;
const SENDS =
  /\b(?:send|sent|sending|shoot|shot|shooting|going out|on its way|put|putting|get|got|check|landed|see|accept|receiv\w*|should have|confirm)\b/i;
const RECEIPT =
  /\b(?:let me know|check|(?:did|do|have|can|could|would|will|are) (?:you|u|ya)(?: \w+){0,3}? (?:get|got|getting|receive|received|see|seeing|confirm|accept|accepted|look|open|click|hit|press) (?:the |that |my |your |our |an? )?(?:calendar )?(?:it|that|this|one|invite|invitation|calendar|email|inbox|spam|accept|yes)|do you have (?:it|the invite)|you (?:get|got|see|received|accepted) (?:it|that|the (?:calendar )?invite|my invite)|(?:is|was) (?:it|the invite) (?:there|in)|is it (?:showing|coming)|landed|c[ao]me through|see it|accept|tell me (?:when|once|if)|pop(?:s|ped)? up|show(?:s|ed|ing)? up|on your calendar)\b/i;

export const mentionsInvite = (text: string): boolean =>
  INVITE.test(text) &&
  SENDS.test(text) &&
  !/\b(?:can'?t|cannot|won'?t|not going to|unable to) (?:send|invite)\b/i.test(text);
const SENDS_IT =
  /\b(?:send(?:ing)?|sent|shoot(?:ing)?|shot) (?:it|that|this|you)\b|\bon its way\b|\bon your calendar\b/i;
export const sendsIt = (text: string): boolean => {
  const at = text.search(SENDS_IT);
  return at >= 0 && !offersMaterial(text) && !NEGATION.test(text.slice(0, at));
};
export const asksReceipt = (text: string): boolean => RECEIPT.test(text);
const INVITE_GOT = /\b(?:receiv\w+|got|get|accept\w*) (?:the|my|that|it|our)\b/i;
const ASKS_ADDRESS_PLAINLY =
  /\b(?:what(?:'?s| is)?|which(?: is)?|give me|need) (?:your|ur|the best|the right|the) (?:e-?mail|address)\b/i;
const ASKS_ADDRESS =
  /\b(?:what|which|where|give me|have|got|get|need|confirm|spell|use)\b[^.?!]{0,60}\b(?:e-?mail|address|send)\b/i;
export const asksAddress = (sentence: string): boolean =>
  /\b(?:e-?mail|address|where)\b/i.test(sentence) &&
  (isQuestion(sentence) || ASKS_ADDRESS_PLAINLY.test(sentence)) &&
  !INVITE_GOT.test(sentence) &&
  (ASKS_ADDRESS.test(sentence) || ASKS_ADDRESS_PLAINLY.test(sentence)) &&
  !/\b(?:check|open|look (?:in|at)|see|in your e-?mail|spam)\b/i.test(sentence);

const SPOKEN_ADDRESS = /\b[\w. -]{1,60}(?:@| at )[\w. -]{1,80}(?:\.| dot )[a-z]{2,}\b/i;
function spokenAddress(text: string): string | null {
  const plain = text
    .replace(/,? (?:(?:it'?s |that'?s )?all )?(?:in )?one word,?/gi, "")
    .replace(/,? with (?:an?|no) \w+,?/gi, "")
    .replace(/,(?= at )/gi, "")
    .replace(/['’](?:s|m|re|ve|ll|d)\b/gi, "");
  const joined = plain.replace(/\b([A-Za-z])(?:[-, ]+(?=[A-Za-z]\b))/g, "$1");
  return SPOKEN_ADDRESS.exec(joined)?.[0] ?? null;
}
export const addressIn = (text: string): string | null => {
  const said = spokenAddress(text);
  return said === null ? null : addressKey(said);
};
/** Whole words only: "I have theo@..." reads theo's address back, "not-theo@..." does not. */
const RUNS_ON = /^(?:[b-hj-z]\.?|dash|hyphen|underscore|dot)$/i;
export function saysAddress(text: string, own: string): boolean {
  const said = spokenAddress(text) ?? "";
  const at = Math.max(said.lastIndexOf("@"), said.toLowerCase().lastIndexOf(" at "));
  if (at < 0) return false;
  const before = said.slice(0, at).trim().split(/\s+/);
  const site = addressKey(said.slice(at).replace(/^(?:@| at )/i, ""));
  return before.some(
    (_, from) =>
      !RUNS_ON.test(before[from - 1] ?? "") &&
      `${addressKey(before.slice(from).join(" "))}@${site}` === own,
  );
}
export const addressKey = (address: string): string =>
  address
    .toLowerCase()
    .replace(/ at /g, "@")
    .replace(/ dot /g, ".")
    .replace(/ (?:dash|hyphen|underscore)(?= )/g, "")
    .replace(/[^a-z0-9@.]/g, "");
export function readsAddress(sentence: string, own: string): boolean {
  if (/@|\bdot (?:com|org|net|gov)\b/i.test(sentence)) return true;
  const [mailbox = "", domain = ""] = own.split("@");
  const heard = addressIn(sentence);
  const [name = "", site = ""] = heard?.split("@") ?? [];
  return name.endsWith(mailbox) || (site !== "" && site.split(".")[0] === domain.split(".")[0]);
}

const ASKS_ZONE = /\b(?:eastern|central|mountain|pacific|time ?zone|your time|my time)\b/i;
export const asksZone = (sentence: string): boolean =>
  isQuestion(sentence) && ASKS_ZONE.test(sentence);

const ASKS_TO_AGREE =
  /\b(?:right|correct|yes|okay|ok|good)\s*\?\s*$|\bdid i (?:get|say|hear) (?:that|it)\b|\b(?:are|is) (?:we|that|it) (?:still |all )*(?:good|set|right|correct|on|okay|fine)\b[^.?!]{0,40}\?|\bsound(?:s)? (?:good|right)\b/i;
export const asksToAgree = (text: string): boolean => ASKS_TO_AGREE.test(text.trim());

const MOVES =
  /\b(?:instead|i meant|wrong (?:day|time|date)|resched\w*|change|move (?:it|that|this|us|our)|push (?:it|that)|switch|rather|another (?:day|time)|different (?:day|time)|how about|what about|could we do|can we do|actually|make it|does .{0,30} work)\b/i;
export const movesMeeting = (text: string): boolean => MOVES.test(text);
const PREFERS =
  /\b(?:(?:be|is|are|works?|suits?(?: \w+)?|fits?) (?:\w+ )?better|(?:i|we)(?:'?d| would| do)? (?:\w+ )?prefer|easier|let'?s (?:do|say|go|try|meet|book|set)|(?:can|could) (?:you|we) (?:do|make|meet))\b/i;
const ERRAND =
  /\b(?:(?:i|we|he|she|they|you)'?ll|will|remind\w*|call(?:s|ing)?|follow(?:ing)? up|check(?:ing)? in|send\w*|e-?mail\w*|text\w*|see|talk|have fun|enjoy|my|also|already)\b/i;
/** The other times a caller asks for in the same breath as the one already agreed. */
export function asksForOtherSlot(text: string, known: Slot): Slot[] {
  const restatedLast = spokenSlots(text).some((slot) => sameSlot(known, slot));
  return clauses(text).flatMap((clause) => {
    const named = spokenSlots(clause);
    if (named.some((slot) => sameSlot(known, slot))) return [];
    const wanted = PREFERS.test(clause);
    return named
      .filter((slot) => wanted || (slot.day && slot.time && !restatedLast && !ERRAND.test(clause)))
      .map((slot) => ({ ...known, ...slot }));
  });
}
export const offersMaterial = (text: string): boolean =>
  splitClean(text).some(
    (sentence) =>
      OFFER.test(sentence) &&
      !INVITE.test(sentence) &&
      !NEGATION.test(plain(sentence)) &&
      !/\bbut\b/i.test(sentence),
  );

function splitClean(text: string): string[] {
  return text.split(/(?<=[.?!])\s+/).filter(Boolean);
}

const FIGURE =
  /(\$\s?\d[\d,.]*(?:\s*(?:hundred|thousand|million|k)\b)?)|(\d[\d,.]*)\s*(?:(?:cents?|dollars?|bucks|percent)\b|%)|\b((?:[a-z]+[- ])?(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand))\s+(?:cents?|dollars?|bucks|percent)\b/gi;

const PRICED =
  /\b(?:price|cost|fee|charge)s?(?: is| are|'s| would be| will be)? (?:only |just |about |around )?(?:(?:a|one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|fifty) (?:hundred|thousand|cents?|dollars?)|\d)/i;

export function inventedFigure(text: string, approved: readonly string[]): boolean {
  if (PRICED.test(text)) return true;
  const known = new Set(approved.map((figure) => figure.replace(/[^\d.a-z]/gi, "").toLowerCase()));
  for (const match of text.matchAll(FIGURE)) {
    const said = (match[1] ?? match[2] ?? match[3] ?? "").toLowerCase();
    const bare = said.replace(/[^\d.a-z]/g, "").replace(/\.$/, "");
    if (!known.has(bare) && !known.has(bare.replace(/\.0+$/, ""))) return true;
  }
  return false;
}

const SMALL_TALK =
  /\bhow(?:'s| are| is| have) (?:you(?! (?:(?:folks|guys|all|currently|usually|now) )*(?:(?!doing\b|feeling\b|going\b|holding\b)[a-z]+ing\b|doing (?:that|this|it)))|it going|your (?:day|morning|afternoon|week)|things|everything)\b/i;
const PERMISSION =
  /\b(?:(?:20|30|twenty|thirty|few) seconds?|(?:good|bad) time|(?:got|have|spare) (?:a |one |just a )?(?:quick )?(?:minute|second|moment|sec)|catch you|sound (?:good|fair|okay|ok)|make sense|is that (?:okay|ok|alright|fair)|fair enough)\b|\b(?:okay|ok|right|alright)\s*\?$/i;

export const isSmallTalk = (sentence: string): boolean => SMALL_TALK.test(sentence);
export const asksPermission = (sentence: string): boolean => PERMISSION.test(sentence);

const INTRODUCES =
  /\b(?:this is (?!a\b|the\b|about\b|not\b|just\b)[\w' -]{1,30}(?:with|from|calling|at|over at)\b|my name(?:'s| is)\b|i'?m (?:calling|with|reaching)\b|calling (?:from|on behalf|about|because|to|you)\b)/i;
export const introduces = (text: string): boolean => INTRODUCES.test(text);

const FORMAL =
  /\b(?:is this|am i (?:speaking|talking) (?:to|with)|(?:may|can|could) i (?:please )?speak (?:to|with)|looking for|trying to reach)\s+(?!(?:a|an|the(?! (?:mayor|owner|city|town|clerk|recorder|manager|president|person|council))|about|okay|ok|something|your|you)\b)/i;
const JUST_A_NAME =
  /^(?:(?:hi|hello|hey|uh|um)[\s,.!]+)*(?:(?!(?:hi|hello|hey|yes|yeah|yep|no|nope|ok|okay|sure|right|thanks|thank|great|perfect|alright|sorry|what|bye)\b)[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2}[\s.,?!…]*){0,2}$/;

const plainName = (text: string): string => wordsOf(text).join(" ");

export function nameCheck(text: string, name = ""): "formal" | "casual" | null {
  if (introduces(text) || wordsOf(text).length > 12) return null;
  if (FORMAL.test(text)) return "formal";
  const said = plainName(text).replace(/^(?:(?:hi|hello|hey) )+/, "");
  if (said !== "" && said === plainName(name)) return "casual";
  if (/^(?:mayor|clerk|councilm[ae]n|councilwoman|mr|mrs|ms) \w+$/.test(said)) return "casual";
  return wordsOf(text).length > 0 && JUST_A_NAME.test(text.trim()) ? "casual" : null;
}

const ASKS_WHEN =
  /\b(?:when (?:works|would|is|are|can|do)|what (?:day|time(?! ?zone)|times|days)|which (?:day|time)|next week|this week|(?:mornings?|afternoons?) (?:or|better|work)|another (?:day|time)|your (?:availability|schedule|calendar look)|when's (?:good|best)|what works)\b/i;
export const asksWhen = (text: string): boolean => ASKS_WHEN.test(text);
