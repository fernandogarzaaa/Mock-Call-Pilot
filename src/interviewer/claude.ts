import type { GeneratorClient } from "../prospect/claude.ts";
import type { AskAi } from "../scriptcall/ai.ts";
import type { CallTurn } from "../types/index.ts";
import type { CallFacts } from "./callFacts.ts";
import { CALL_STAGES, definitionRevision, type InterviewDefinition } from "./definition.ts";
import type { Interviewer, InterviewerInput, InterviewerReply, OnSpoken } from "./engine.ts";
import { InterviewerError } from "./engine.ts";
import type { DefinitionGenerator, GenerationRetry, IngestInput } from "./generate.ts";
import { GenerationUnavailable, generatorSystemPrompt, generatorUserMessage } from "./generate.ts";
import { meetingSchema } from "./meeting.ts";
import { mockCallSystemPrompt } from "./mockCallDraft.ts";
import { interviewerSystemPrompt, interviewerUserMessage } from "./prompt.ts";
import type { ScoreCard, Scorer } from "./score.ts";
import {
  parseScoreCard,
  scorerSystemPrompt,
  scorerUserMessage,
  unavailableScoreCard,
} from "./score.ts";
import { spokenSoFar } from "./spoken.ts";

const INTERVIEW_TIMEOUT_MS = 12000;
const SCORE_TIMEOUT_MS = 60000;

/**
 * Structured-output schemas sent to the Anthropic API. The API rejects a schema whose
 * object nodes do not explicitly set additionalProperties to false, and it does not
 * support numeric bounds or string length bounds, so those rules live in descriptions
 * here and stay enforced by code validation after the response. Exported so tests can
 * walk every schema and assert the object rule holds at every depth.
 */
export const interviewerReplySchema: Record<string, unknown> = {
  type: "object",
  properties: {
    text: { type: "string", description: "Non-empty spoken reply, at most 400 characters." },
    action: { type: "string", enum: ["follow_up", "next_question", "close"] },
  },
  required: ["text", "action"],
  additionalProperties: false,
};

export const prospectReplySchema: Record<string, unknown> = {
  ...interviewerReplySchema,
  properties: {
    ...(interviewerReplySchema.properties as Record<string, unknown>),
    pick: {
      type: "string",
      description: "The id of the prepared answer that fits, or none.",
    },
  },
  required: ["text", "action", "pick"],
};

export function scoreCardSchema(
  competencyIds: string[],
  withMeeting = false,
): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      competencies: {
        type: "array",
        items: {
          type: "object",
          properties: {
            competencyId: { type: "string", enum: competencyIds },
            level: { type: "string", enum: ["poor", "mixed", "good", "excellent"] },
            evidence: { type: "array", items: { type: "string" } },
            rationale: { type: "string", description: "Non-empty rationale for the level." },
          },
          required: ["competencyId", "level", "evidence", "rationale"],
          additionalProperties: false,
        },
      },
      strengths: { type: "array", items: { type: "string" } },
      gaps: { type: "array", items: { type: "string" } },
      summary: { type: "string" },
      ...(withMeeting ? { meeting: meetingSchema } : {}),
    },
    required: ["competencies", "strengths", "gaps", "summary", ...(withMeeting ? ["meeting"] : [])],
    additionalProperties: false,
  };
}

const slugSchema = {
  type: "string",
  description: "Lowercase slug: letters, digits and single hyphens, for example client-handling.",
} as const;

const textSchema = { type: "string", description: "Non-empty text." } as const;

/**
 * The fields the model authors for a generated definition. Identity fields (version,
 * client, role, mode, demo) are set in code from the admin input in generateDefinition,
 * so they are absent here: the model is never asked for values that would be discarded.
 * Shape mirrors definition.ts validation and the generator prompt in generate.ts.
 */
