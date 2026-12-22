import type { HarnessConfig, InterviewDefinition } from "../interviewer/definition.ts";
import { GARY_PROFILE, type HarnessProfile, JOHAN_PROFILE, profileForDefinition } from "./gate.ts";
import { wordsOf } from "./utterance.ts";

export interface ObjectionRule {
  topic: string;
  label: string;
  mention: RegExp;
  fact?: RegExp;
  canonical?: string;
  unasked?: string;
}

export interface Scenario {
  profile: HarnessProfile;
  tailored: boolean;
  rules: ObjectionRule[];
  meeting: string;
  anchors: RegExp | null;
  offTopic: RegExp | null;
  incidental: RegExp | null;
}

const RULES: ObjectionRule[] = [
  {
    topic: "vague_bill_volume",
    label: "how many bills we actually send",
    mention:
      /\b(how many|volume|number of)\b[^.?!]{0,60}\b(bills?|mail|utility|statements?)\b|\bbill volume\b|\bbills?\b[^.?!]{0,30}\b(each|every|per|a) month\b/i,
    fact: /few thousand/i,
    canonical: "I'm not sure. Maybe a few thousand?",
    unasked: "As for how many bills we mail, I'm not sure. Maybe a few thousand?",
  },
  {
    topic: "xpress_bill_pay",
    label: "the Xpress Bill Pay setup we already have",
    mention:
      /\bxpress\b|\bcurrent (system|provider|vendor)\b|\bpay(ment)? (portal|system|provider)\b/i,
    fact: /xpress/i,
  },
  {
    topic: "security",
    label: "keeping resident data safe",
    mention:
      /\b(security|secure|privacy|breach|encrypt\w*|resident data|personal information|hack\w*)\b/i,
    fact: /secur|privacy|resident data/i,
  },
  {
    topic: "cost",
    label: "what this costs",
    mention: /\b(costs?|price|pricing|fees?|charges?|expensive|save|savings|dollars?)\b/i,
    fact: /cost|price|pricing|fee/i,
  },
  {
    topic: "it_budget",
    label: "our IT time and budget",
    mention:
      /\bIT\b|\b([Bb]udget|[Tt]echnical|[Ii]ntegration|[Ii]mplement\w*|[Ss]taff time|[Tt]ech (?:team|staff|support))\b/,
    fact: /\bIT\b|budget/,
  },
  {
    topic: "older_residents",
    label: "the older residents who want paper",
    mention:
      /\b(older|elderly|seniors?|senior citizens|paper prefer|prefer paper|residents? prefer|not online|no internet)\b/i,
    fact: /older|elderly|senior|\bpaper\b/i,
  },
  {
    topic: "too_small",
    label: "us being too small for this",
    mention: /\b(small|size|population|too few|headcount|how big)\b/i,
    fact: /\bsmall|\bsize\b/i,
  },
  {
    topic: "cannot_approve_alone",
    label: "who has to approve it",
    mention:
      /\b(approv\w*|sign[ -]?off|authorize\w*|who (else )?decides|decision[ -]?makers?|green light|council)\b/i,
    fact: /approv|alone|decision|decide|council|sign off/i,
  },
  {
    topic: "busy",
    label: "me being in the middle of something",
    mention: /\b(busy|time|minute|moment|quick)\b/i,
    fact: /busy|middle of|30 seconds|thirty/i,
    canonical: "I'm busy right now. Make it quick.",
  },
  {
    topic: "already_have_gps",
    label: "the GPS we already have",
    mention: /\b(gps|tracking|telematics|already have|current system)\b/i,
    fact: /gps|tracking|telematics/i,
    canonical: "We already have GPS tracking on the trucks.",
  },
  {
    topic: "send_information",
    label: "me asking you to send information",
    mention: /\b(send|email|information|brochure|details)\b/i,
    fact: /send|email|information/i,
    canonical: "Can you just send me some information?",
  },
  {
    topic: "need_to_think",
    label: "me needing to think about it",
    mention: /\b(think|consider|decide|decision)\b/i,
    fact: /think (?:about|it over|on it)|consider/i,
    canonical: "I'd need to think about it.",
  },
  {
    topic: "thirty_seconds",
    label: "what this is about",
    mention:
      /\b(thirty|30 seconds|quick intro|reason for (my )?call|good time|(?:got|have) (?:a |one |a quick )?(?:minute|second|sec|moment))\b/i,
    fact: /30 seconds|thirty|busy|quick|minute/i,
  },
];

export const TOPIC_RULES: readonly ObjectionRule[] = RULES;

const GARY_ANCHORS =
  /\b(cubby|paperless|e-?bills?|bills?|billing|mail(ing|ed)?|postage|utilit(y|ies)|city|residents?|xpress|gary|centerville|farmington|approv\w*|security|budget|older|paper|statements?|printing)\b/i;
