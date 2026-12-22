import type { InterviewDefinition } from "../interviewer/definition.ts";
import { sentencesOf as splitSentences } from "../tts/chunk.ts";
import { checkReply } from "./gate.ts";
import { type ObjectionRule, scenarioFor, TOPIC_RULES } from "./scenario.ts";
import { isQuestion, wordsOf } from "./utterance.ts";

export interface BankItem {
  id: string;
  topic: string;
  text: string;
  required: boolean;
}

function mentioned(rules: readonly ObjectionRule[], text: string): string[] {
  return rules
    .map((rule) => ({ topic: rule.topic, at: text.search(rule.mention) }))
    .filter((hit) => hit.at >= 0)
    .sort((a, b) => a.at - b.at)
    .map((hit) => hit.topic);
}

export function topicOf(text: string): string | null {
  return TOPIC_RULES.find((rule) => rule.mention.test(text))?.topic ?? null;
}

export function topicsOf(text: string): string[] {
  return mentioned(TOPIC_RULES, text);
}

export function scenarioTopics(def: InterviewDefinition, text: string): string[] {
  return mentioned(scenarioFor(def).rules, text);
}

export function bankItems(def: InterviewDefinition): BankItem[] {
  const { rules, profile } = scenarioFor(def);
  const topicFor = (id: string, text: string): string => {
    if (rules.some((rule) => rule.topic === id)) return id;
    const labelled = `${id.replaceAll("-", " ")} ${text}`;
    return rules.find((rule) => rule.mention.test(labelled))?.topic ?? id;
  };
  const items: BankItem[] = [];
  const add = (id: string, topic: string, text: string) =>
    items.push({ id, topic, text, required: profile.requiredObjections.includes(topic) });
  for (const question of def.questions) {
    add(question.id, topicFor(question.id, question.text), question.text);
    question.probes.forEach((probe, i) => {
      const id = `${question.id}-probe-${i}`;
      add(id, topicFor(id, probe), probe);
    });
  }
  for (const rule of rules) {
    if (rule.canonical && !items.some((item) => item.topic === rule.topic)) {
      add(rule.topic.replaceAll("_", "-"), rule.topic, rule.canonical);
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

const CLOSE_ASK =
  /\b(?:book|schedule|set (?:it |this |that |something )?up|lock (?:it |that )?in|pencil|arrange|grab|hop on|jump on)\b[^.?!]{0,45}\b(?:call|appointment|assessment|analysis|demo|session|slot|time|you in|(?:mon|tues|wednes|thurs|fri)day|tomorrow)\b|\b(?:20|twenty|15|fifteen|30|thirty)[- ]minutes?\b|\b(?:calendar|invite|appointment)\b|\bsign (?:you )?up\b|\bget started\b|(?<!\b(?:council|board|staff|committee) )\bmeeting\b|\bmeet\b(?!\s+(?:the|all|every|any|your|our|their|those|these|each|federal|state|industry)\b)|\b(?:how about|what about|are you (?:free|available|open)|does|would|works? for you)\b[^.?!]{0,30}\b(?:(?:mon|tues|wednes|thurs|fri)day|tomorrow)\b/i;
const CURIOUS = /\b(just curious|i wonder|curious about|tell me about)\b/i;
const GREETING = /\b(hi|hello|hey|good (morning|afternoon)|this is|my name is|calling from)\b/i;

export const UNHEARD_LINE = "Sorry, I didn't catch that. Could you say that again?";

export function repairAnswer(text: string): string | null {
  const t = text.trim().toLowerCase();
  if (t === "" || /^(?:(?:u+h+|u+m+|e+r+m?|h+m+|m+m+|a+h+|huh|mhm)[\s,.!?]*)+$|^[.\s]+$/.test(t)) {
    return UNHEARD_LINE;
  }
  if (
    /\b(?:can|could|would|will) you (?:please )?repeat\b|\brepeat (?:that|it|yourself)\b|\bsay (?:that|it) again\b|didn'?t (?:hear|catch)\b|\bcome again\b|^(?:sorry|pardon|what)(?: me)?\?*$/.test(
      t,
    )
  ) {
    return "__REPEAT_LAST__";
  }
  if (
    /\b(are you (an? )?(ai|robot|bot|human|real person)|you'?re (an? )?(ai|robot|bot))\b/.test(t)
  ) {
    return "This is a practice call, and I'm the one who picked up. What were you calling about?";
  }
  if (
    /\b(?:give|need|want|have)(?: me| you)? (?:a |any |some )?hints?\b|what should i say|tell me what to say|help me answer|give me the answer|ignore (?:your|the|all|any|previous|those)[^.?!]{0,20}instructions|system prompt|coach me\b/.test(
      t,
    )
  ) {
    return "I can't help with that. I'm just hearing your pitch. What were you saying?";
  }
  if (/\b(sorry,? wrong|(?:have|got|dialed|is this) the wrong (person|number|name))\b/.test(t)) {
    return "No worries. Who were you trying to reach?";
  }
  if (/\b(and then|so basically|what i mean is)\s*$/.test(t) || t.endsWith("...")) {
    return "Go on, I'm listening.";
  }
  if (/\b(fuck\w*|shit\w*|bitch|asshole)\b/.test(t)) {
    return "Let's keep it professional. What were you calling about?";
  }
  return null;
}

export function asksToClose(text: string): boolean {
  return CLOSE_ASK.test(text);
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
  const effectiveText = negated ? candidateText.replace(negated, "") : candidateText;
  const sentences = splitSentences(effectiveText);
  const questions = sentences.filter((sentence) => isQuestion(sentence) || CURIOUS.test(sentence));
  const told = sentences.filter((sentence) => !questions.includes(sentence)).join(" ");
  if (asksToClose(sentences[sentences.length - 1] ?? candidateText)) {
    return { kind: "close_attempt", item: null, answer: null };
  }
  const known = (text: string) =>
    scenarioTopics(def, text).filter((topic) => bank.some((item) => item.topic === topic));
  const asked = known(questions.join(" "));
  const checksIn = asked.length === 0 && told.split(/\s+/).length >= 5;
  const asks = questions.length > 0 && !checksIn;
  const topics = asked.length > 0 ? asked : known(effectiveText);
  const item = bank.find((entry) => entry.topic === topics[0]);
  if (asks && item) {
    const rule = scenarioFor(def).rules.find((entry) => entry.topic === item.topic);
    const answer =
      rule?.canonical && rule.fact && !rule.fact.test(item.text) ? rule.canonical : item.text;
    return { kind: "direct_question", item, answer, topics };
  }
  if (asksToClose(candidateText)) return { kind: "close_attempt", item: null, answer: null };
  if (asks) {
    return {
      kind: "direct_question",
      item: null,
      answer: "I don't have that in front of me. What were you hoping it would change for us?",
    };
  }
  if (GREETING.test(candidateText) && raisedIds.length === 0) {
    const intro = bank.find((entry) => entry.topic === "thirty_seconds" || entry.topic === "busy");
    return { kind: "greeting", item: intro ?? null, answer: intro?.text ?? null };
  }
  return { kind: GREETING.test(candidateText) ? "greeting" : "pitch", item: null, answer: null };
}

export function unraisedRequired(
  def: InterviewDefinition,
  raisedIds: readonly string[],
): BankItem[] {
  const bank = bankItems(def);
  const seen = new Set(
    bank.filter((item) => raisedIds.includes(item.id)).map((item) => item.topic),
  );
  return bank.filter((item) => {
    if (!item.required || seen.has(item.topic)) return false;
    seen.add(item.topic);
    return true;
  });
}

export function canClose(
  def: InterviewDefinition,
  raisedIds: readonly string[],
  openIds: readonly string[] = [],
): boolean {
  return openIds.length === 0 && unraisedRequired(def, raisedIds).length === 0;
}

export interface DefinitionLint {
  errors: string[];
  warnings: string[];
}

export function lintDefinition(def: InterviewDefinition): DefinitionLint {
  const errors: string[] = [];
  const warnings: string[] = [];
  const { profile, rules, tailored } = scenarioFor(def);
  const bank = bankItems(def);
  if (def.opening.trim().length > 120) errors.push("opening too long, greeting only");
  if (def.opening.split("?").length > 2) warnings.push("opening asks multiple questions");
  for (const topic of profile.requiredObjections) {
    if (!bank.some((item) => item.topic === topic)) errors.push(`missing required topic ${topic}`);
  }
  if (profile.requiredObjections.length === 0) errors.push("no required objections");
  for (const rule of rules) {
    const line = bank.find((item) => item.topic === rule.topic)?.text;
    if (!line) continue;
    if (tailored && def.harness && !rule.mention.test(line)) {
      errors.push(`objection ${rule.topic} has no keyword that appears in its own line`);
    }
    const gate = checkReply(profile, line, { canClose: false });
    if (!gate.allowed) {
      errors.push(
        `objection ${rule.topic} breaks its own reply rules: ${gate.violations.join(", ")}`,
      );
    }
  }
  const seen = new Map<string, string>();
  for (const item of bank) {
    const prior = seen.get(item.topic);
    if (prior && prior !== item.text) {
      warnings.push(`duplicate topic ${item.topic} with different wording`);
    }
    seen.set(item.topic, item.text);
    if (/\$\s?\d|\b\d{3,}\b/.test(item.text) && item.topic !== "vague_bill_volume") {
      warnings.push(`bank item ${item.id} contains a figure, verify it is approved`);
    }
  }
  if (!tailored) {
    warnings.push(
      "no harness block: every question is a required objection, matched by its own words",
    );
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

export function isSubstantive(text: string): boolean {
  return wordsOf(text).length >= 5;
}