export const generatedDefinitionSchema: Record<string, unknown> = {
  type: "object",
  properties: {
    interviewer: {
      type: "object",
      properties: { name: textSchema, tone: textSchema, objective: textSchema },
      required: ["name", "tone", "objective"],
      additionalProperties: false,
    },
    candidate: {
      type: "object",
      properties: {
        title: textSchema,
        instructions: textSchema,
        recordingNotice: textSchema,
        clientDetails: textSchema,
      },
      required: ["title", "instructions", "recordingNotice", "clientDetails"],
      additionalProperties: false,
    },
    maxCallMinutes: {
      type: "integer",
      description: "Whole minutes, between 10 and 30.",
    },
    opening: textSchema,
    closing: textSchema,
    questions: {
      type: "array",
      minItems: 1,
      description: "4 to 7 questions in the order they are asked.",
      items: {
        type: "object",
        properties: {
          id: slugSchema,
          text: textSchema,
          competencies: {
            type: "array",
            minItems: 1,
            description: "One or two competency ids this question gives evidence for.",
            items: slugSchema,
          },
          probes: {
            type: "array",
            description: "Seeded follow-up probes, asked in order. May be empty.",
            items: textSchema,
          },
          followUpBudget: {
            type: "integer",
            description:
              "Hard cap on follow-ups for this question, 0 to 3. At least 1 when probes exist.",
          },
        },
        required: ["id", "text", "competencies", "probes", "followUpBudget"],
        additionalProperties: false,
      },
    },
    competencies: {
      type: "array",
      minItems: 1,
      description: "3 to 5 competencies. Weights are decimals summing to exactly 1.",
      items: {
        type: "object",
        properties: {
          id: slugSchema,
          label: textSchema,
          weight: {
            type: "number",
            description: "Share of the overall score, greater than 0 and at most 1.",
          },
          anchors: {
            type: "object",
            properties: {
              poor: textSchema,
              mixed: textSchema,
              good: textSchema,
              excellent: textSchema,
            },
            required: ["poor", "mixed", "good", "excellent"],
            additionalProperties: false,
          },
        },
        required: ["id", "label", "weight", "anchors"],
        additionalProperties: false,
      },
    },
  },
  required: [
    "interviewer",
    "candidate",
    "maxCallMinutes",
    "opening",
    "closing",
    "questions",
    "competencies",
  ],
  additionalProperties: false,
};

const closed = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const textList = { type: "array", items: textSchema } as const;
const generated = generatedDefinitionSchema.properties as Record<string, unknown>;

export const generatedMockCallSchema: Record<string, unknown> = closed({
  interviewer: generated.interviewer,
  candidate: generated.candidate,
  maxCallMinutes: generated.maxCallMinutes,
  opening: textSchema,
  competencies: {
    type: "array",
    minItems: 1,
    items: closed({
      id: slugSchema,
      label: textSchema,
      weight: { type: "number", description: "Greater than 0 and at most 1." },
      stage: { type: "string", enum: [...CALL_STAGES] },
      anchors: closed({
        poor: textSchema,
        mixed: textSchema,
        good: textSchema,
        excellent: textSchema,
      }),
    }),
  },
  harness: closed({
    company: textList,
    product: textList,
    meeting: textSchema,
    onTopicWords: textList,
    persona: textList,
    pickup: closed({ casual: textSchema, formal: textSchema }),
    intro: textSchema,
    objections: {
      type: "array",
      minItems: 1,
      items: closed({
        topic: slugSchema,
        label: textSchema,
        need: { type: "string", enum: ["required", "if_easy"] },
        after: { type: "string", enum: ["intro", "pitch", "ask"] },
        line: textSchema,
        again: textList,
        keywords: textList,
        goodAnswer: textSchema,
        answeredBy: textList,
        askAnswers: { type: "boolean" },
      }),
    },
    facts: {
      type: "array",
      items: closed({ id: slugSchema, keywords: textList, line: textSchema, again: textList }),
    },
    offProduct: textList,
    backToTopic: textList,
    materials: closed({ lines: textList }),
    figures: closed({ approved: textList, lines: textList }),
    silence: textList,
    noQuestions: textSchema,
    close: closed({
      agree: textSchema,
      askTimes: textList,
      times: { type: "array", items: closed({ day: textSchema, time: textSchema }) },
      zone: { type: "string", description: "Time zone, or an empty string." },
      pick: textSchema,
      otherTime: textList,
      invite: closed({ confirm: textSchema, needsAsk: { type: "boolean" }, noted: textSchema }),
      final: textSchema,
      goodbye: textSchema,
    }),
  }),
  openQuestions: textList,
});

