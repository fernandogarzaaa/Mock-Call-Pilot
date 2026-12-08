import type { GeneratorClient } from "../prospect/claude.ts";
import type { CallTurn } from "../types/index.ts";
import type { InterviewDefinition } from "./definition.ts";
import type { Interviewer, InterviewerInput, InterviewerReply } from "./engine.ts";
import { InterviewerError } from "./engine.ts";
import type { DefinitionGenerator, IngestInput } from "./generate.ts";
import { GenerationUnavailable, generatorSystemPrompt, generatorUserMessage } from "./generate.ts";
import { interviewerSystemPrompt, interviewerUserMessage } from "./prompt.ts";
import type { ScoreCard, Scorer } from "./score.ts";
import {
  parseScoreCard,
  scorerSystemPrompt,
  scorerUserMessage,
  unavailableScoreCard,
} from "./score.ts";

const INTERVIEW_TIMEOUT_MS = 12000;
const SCORE_TIMEOUT_MS = 60000;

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

async function askJson(
  client: GeneratorClient,
  model: string,
  effort: string,
  systemPrompt: string,
  userMessage: string,
  schema: Record<string, unknown>,
  timeoutMs: number,
  maxTokens: number,
): Promise<unknown> {
  let response: { stop_reason: string | null; content: { type: string; text?: string }[] };
  try {
    response = await client.beta.messages.create(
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
    );
  } catch (err) {
    const e = err as { name?: string; status?: number; message?: string };
    console.error(
      `anthropic call failed model=${model} name=${e.name ?? "?"} status=${e.status ?? "?"} message=${(e.message ?? "").slice(0, 300)}`,
    );
    throw new InterviewerError(isTimeout(err) ? "interviewer_timeout" : "interviewer_error");
  }
  if (response.stop_reason === "refusal") throw new InterviewerError("interviewer_refusal");
  const block = response.content.find((b) => b.type === "text");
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

  async next(input: InterviewerInput): Promise<InterviewerReply> {
    let systemPrompt = this.#prompts.get(input.def.id);
    if (systemPrompt === undefined) {
      systemPrompt = interviewerSystemPrompt(input.def);
      this.#prompts.set(input.def.id, systemPrompt);
    }
    const parsed = (await askJson(
      this.#client,
      this.#model,
      this.#effort,
      systemPrompt,
      interviewerUserMessage(input),
      {
        type: "object",
        properties: {
          text: { type: "string", minLength: 1, maxLength: 400 },
          action: { type: "string", enum: ["follow_up", "next_question", "close"] },
        },
        required: ["text", "action"],
        additionalProperties: false,
      },
      INTERVIEW_TIMEOUT_MS,
      512,
    )) as { text?: unknown; action?: unknown } | null;
    const text = parsed?.text;
    const action = parsed?.action;
    if (typeof text !== "string" || text.trim() === "") {
      throw new InterviewerError("interviewer_error");
    }
    if (action !== "follow_up" && action !== "next_question" && action !== "close") {
      throw new InterviewerError("interviewer_error");
    }
    return { text: text.trim(), action };
  }
}

/** Post-call scorer. Any failure becomes an unavailable scorecard with the reason, so
 *  the end-of-call path never fails because scoring did. */
export class ClaudeScorer implements Scorer {
  readonly #client: GeneratorClient;
  readonly #model: string;
  readonly #effort: string;

  constructor(client: GeneratorClient, model: string, effort: string) {
    this.#client = client;
    this.#model = model;
    this.#effort = effort;
  }

  async score(def: InterviewDefinition, turns: CallTurn[]): Promise<ScoreCard> {
    let raw: unknown;
    try {
      raw = await askJson(
        this.#client,
        this.#model,
        this.#effort,
        scorerSystemPrompt(def),
        scorerUserMessage(def, turns),
        {
          type: "object",
          properties: {
            competencies: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  competencyId: { type: "string", enum: def.competencies.map((c) => c.id) },
                  level: { type: "string", enum: ["poor", "mixed", "good", "excellent"] },
                  evidence: { type: "array", items: { type: "string" } },
                  rationale: { type: "string", minLength: 1 },
                },
                required: ["competencyId", "level", "evidence", "rationale"],
                additionalProperties: false,
              },
            },
            strengths: { type: "array", items: { type: "string" } },
            gaps: { type: "array", items: { type: "string" } },
            summary: { type: "string" },
          },
          required: ["competencies", "strengths", "gaps", "summary"],
          additionalProperties: false,
        },
        SCORE_TIMEOUT_MS,
        4096,
      );
    } catch (error) {
      const kind = error instanceof InterviewerError ? error.kind : "interviewer_error";
      return unavailableScoreCard(def, turns, `Scoring failed (${kind}).`);
    }
    return (
      parseScoreCard(def, turns, raw) ??
      unavailableScoreCard(def, turns, "Scoring returned an invalid scorecard.")
    );
  }
}

const GENERATE_TIMEOUT_MS = 120000;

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

  async generate(input: IngestInput): Promise<unknown> {
    try {
      return await askJson(
        this.#client,
        this.#model,
        this.#effort,
        generatorSystemPrompt(),
        generatorUserMessage(input),
        { type: "object" },
        GENERATE_TIMEOUT_MS,
        8192,
      );
    } catch (error) {
      const kind = error instanceof InterviewerError ? error.kind : "interviewer_error";
      throw new GenerationUnavailable(`Definition generation failed (${kind}). Try again.`);
    }
  }
}
