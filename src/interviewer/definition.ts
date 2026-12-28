import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type ScriptCall, scriptCallSchema } from "../scriptcall/script.ts";
import { ConfigError } from "../types/index.ts";

/**
 * One client workspace, as data. A definition is the whole customisation surface for a
 * client in phase 1: who the interview is for, what the candidate sees, the questions in
 * order with their probes and follow-up budget, and the anchored rubric the answers are
 * scored against. Adding a client is adding one JSON file under config/definitions.
 *
 * The shape follows DeepInterview's PlannedQuestion and RubricItem (Apache-2.0, see
 * THIRD_PARTY_NOTICES.md), narrowed to what a voice screening interview needs, with the
 * rubric anchors written Google re:Work style: four levels, each describing observable
 * behaviour, so two reviewers reading the same answer land on the same level.
 */

export const RUBRIC_LEVELS = ["poor", "mixed", "good", "excellent"] as const;
export type RubricLevel = (typeof RUBRIC_LEVELS)[number];

export interface RubricAnchors {
  poor: string;
  mixed: string;
  good: string;
  excellent: string;
}

export const CALL_STAGES = [
  "opening",
  "discovery",
  "objections",
  "ask",
  "time",
  "confirmation",
] as const;
export type CallStage = (typeof CALL_STAGES)[number];

export interface Competency {
  id: string;
  label: string;
  /** Share of the overall score. Weights across competencies must sum to 1. */
  weight: number;
  anchors: RubricAnchors;
  stage?: CallStage;
}

export interface InterviewQuestion {
  id: string;
  text: string;
  /** Competency ids this question gives evidence for. At least one. */
  competencies: string[];
  /** Seeded follow-up probes, asked in order by the deterministic interviewer and
   *  offered to the generative interviewer as its first choices. */
  probes: string[];
  /** Hard cap on follow-ups for this question. Enforced in code, not only in the prompt. */
  followUpBudget: number;
}

export interface CandidateTexts {
  title: string;
  instructions: string;
  recordingNotice: string;
  clientDetails: string;
}

export interface HarnessReply {
  keywords: string[];
  line: string;
}

export interface HarnessObjection {
  topic: string;
  label: string;
  line: string;
  keywords: string[];
  again?: string[];
  need?: "required" | "if_easy";
  after?: "intro" | "pitch" | "ask";
  answeredBy?: string[];
  goodAnswer?: string;
  askAnswers?: boolean;
  yields?: HarnessReply;
  resists?: HarnessReply;
}

export interface HarnessFact {
  id: string;
  keywords: string[];
  line: string;
  again?: string[];
}

export interface HarnessDrift {
  id: string;
  keywords: string[];
  lines: string[];
  unlessProduct?: boolean;
}

export interface HarnessClose {
  agree: string;
  askTimes: string[];
  times?: { day: string; time: string }[];
  zone?: string;
  pick: string;
  otherTime: string[];
  invite: { confirm: string; needsAsk: boolean; noted: string };
  purpose?: HarnessReply;
  final: string;
  goodbye: string;
}

export interface HarnessConfig {
  maxWords: number;
  strictFigures: boolean;
  meeting: string;
  objections: HarnessObjection[];
  onTopicWords: string[];
  offTopicWords: string[];
  company?: string[];
  product?: string[];
  pickup?: { casual: string; formal: string };
  intro?: string;
  facts?: HarnessFact[];
  drift?: HarnessDrift[];
  offProduct?: string[];
  backToTopic?: string[];
  materials?: { lines: string[]; ends?: { topic: string; line: string } };
  figures?: { approved: string[]; lines: string[] };
  pushy?: HarnessReply & { limit: number };
  warm?: HarnessReply[];
  noQuestions?: string;
  silence?: string[];
  interrupt?: { lines: string[] };
  simulation?: string;
  persona?: string[];
  close?: HarnessClose;
}

export interface InterviewDefinition {
  /** File name without .json. Also the link slug: /call?code=...&definition=<id>. */
  id: string;
  /** Format version. Only 1 exists; a future breaking change bumps it and the loader. */
  version: 1;
  client: { slug: string; name: string };
  role: string;
  mode: "interviewer" | "mock-call";
  /** True for the shipped example. A demo definition must say so in its candidate texts. */
  demo: boolean;
  interviewer: { name: string; tone: string; objective: string };
  candidate: CandidateTexts;
  maxCallMinutes: number;
  opening: string;
  closing: string;
  questions: InterviewQuestion[];
  competencies: Competency[];
  harness?: HarnessConfig;
  script?: ScriptCall;
}

const slug = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "lowercase slug");
const text = z.string().min(1);

const spokenLine = text.max(300);
const spokenLines = z.array(spokenLine).min(1);
const keywords = z.array(text.max(60)).min(1);
const reply = z.strictObject({ keywords, line: spokenLine });

