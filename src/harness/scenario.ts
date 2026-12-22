import type {
  HarnessClose,
  HarnessConfig,
  HarnessObjection,
  InterviewDefinition,
} from "../interviewer/definition.ts";
import type { HarnessProfile } from "./gate.ts";
import { type Matcher, matcher, says } from "./match.ts";
import { NEGATION, wordsOf } from "./utterance.ts";

export interface Reply {
  match: Matcher;
  line: string;
}

export interface Objection {
  topic: string;
  label: string;
  line: string;
  again: string[];
  required: boolean;
  after: "intro" | "pitch" | "ask";
  mentions: Matcher;
  answers: Matcher | null;
  askAnswers: boolean;
  goodAnswer: string | null;
  yields: Reply | null;
  resists: Reply | null;
}

export interface Fact {
  id: string;
  line: string;
  again: string[];
  mentions: Matcher;
}

export interface Drift {
  id: string;
  lines: string[];
  match: Matcher;
  unlessProduct: boolean;
}

export interface Scenario {
  profile: HarnessProfile;
  known: boolean;
  meeting: string;
  objections: Objection[];
  facts: Fact[];
  drift: Drift[];
  anchors: Matcher;
  company: RegExp | null;
  product: Matcher | null;
  config: HarnessConfig | null;
  close: HarnessClose | null;
  purpose: Matcher | null;
  warm: Reply[];
}

export const OFF_TOPIC_LINES = [
  "Sorry, who did you say you're with? What is this about?",
  "I'm not following you. Sorry, who did you say you're with?",
  "You may have the wrong number. Again, who did you say you're with?",
];

const STOP = new Set(
  "about already anything because been before could does doing done don't from have here just know like look make maybe more much need please really right some something sure take than that that's them then there they this thing want we're well what what's when where which will with work would your you're".split(
    " ",
  ),
);

const salient = (text: string): string[] => [
  ...wordsOf(text).filter((word) => word.length >= 4 && !STOP.has(word)),
  ...(text.match(/\b[A-Z]{2,5}\b/g) ?? []),
];

const reply = (given: { keywords: string[]; line: string } | undefined): Reply | null =>
  given ? { match: matcher(given.keywords), line: given.line } : null;

function objectionFrom(given: HarnessObjection): Objection {
  return {
    topic: given.topic,
    label: given.label,
    line: given.line,
    again: given.again ?? [],
    required: given.need !== "if_easy",
    after: given.after ?? "intro",
    mentions: matcher(given.keywords),
    answers: given.answeredBy ? matcher([...given.answeredBy]) : null,
    askAnswers: given.askAnswers ?? false,
    goodAnswer: given.goodAnswer ?? null,
    yields: reply(given.yields),
    resists: reply(given.resists),
  };
}

function companyPattern(names: string[] | undefined): RegExp | null {
  if (!names || names.length === 0) return null;
  const longest = [...names].sort((a, b) => b.length - a.length);
  const parts = longest.map((name) =>
    name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"),
  );
  return new RegExp(`\\b(?:${parts.join("|")})\\b`, "gi");
}

function fromConfig(def: InterviewDefinition, config: HarnessConfig): Scenario {
  const objections = config.objections.map(objectionFrom);
  return {
    profile: {
      id: def.id,
      requiredObjections: objections.filter((o) => o.required).map((o) => o.topic),
      maxWords: config.maxWords,
      strictFigures: config.strictFigures,
    },
    known: true,
    meeting: config.meeting,
    objections,
    facts: (config.facts ?? []).map((fact) => ({
      id: fact.id,
      line: fact.line,
      again: fact.again ?? [],
      mentions: matcher(fact.keywords),
    })),
    drift: [
      ...(config.drift ?? []).map((drift) => ({
        id: drift.id,
        lines: drift.lines,
        match: matcher(drift.keywords),
        unlessProduct: drift.unlessProduct ?? false,
      })),
      {
        id: "off-topic",
        lines: OFF_TOPIC_LINES,
        match: matcher(config.offTopicWords),
        unlessProduct: false,
      },
    ],
    anchors: matcher([
      ...config.onTopicWords,
      ...config.objections.flatMap((objection) => objection.keywords),
    ]),
    company: companyPattern(config.company),
    product: config.product ? matcher(config.product) : null,
    config,
    close: config.close ?? null,
    purpose: config.close?.purpose ? matcher(config.close.purpose.keywords) : null,
    warm: (config.warm ?? []).map((given) => ({
      match: matcher(given.keywords),
      line: given.line,
    })),
  };
}

function fromQuestions(def: InterviewDefinition): Scenario {
  const objections = def.questions.map((question) =>
    objectionFrom({
      topic: question.id,
      label: `what I said about ${question.id.replaceAll("-", " ")}`,
      line: question.text,
      keywords: [
        ...question.id.split("-").filter((word) => word.length >= 4),
        ...salient(question.text),
        question.text,
      ],
    }),
  );
  return {
    profile: {
      id: def.id,
      requiredObjections: objections.map((objection) => objection.topic),
      maxWords: 45,
      strictFigures: true,
    },
    known: false,
    meeting: "the meeting",
    objections,
    facts: [],
    drift: [],
    anchors: matcher([
      ...salient(def.client.name),
      ...salient(def.interviewer.objective),
      ...def.questions.flatMap((question) => salient(question.text)),
    ]),
    company: null,
    product: null,
    config: null,
    close: null,
    purpose: null,
    warm: [],
  };
}

const cache = new WeakMap<InterviewDefinition, Scenario>();

export function scenarioFor(def: InterviewDefinition): Scenario {
  let scenario = cache.get(def);
  if (!scenario) {
    scenario = def.harness ? fromConfig(def, def.harness) : fromQuestions(def);
    cache.set(def, scenario);
  }
  return scenario;
}

export function withoutCompany(scenario: Scenario, text: string): string {
  return scenario.company ? text.replace(scenario.company, " ") : text;
}

export function showsProduct(scenario: Scenario, text: string): boolean {
  return scenario.product !== null && says(scenario.product, withoutCompany(scenario, text));
}

export function driftIn(scenario: Scenario, sentences: string[]): Drift | null {
  for (const drift of scenario.drift) {
    for (const sentence of sentences) {
      const at = drift.match(sentence);
      if (at < 0 || NEGATION.test(sentence.slice(0, at))) continue;
      if (drift.unlessProduct && showsProduct(scenario, sentence)) continue;
      return drift;
    }
  }
  return null;
}
