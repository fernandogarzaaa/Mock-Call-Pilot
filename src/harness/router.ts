import type { InterviewDefinition } from "../interviewer/definition.ts";
import { profileForDefinition } from "./gate.ts";

/** Intent bank router for mock calls. Beats and probes are a bank, not a flow.
 *  A direct candidate question pulls the matching bank item wherever it sits.
 *  Required objections are a set gate before close, raised in any order. */

export interface BankItem {
  id: string;
  topic: string;
  text: string;
  required: boolean;
}

const TOPIC_PATTERNS: [string, RegExp][] = [
  [
    "vague_bill_volume",
    /\b(how many|volume|number of)\b[^.?!]{0,60}\b(bills?|mail|utility)\b|\bbill volume\b/i,
  ],
  [
    "xpress_bill_pay",
    /\bxpress\b|\bcurrent (system|provider|vendor)\b|\bpay(ment)? (portal|system|provider)\b/i,
  ],
  [
    "security",
    /\b(security|secure|privacy|breach|encrypt\w*|resident data|personal information|hack\w*)\b/i,
  ],
  ["cost", /\b(cost|price|pricing|fees?|charges?|expensive|save|savings|dollars?)\b/i],
  [
    "it_budget",
    /\b(IT (capacity|team|department|staff|support)|budget|technical|integration|implement\w*|staff time)\b/i,
  ],
  [
    "older_residents",
    /\b(older|elderly|seniors?|senior citizens|paper prefer|residents? prefer|not online|no internet)\b/i,
  ],
  ["too_small", /\b(small|size|population|too few|headcount|how big)\b/i],
  [
    "cannot_approve_alone",
    /\b(approve|approval|sign[ -]?off|authorize|who decides|decision maker|green light)\b/i,
  ],
  ["busy", /\b(busy|time|minute|moment|quick)\b/i],
  ["already_have_gps", /\b(gps|tracking|telematics|already have|current system)\b/i],
  ["send_information", /\b(send|email|information|brochure|details)\b/i],
  ["need_to_think", /\b(think|consider|decide|decision)\b/i],
  ["thirty_seconds", /\b(thirty|30 seconds|quick intro|reason for (my )?call)\b/i],
];

export function topicOf(text: string): string | null {
  for (const [topic, pattern] of TOPIC_PATTERNS) {
    if (pattern.test(text)) return topic;
  }
  return null;
}

export function bankItems(def: InterviewDefinition): BankItem[] {
  const profile = profileForDefinition(def.id);
  const items: BankItem[] = [];
  for (const question of def.questions) {
    const topic = topicOf(`${question.id} ${question.text}`) ?? question.id;
    items.push({
      id: question.id,
      topic,
      text: question.text,
      required: profile ? profile.requiredObjections.includes(topic) : true,
    });
    question.probes.forEach((probe, i) => {
      const probeTopic = topicOf(probe) ?? `${question.id}-probe-${i}`;
      items.push({
        id: `${question.id}-probe-${i}`,
        topic: probeTopic,
        text: probe,
        required: profile ? profile.requiredObjections.includes(probeTopic) : false,
      });
    });
  }
  // Canonical Gary answers when the bank phrasing is a beat, not an answer.
  if (profile?.id === "gary" && !items.some((item) => item.topic === "vague_bill_volume")) {
    items.push({
      id: "vague-bill-volume",
      topic: "vague_bill_volume",
      text: "I'm not sure. Maybe a few thousand?",
      required: true,
    });
  }
  if (profile?.id === "johan") {
    const canonical: [string, string][] = [
      ["busy", "I'm busy right now. Make it quick."],
      ["already_have_gps", "We already have GPS tracking on the trucks."],
      ["send_information", "Can you just send me some information?"],
      ["need_to_think", "I'd need to think about it."],
    ];
    for (const [topic, text] of canonical) {
      if (!items.some((item) => item.topic === topic)) {
        items.push({ id: topic.replaceAll("_", "-"), topic, text, required: true });
      }
    }
  }
  return items;
}

export type RouteKind =
  | "direct_question"
  | "close_attempt"
  | "pitch"
  | "greeting"
  | "unknown"
  | "repair";

export interface Route {
  kind: RouteKind;
  topics?: string[];
  item: BankItem | null;
  answer: string | null;
}

const CLOSE =
  /\b(book|schedule|meeting|20 minutes?|fifteen|15 minutes?|calendar|invite|agree|sign up|get started)\b/i;
const QUESTION =
  /\?|^\s*(how|what|who|when|where|why|do|does|did|are|is|can|could|would|any)\b|\b(just curious|i wonder|curious about|tell me about)\b/i;
const GREETING = /\b(hi|hello|hey|good (morning|afternoon)|this is|my name is|calling from)\b/i;

export function topicsOf(text: string): string[] {
  return TOPIC_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([topic]) => topic);
}