const definitionSchema: z.ZodType<Omit<InterviewDefinition, "id">> = z.strictObject({
  version: z.literal(1),
  client: z.strictObject({ slug, name: text }),
  role: text,
  mode: z.enum(["interviewer", "mock-call"]),
  demo: z.boolean(),
  interviewer: z.strictObject({ name: text, tone: text, objective: text }),
  candidate: z.strictObject({
    title: text,
    instructions: text,
    recordingNotice: text,
    clientDetails: text,
  }),
  maxCallMinutes: z.number().int().positive().max(120),
  opening: text,
  closing: text,
  questions: z
    .array(
      z.strictObject({
        id: slug,
        text,
        competencies: z.array(slug).min(1),
        probes: z.array(text),
        followUpBudget: z.number().int().min(0).max(5),
      }),
    )
    .min(1),
  competencies: z
    .array(
      z.strictObject({
        id: slug,
        label: text,
        weight: z.number().positive().max(1),
        anchors: z.strictObject({ poor: text, mixed: text, good: text, excellent: text }),
        stage: z.enum(CALL_STAGES).optional(),
      }),
    )
    .min(1),
  harness: z
    .strictObject({
      maxWords: z.number().int().min(10).max(80),
      strictFigures: z.boolean(),
      meeting: text.max(60),
      objections: z
        .array(
          z.strictObject({
            topic: slug,
            label: text.max(80),
            line: spokenLine,
            keywords,
            again: spokenLines.optional(),
            need: z.enum(["required", "if_easy"]).optional(),
            after: z.enum(["intro", "pitch", "ask"]).optional(),
            answeredBy: keywords.optional(),
            goodAnswer: text.max(500).optional(),
            askAnswers: z.boolean().optional(),
            yields: reply.optional(),
            resists: reply.optional(),
          }),
        )
        .min(1),
      onTopicWords: z.array(text.max(60)),
      offTopicWords: z.array(text.max(60)),
      company: keywords.optional(),
      product: keywords.optional(),
      pickup: z.strictObject({ casual: spokenLine, formal: spokenLine }).optional(),
      intro: spokenLine.optional(),
      facts: z
        .array(
          z.strictObject({ id: slug, keywords, line: spokenLine, again: spokenLines.optional() }),
        )
        .optional(),
      drift: z
        .array(
          z.strictObject({
            id: slug,
            keywords,
            lines: spokenLines,
            unlessProduct: z.boolean().optional(),
          }),
        )
        .optional(),
      offProduct: spokenLines.optional(),
      backToTopic: spokenLines.optional(),
      materials: z
        .strictObject({
          lines: spokenLines,
          ends: z.strictObject({ topic: slug, line: spokenLine }).optional(),
        })
        .optional(),
      figures: z.strictObject({ approved: z.array(text.max(20)), lines: spokenLines }).optional(),
      pushy: z
        .strictObject({ keywords, line: spokenLine, limit: z.number().int().min(1).max(10) })
        .optional(),
      warm: z.array(reply).optional(),
      noQuestions: spokenLine.optional(),
      silence: spokenLines.optional(),
      interrupt: z.strictObject({ lines: z.array(text.max(120)).min(1) }).optional(),
      simulation: spokenLine.optional(),
      persona: spokenLines.optional(),
      close: z
        .strictObject({
          agree: spokenLine,
          askTimes: spokenLines,
          times: z
            .array(z.strictObject({ day: text.max(40), time: text.max(20) }))
            .min(1)
            .optional(),
          zone: text.max(20).optional(),
          pick: spokenLine,
          otherTime: z.array(spokenLine),
          invite: z.strictObject({ confirm: spokenLine, needsAsk: z.boolean(), noted: spokenLine }),
          purpose: reply.optional(),
          final: spokenLine,
          goodbye: spokenLine,
        })
        .optional(),
    })
    .optional(),
  script: scriptCallSchema.optional(),
});

