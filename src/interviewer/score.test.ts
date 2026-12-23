import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { GeneratorClient } from "../prospect/claude.ts";
import type { CallTurn } from "../types/index.ts";
import { ClaudeScorer } from "./claude.ts";
import { parseDefinition } from "./definition.ts";
import { interviewerUserMessage } from "./prompt.ts";
import { coverage, parseScoreCard, scorerSystemPrompt, UnavailableScorer } from "./score.ts";

const def = parseDefinition(
  "demo-va",
  JSON.parse(
    readFileSync(new URL("../../config/definitions/demo-va.json", import.meta.url), "utf8"),
  ),
);

function turns(answers: string[]): CallTurn[] {
  return [
    { index: 0, clientMs: 0, candidateText: "", prospect: { lineId: null, text: def.opening } },
    ...answers.map((candidateText, i) => ({
      index: i + 1,
      clientMs: 1000 * (i + 1),
      candidateText,
      prospect: { lineId: null, text: def.questions[i + 1]?.text ?? def.closing },
    })),
  ];
}

const STRONG =
  "I supported three US clients for two years, mostly inbox, calendar and invoicing. When I saw a deadline slipping I messaged the client the same day with a new time and what I had already finished.";
const WEAK = "Um, I did some VA work before. It was okay I guess.";

function stubClient(payload: unknown): GeneratorClient {
  return {
    beta: {
      messages: {
        create: async () => ({
          stop_reason: "end_turn",
          content: [{ type: "text", text: JSON.stringify(payload) }],
        }),
      },
    },
  } as GeneratorClient;
}

function payload(level: string, evidence: string) {
  return {
    competencies: def.competencies.map((c) => ({
      competencyId: c.id,
      level,
      evidence: [evidence],
      rationale: `Anchor match for ${c.label}.`,
    })),
    strengths: ["Clear examples"],
    gaps: [],
    summary: "Reviewer summary.",
  };
}

describe("scorecard", () => {
  it("scores with evidence quotes kept only when verbatim from the transcript", async () => {
    const scorer = new ClaudeScorer(stubClient(payload("good", STRONG)), "model", "low");
    const card = await scorer.score(def, turns([STRONG]));
    expect(card.status).toBe("scored");
    expect(card.overallScore).toBe(8);
    // Coverage gate: one answer cannot advance, however strong.
    expect(card.recommendation).toBe("hold");
    expect(card.competencies[0]?.evidence).toEqual([STRONG]);
  });

  it("drops hallucinated evidence quotes", () => {
    const card = parseScoreCard(def, turns([WEAK]), payload("excellent", "I said no such thing"));
    expect(card?.competencies[0]?.evidence).toEqual([]);
  });

  it("refuses a scorecard missing a competency or with a bad level", () => {
    const missing = payload("good", STRONG);
    missing.competencies = missing.competencies.slice(1);
    expect(parseScoreCard(def, turns([STRONG]), missing)).toBeNull();
    expect(parseScoreCard(def, turns([STRONG]), payload("superb", STRONG))).toBeNull();
    expect(parseScoreCard(def, turns([STRONG]), "nope")).toBeNull();
  });

  it("degrades to unavailable without a key or on vendor failure", async () => {
    const noKey = await new UnavailableScorer().score(def, turns([STRONG]));
    expect(noKey.status).toBe("unavailable");
    expect(noKey.overallScore).toBeNull();
    expect(noKey.unavailableReason).toMatch(/No Anthropic API key/);

    const failing = {
      beta: {
        messages: {
          create: async () => {
            throw new Error("down");
          },
        },
      },
    } as unknown as GeneratorClient;
    const card = await new ClaudeScorer(failing, "model", "low").score(def, turns([STRONG]));
    expect(card.status).toBe("unavailable");
    expect(card.unavailableReason).toMatch(/Scoring failed/);
  });

  it("coverage counts answered questions, capped at 1", () => {
    expect(coverage(def, turns([]))).toBe(0);
    expect(coverage(def, turns([STRONG]))).toBeCloseTo(1 / def.questions.length);
    expect(coverage(def, turns(Array(20).fill(STRONG)))).toBe(1);
  });
});

/**
 * Synthetic-candidate evaluation, after AutoView's EVALUATION.md method (MIT, see
 * THIRD_PARTY_NOTICES.md): strong, mid and weak personas must separate before scoring
 * is trusted on real candidates. Here the model is stubbed with the level each persona
 * should earn, so this proves the pipeline arithmetic and recommendation bands, not
 * the model. The live version runs the same personas through the real scorer and is a
 * phase 2 gate before any client goes live; see the design doc.
 */
describe("synthetic candidate separation", () => {
  const personas = [
    { name: "strong", answer: STRONG, level: "excellent", band: "hold" },
    {
      name: "mid",
      answer: "I have done inbox and calendar work for one client for a year.",
      level: "mixed",
      band: "hold",
    },
    { name: "weak", answer: WEAK, level: "poor", band: "pass" },
  ] as const;

  it("separates strong, mid and weak into different recommendation bands", async () => {
    const overalls: number[] = [];
    for (const persona of personas) {
      const scorer = new ClaudeScorer(
        stubClient(payload(persona.level, persona.answer)),
        "model",
        "low",
      );
      const card = await scorer.score(def, turns([persona.answer]));
      expect(card.recommendation, persona.name).toBe(persona.band);
      overalls.push(card.overallScore ?? 0);
    }
    expect(overalls[0]).toBeGreaterThan(overalls[1] ?? 0);
    expect(overalls[1]).toBeGreaterThan(overalls[2] ?? 0);
  });
});

describe("audit addendum", () => {
  it("coverage excludes echo and repair turns", () => {
    const t = turns([def.opening, "Sorry, I didn't catch that."]);
    // second candidate line is prospect repair echo, first is opening echo
    expect(coverage(def, t)).toBe(0);
  });
  it("scorer prompt names objection handling, explicit time, confirmation", () => {
    const mock = { ...def, mode: "mock-call" as const };
    const prompt = scorerSystemPrompt(mock);
    expect(prompt).toContain("objection handling");
    expect(prompt).toContain("explicit time");
    expect(prompt).toContain("candidate confirmation");
    expect(prompt).not.toContain("QUESTIONS ASKED");
  });
  it("mock-call user prompt has no script order cues, Prospect label", () => {
    const mock = { ...def, mode: "mock-call" as const };
    const msg = interviewerUserMessage({
      def: mock,
      questionIndex: 1,
      followUpsUsed: 0,
      recentTurns: turns([STRONG]),
      candidateText: STRONG,
    });
    expect(msg).not.toContain("Current question");
    expect(msg).not.toContain("Next scripted");
    expect(msg).toContain("Prospect:");
    expect(msg).not.toContain("Interviewer:");
  });
});