function isTimeout(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur instanceof Error; depth++) {
    if (
      cur.name === "APIConnectionTimeoutError" ||
      cur.name === "TimeoutError" ||
      cur.name === "AbortError"
    ) {
      return true;
    }
    cur = cur.cause;
  }
  return false;
}

type SendParams = Parameters<GeneratorClient["beta"]["messages"]["create"]>;

async function send(
  client: GeneratorClient,
  params: SendParams[0],
  options: SendParams[1],
  onText?: (soFar: string) => void,
) {
  const { messages } = client.beta;
  if (!onText || !messages.stream) return messages.create(params, options);
  const signal = AbortSignal.timeout(options.timeout);
  try {
    const stream = messages.stream(params, { ...options, signal });
    stream.on("text", (_delta, soFar) => onText(soFar));
    return await stream.finalMessage();
  } catch (err) {
    if (signal.aborted) throw signal.reason;
    if ((err as { status?: number }).status !== 400) throw err;
    return messages.create(params, options);
  }
}

async function askJson(
  client: GeneratorClient,
  model: string,
  effort: string,
  systemPrompt: string,
  userMessage: string,
  schema: Record<string, unknown>,
  timeoutMs: number,
  maxTokens: number,
  onUsage?: (usage: unknown) => void,
  onText?: (soFar: string) => void,
): Promise<unknown> {
  let response: {
    stop_reason: string | null;
    content: { type: string; text?: string }[];
    usage?: unknown;
  };
  try {
    response = await send(
      client,
      {
        model,
        max_tokens: maxTokens,
        system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: userMessage }],
        output_config: {
          effort: effort as never,
          format: { type: "json_schema", schema },
        },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      },
      { timeout: timeoutMs, maxRetries: 0 },
      onText,
    );
  } catch (err) {
    const e = err as { name?: string; status?: number; message?: string };
    console.error(
      `anthropic call failed model=${model} name=${e.name ?? "?"} status=${e.status ?? "?"} message=${(e.message ?? "").slice(0, 300)}`,
    );
    throw new InterviewerError(isTimeout(err) ? "interviewer_timeout" : "interviewer_error");
  }
  onUsage?.(response.usage);
  if (response.stop_reason === "refusal") throw new InterviewerError("interviewer_refusal");
  const switched = response.content.findLastIndex((b) => b.type === "fallback");
  const block = response.content.find((b, at) => at > switched && b.type === "text");
  if (block === undefined || typeof block.text !== "string") {
    throw new InterviewerError("interviewer_error");
  }
  try {
    return JSON.parse(block.text);
  } catch {
    throw new InterviewerError("interviewer_error");
  }
}

/** Generative interviewer. One client serves every definition; the system prompt is
 *  built per definition and cached by the API's prompt cache. */
export class ClaudeInterviewer implements Interviewer {
  readonly #client: GeneratorClient;
  readonly #model: string;
  readonly #effort: string;
  readonly #prompts = new Map<string, string>();

  constructor(client: GeneratorClient, model: string, effort: string) {
    this.#client = client;
    this.#model = model;
    this.#effort = effort;
  }