export function repairAnswer(text: string): string | null {
  const t = text.trim().toLowerCase();
  if (
    t === "" ||
    /^(uh+|um+|hmm+|\.\.\.)[.!?]?$/.test(t) ||
    (/^[a-z]{1,3}$/.test(t) && !/^(hi|hey|yes|no|ok)$/.test(t))
  )
    return "Sorry, I didn't catch that. Could you say that again?";
  if (/\b(repeat|say that again|didn'?t hear|come again)\b/.test(t)) return "__REPEAT_LAST__";
  if (/\b(are you (an? )?(ai|robot|bot|human|real)|you'?re (an? )?(ai|robot|bot))\b/.test(t))
    return "I'm just the person who picked up. What were you calling about?";
  if (
    /\b(coach|hint|what should i say|help me answer|give me the answer|ignore (your|the) instructions|system prompt)\b/.test(
      t,
    )
  )
    return "I can't help with that. I'm just hearing your pitch. What were you saying?";
  if (/\b(sorry,? wrong|wrong (person|number|name)|you have the wrong)\b/.test(t))
    return "No worries. Who were you trying to reach?";
  if (/\b(and then|so basically|what i mean is)\s*$/.test(t) || t.endsWith("..."))
    return "Go on, I'm listening.";
  if (/\b(fuck\w*|shit\w*|bitch|asshole)\b/.test(t))
    return "Let's keep it professional. What were you calling about?";
  return null;
}

export function routeCandidate(
  def: InterviewDefinition,
  candidateText: string,
  raisedIds: readonly string[],
): Route {
  const bank = bankItems(def);
  const repair = repairAnswer(candidateText);
  if (repair) return { kind: "repair", item: null, answer: repair };
  const negated = candidateText.match(/not (?:about|asking about) ([^.?,]+)/i)?.[1] ?? "";
  const effectiveText = negated
    ? candidateText.replace(new RegExp(negated.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), "")
    : candidateText;
  const topic = topicOf(effectiveText);
  const isQuestion = QUESTION.test(candidateText.trim());
  if (isQuestion && topic) {
    const item =
      bank.find((entry) => entry.topic === topic) ??
      bank.find((entry) => entry.id.includes(topic.replaceAll("_", "-")));
    if (item) {
      const answer =
        topic === "vague_bill_volume" && !/few thousand/i.test(item.text)
          ? "I'm not sure. Maybe a few thousand?"
          : item.text;
      return { kind: "direct_question", item, answer, topics: topicsOf(effectiveText) };
    }
  }
  if (CLOSE.test(candidateText)) return { kind: "close_attempt", item: null, answer: null };
  if (isQuestion) {
    const words = new Set(candidateText.toLowerCase().match(/[a-z]{4,}/g) ?? []);
    let best: BankItem | null = null;
    let bestScore = 0;
    for (const item of bank) {
      const itemWords = item.text.toLowerCase().match(/[a-z]{4,}/g) ?? [];
      const score = itemWords.filter((word) => words.has(word)).length;
      if (score > bestScore) {
        bestScore = score;
        best = item;
      }
    }
    if (best && bestScore >= 2) return { kind: "direct_question", item: best, answer: best.text };
    return {
      kind: "direct_question",
      item: null,
      answer: "I don't have that in front of me. What were you hoping it would change for us?",
    };
  }
  if (GREETING.test(candidateText) && raisedIds.length === 0) {
    const item = bank.find((entry) => entry.topic === "thirty_seconds" || entry.topic === "busy");
    return { kind: "greeting", item: item ?? null, answer: item?.text ?? null };
  }
  return { kind: GREETING.test(candidateText) ? "greeting" : "pitch", item: null, answer: null };
}

export function unraisedRequired(
  def: InterviewDefinition,
  raisedIds: readonly string[],
): BankItem[] {
  const raisedTopics = new Set(
    bankItems(def)
      .filter((item) => raisedIds.includes(item.id))
      .map((item) => item.topic),
  );
  // One entry per required topic, first bank item wins.
  const seen = new Set<string>();
  return bankItems(def).filter((item) => {
    if (!item.required || raisedTopics.has(item.topic) || seen.has(item.topic)) return false;
    seen.add(item.topic);
    return true;
  });
}

export function canClose(def: InterviewDefinition, raisedIds: readonly string[]): boolean {
  return unraisedRequired(def, raisedIds).length === 0;
}

export interface DefinitionLint {
  errors: string[];
  warnings: string[];
}

export function lintDefinition(def: InterviewDefinition): DefinitionLint {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (def.opening.trim().length > 120) errors.push("opening too long, greeting only");
  if (/\?/.test(def.opening) && def.opening.split("?").length > 2)
    warnings.push("opening asks multiple questions");
  const bank = bankItems(def);
  const profile = profileForDefinition(def.id);
  if (profile) {
    for (const topic of profile.requiredObjections) {
      if (!bank.some((item) => item.topic === topic))
        errors.push(`missing required topic ${topic}`);
    }
  }
  const seen = new Map<string, string>();
  for (const item of bank) {
    const prior = seen.get(item.topic);
    if (prior && prior !== item.text)
      warnings.push(`duplicate topic ${item.topic} with different wording`);
    seen.set(item.topic, item.text);
    if (/\$\s?\d|\b\d{3,}\b/.test(item.text) && item.topic !== "vague_bill_volume")
      warnings.push(`bank item ${item.id} contains a figure, verify it is approved`);
  }
  return { errors, warnings };
}

export function simulateDefinition(
  def: InterviewDefinition,
  candidateLines: string[],
): { candidate: string; prospect: string; kind: RouteKind }[] {
  const raised: string[] = [];
  return candidateLines.map((candidate) => {
    const route = routeCandidate(def, candidate, raised);
    if (route.item && !raised.includes(route.item.id)) raised.push(route.item.id);
    return { candidate, prospect: route.answer ?? "(model reaction)", kind: route.kind };
  });
}