const JOHAN_ANCHORS =
  /\b(can-?am|telematics|gps|fleet|trucks?|tracking|drivers?|vehicles?|dash ?cams?|liability|lawsuit|insurance|john|busy|information)\b/i;

const STOP = new Set(
  "about already anything because been before could does doing done don't from have here just know like look make maybe more much need please really right some something sure take than that that's them then there they this thing want we're well what what's when where which will with work would your you're".split(
    " ",
  ),
);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function wordsPattern(words: string[]): RegExp | null {
  const unique = [...new Set(words.map((word) => word.trim().toLowerCase()).filter(Boolean))];
  if (unique.length === 0) return null;
  return new RegExp(
    `\\b(?:${unique.map((word) => escapeRegExp(word).replace(/\s+/g, "\\s+")).join("|")})`,
    "i",
  );
}

function salient(text: string): string[] {
  return wordsOf(text).filter((word) => word.length >= 4 && !STOP.has(word));
}

function generalScenario(def: InterviewDefinition): Scenario {
  const rules = def.questions.map((question): ObjectionRule => {
    const known = RULES.find((rule) => rule.topic.replaceAll("_", "-") === question.id);
    return {
      topic: question.id,
      label: `what I said about ${question.id.replaceAll("-", " ")}`,
      mention:
        known?.mention ??
        wordsPattern([
          ...question.id.split("-").filter((w) => w.length >= 4),
          ...salient(question.text),
        ]) ??
        /(?!)/,
    };
  });
  return {
    profile: {
      id: def.id,
      requiredObjections: rules.map((rule) => rule.topic),
      maxWords: 45,
      strictFigures: true,
    },
    tailored: false,
    rules,
    meeting: "the meeting",
    anchors: wordsPattern([
      ...salient(def.client.name),
      ...salient(def.interviewer.objective),
      ...def.questions.flatMap((question) => salient(question.text)),
    ]),
    offTopic: null,
    incidental: null,
  };
}

function configuredScenario(def: InterviewDefinition, config: HarnessConfig): Scenario {
  return {
    profile: {
      id: def.id,
      requiredObjections: config.objections.map((objection) => objection.topic),
      maxWords: config.maxWords,
      strictFigures: config.strictFigures,
    },
    tailored: true,
    rules: config.objections.map((objection) => ({
      topic: objection.topic,
      label: objection.label,
      mention: wordsPattern(objection.keywords) ?? /(?!)/,
      canonical: objection.line,
    })),
    meeting: config.meeting,
    anchors: wordsPattern([
      ...config.onTopicWords,
      ...config.objections.flatMap((objection) => objection.keywords),
    ]),
    offTopic: wordsPattern(config.offTopicWords),
    incidental: null,
  };
}

const cache = new WeakMap<InterviewDefinition, Scenario>();

export function scenarioFor(def: InterviewDefinition): Scenario {
  const known = cache.get(def);
  if (known) return known;
  const profile = profileForDefinition(def.id);
  let scenario: Scenario;
  if (def.harness) scenario = configuredScenario(def, def.harness);
  else if (profile === GARY_PROFILE) {
    scenario = {
      profile,
      tailored: true,
      rules: RULES.filter(
        (rule) =>
          rule.topic === "thirty_seconds" || GARY_PROFILE.requiredObjections.includes(rule.topic),
      ),
      meeting: "20 minutes with Gary",
      anchors: GARY_ANCHORS,
      offTopic: /\b(permits?|parking)\b/i,
      incidental: /\b(restaurant|lunch|mayor|building|forms?|desk)\b/i,
    };
  } else if (profile === JOHAN_PROFILE) {
    scenario = {
      profile,
      tailored: true,
      rules: RULES.filter(
        (rule) =>
          rule.topic === "thirty_seconds" || JOHAN_PROFILE.requiredObjections.includes(rule.topic),
      ),
      meeting: "the meeting",
      anchors: JOHAN_ANCHORS,
      offTopic: /\b(permits?|parking)\b/i,
      incidental: /\b(restaurant|lunch|mayor|building|forms?|desk)\b/i,
    };
  } else scenario = generalScenario(def);
  cache.set(def, scenario);
  return scenario;
}

export type Relevance = "on" | "weak" | "off";

export function relevanceOf(scenario: Scenario, text: string, topics: string[]): Relevance {
  if (scenario.offTopic?.test(text) && !/\b(paperless|bills?|billing)\b/i.test(text)) return "off";
  const anchored = scenario.anchors?.test(text) ?? false;
  if (scenario.incidental?.test(text) && !anchored && topics.length === 0) return "off";
  if (anchored || topics.length > 0) return "on";
  if (!scenario.tailored && wordsOf(text).length >= 6) return "on";
  return "weak";
}