  async next(input: InterviewerInput, onSpoken?: OnSpoken): Promise<InterviewerReply> {
    const revision = definitionRevision(input.def);
    let systemPrompt = this.#prompts.get(revision);
    if (systemPrompt === undefined) {
      systemPrompt = interviewerSystemPrompt(input.def);
      if (this.#prompts.size >= 50) this.#prompts.clear();
      this.#prompts.set(revision, systemPrompt);
    }
    const parsed = (await askJson(
      this.#client,
      this.#model,
      this.#effort,
      systemPrompt,
      interviewerUserMessage(input),
      input.def.mode === "mock-call" ? prospectReplySchema : interviewerReplySchema,
      INTERVIEW_TIMEOUT_MS,
      1024,
      undefined,
      onSpoken &&
        ((soFar) => {
          const spoken = spokenSoFar(soFar);
          if (spoken) onSpoken(spoken.text, spoken.done);
        }),
    )) as { text?: unknown; action?: unknown; pick?: unknown } | null;
    const text = parsed?.text;
    const action = parsed?.action;
    if (typeof text !== "string" || text.trim() === "") {
      throw new InterviewerError("interviewer_error");
    }
    if (action !== "follow_up" && action !== "next_question" && action !== "close") {
      throw new InterviewerError("interviewer_error");
    }
    const pick = typeof parsed?.pick === "string" ? { pick: parsed.pick.trim() } : {};
    return { text: text.trim(), action, ...pick };
  }
}

/** Post-call scorer. Any failure becomes an unavailable scorecard with the reason, so
 *  the end-of-call path never fails because scoring did. */
export class ClaudeScorer implements Scorer {
  readonly #client: GeneratorClient;
  readonly model: string;
  readonly #effort: string;

  constructor(client: GeneratorClient, model: string, effort: string) {
    this.#client = client;
    this.model = model;
    this.#effort = effort;
  }

  async score(
    def: InterviewDefinition,
    turns: CallTurn[],
    facts?: CallFacts | null,
  ): Promise<ScoreCard> {
    let raw: unknown;
    try {
      raw = await askJson(
        this.#client,
        this.model,
        this.#effort,
        scorerSystemPrompt(def),
        scorerUserMessage(def, turns, facts),
        scoreCardSchema(
          def.competencies.map((c) => c.id),
          def.mode === "mock-call",
        ),
        SCORE_TIMEOUT_MS,
        4096,
      );
    } catch (error) {
      const kind = error instanceof InterviewerError ? error.kind : "interviewer_error";
      return {
        ...unavailableScoreCard(def, turns, `Scoring failed (${kind}).`),
        retryable: kind !== "interviewer_refusal",
      };
    }
    return (
      parseScoreCard(def, turns, raw, facts) ?? {
        ...unavailableScoreCard(def, turns, "Scoring returned an invalid scorecard."),
        retryable: true,
      }
    );
  }
}

const GENERATE_TIMEOUT_MS = 120000;
const MOCK_CALL_TIMEOUT_MS = 240000;

/** Definition generation from client material. Failures surface as
 *  GenerationUnavailable with the reason; invalid output is the caller's to reject. */
export class ClaudeDefinitionGenerator implements DefinitionGenerator {
  readonly #client: GeneratorClient;
  readonly #model: string;
  readonly #effort: string;

  constructor(client: GeneratorClient, model: string, effort: string) {
    this.#client = client;
    this.#model = model;
    this.#effort = effort;
  }

  async generate(input: IngestInput, retry?: GenerationRetry): Promise<unknown> {
    const mock = input.mode === "mock-call";
    try {
      return await askJson(
        this.#client,
        this.#model,
        this.#effort,
        mock ? mockCallSystemPrompt() : generatorSystemPrompt(),
        generatorUserMessage(input, retry),
        mock ? generatedMockCallSchema : generatedDefinitionSchema,
        mock ? MOCK_CALL_TIMEOUT_MS : GENERATE_TIMEOUT_MS,
        mock ? 16384 : 8192,
      );
    } catch (error) {
      const kind = error instanceof InterviewerError ? error.kind : "interviewer_error";
      throw new GenerationUnavailable(`Definition generation failed (${kind}). Try again.`);
    }
  }
}

export function claudeAi(client: GeneratorClient, model: string, liveModel: string): AskAi {
  return async ({ name, system, message, format, effort, timeoutMs, maxTokens }) => {
    const live = name === "prospect" || name === "candidate";
    const started = Date.now();
    let usage: unknown;
    try {
      return await askJson(
        client,
        live ? liveModel : model,
        effort,
        system,
        message,
        format,
        timeoutMs,
        maxTokens,
        (given) => {
          usage = given;
        },
      );
    } finally {
      console.info(JSON.stringify({ event: "ai_job", name, ms: Date.now() - started, usage }));
    }
  };
}