/** Cross-field rules the schema cannot state. Returns every problem, never just the first. */
export function definitionProblems(id: string, def: Omit<InterviewDefinition, "id">): string[] {
  const problems: string[] = [];
  const competencyIds = new Set<string>();
  for (const competency of def.competencies) {
    if (competencyIds.has(competency.id)) {
      problems.push(`${id}: duplicate competency "${competency.id}"`);
    }
    competencyIds.add(competency.id);
  }
  const weightSum = def.competencies.reduce((sum, c) => sum + c.weight, 0);
  if (Math.abs(weightSum - 1) > 0.001) {
    problems.push(`${id}: competency weights sum to ${weightSum}, not 1`);
  }
  const questionIds = new Set<string>();
  const covered = new Set<string>();
  for (const question of def.questions) {
    if (questionIds.has(question.id)) problems.push(`${id}: duplicate question "${question.id}"`);
    questionIds.add(question.id);
    for (const competencyId of question.competencies) {
      if (!competencyIds.has(competencyId)) {
        problems.push(
          `${id}: question "${question.id}" names unknown competency "${competencyId}"`,
        );
      }
      covered.add(competencyId);
    }
    if (question.probes.length > 0 && question.followUpBudget === 0) {
      problems.push(`${id}: question "${question.id}" has probes but a follow-up budget of 0`);
    }
  }
  // Spoken lines are chunked for the vendor cap, but an unbounded line is a broken
  // definition, not a long greeting. Cap every speakable field at activation.
  const MAX_SPOKEN_CHARS = 1200;
  const spoken: [string, string][] = [
    ["opening", def.opening],
    ["closing", def.closing],
    ...def.questions.flatMap((q): [string, string][] => [
      [`question "${q.id}"`, q.text],
      ...q.probes.map((probe): [string, string] => [`question "${q.id}" probe`, probe]),
    ]),
  ];
  for (const [where, line] of spoken) {
    if (line.length > MAX_SPOKEN_CHARS) {
      problems.push(
        `${id}: ${where} is ${line.length} characters, over the ${MAX_SPOKEN_CHARS} spoken-line cap`,
      );
    }
    if (/placeholder|not client-approved/i.test(line)) {
      problems.push(`${id}: ${where} is placeholder text and cannot go live`);
    }
  }
  const objectionTopics = new Set<string>();
  for (const { topic } of def.harness?.objections ?? []) {
    if (objectionTopics.has(topic)) problems.push(`${id}: duplicate objection topic "${topic}"`);
    objectionTopics.add(topic);
  }
  for (const competencyId of competencyIds) {
    if (!covered.has(competencyId)) {
      problems.push(`${id}: competency "${competencyId}" has no question giving it evidence`);
    }
  }
  return problems;
}

export function parseDefinition(id: string, raw: unknown): InterviewDefinition {
  const parsed = definitionSchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `${id}: ${issue.path.join(".") || "(root)"} ${issue.message}`,
    );
    throw new ConfigError(problems);
  }
  const problems = definitionProblems(id, parsed.data);
  if (problems.length > 0) throw new ConfigError(problems);
  return { id, ...parsed.data };
}

/**
 * Every definition in the directory, keyed by id. A missing directory means no interview
 * definitions are configured, which is valid: the mock call runs on its own. A present
 * but invalid file stops startup with every problem listed, same as the pilot config.
 */
export function loadDefinitions(dir: string): Map<string, InterviewDefinition> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return new Map();
  }
  const definitions = new Map<string, InterviewDefinition>();
  const problems: string[] = [];
  for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
    const id = name.slice(0, -".json".length);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch (error) {
      problems.push(`${id}: not valid JSON (${error instanceof Error ? error.message : error})`);
      continue;
    }
    try {
      definitions.set(id, parseDefinition(id, raw));
    } catch (error) {
      if (error instanceof ConfigError) problems.push(...error.problems);
      else throw error;
    }
  }
  if (problems.length > 0) throw new ConfigError(problems);
  return definitions;
}

/** Every line the definition itself can put in the interviewer's mouth. The speech route
 *  allows these without a token, same as script lines in the mock call. */
export function harnessLines(harness: HarnessConfig | undefined): string[] {
  if (!harness) return [];
  const { close, pickup, materials } = harness;
  return [
    ...harness.objections.flatMap((objection) => [
      objection.line,
      ...(objection.again ?? []),
      ...[objection.yields, objection.resists].flatMap((reply) => (reply ? [reply.line] : [])),
    ]),
    ...(harness.facts ?? []).flatMap((fact) => [fact.line, ...(fact.again ?? [])]),
    ...(harness.drift ?? []).flatMap((drift) => drift.lines),
    ...(harness.offProduct ?? []),
    ...(harness.backToTopic ?? []),
    ...(harness.figures?.lines ?? []),
    ...(harness.silence ?? []),
    ...(harness.interrupt?.lines ?? []),
    ...(materials ? [...materials.lines, ...(materials.ends ? [materials.ends.line] : [])] : []),
    ...(pickup ? [pickup.casual, pickup.formal] : []),
    ...[harness.intro, harness.pushy?.line, harness.simulation].filter((l) => l !== undefined),
    ...(close
      ? [
          close.agree,
          ...close.askTimes,
          ...close.otherTime,
          close.invite.confirm,
          close.invite.noted,
          ...(close.purpose ? [close.purpose.line] : []),
          close.goodbye,
        ]
      : []),
  ];
}

export function definitionLines(def: InterviewDefinition): string[] {
  return [
    def.opening,
    def.closing,
    ...def.questions.flatMap((question) => [question.text, ...question.probes]),
    ...harnessLines(def.harness),
  ];
}

const revisions = new WeakMap<InterviewDefinition, string>();

export function definitionRevision(def: InterviewDefinition): string {
  let revision = revisions.get(def);
  if (revision === undefined) {
    const digest = createHash("sha256").update(JSON.stringify(def)).digest("hex").slice(0, 12);
    revision = `${def.id}@${digest}`;
    revisions.set(def, revision);
  }
  return revision;
}
