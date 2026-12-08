import type { CallTurn } from "../types/index.ts";
import type { InterviewDefinition, RubricLevel } from "./definition.ts";
import type { ScoreCard, Scorer } from "./score.ts";
import { coverage, LEVEL_SCORES, overallScore, recommendationFor } from "./score.ts";

/**
 * The synthetic-candidate gate (D18, after AutoView's EVALUATION.md, MIT): scripted
 * strong, mid and weak transcripts run through the real scoring pipeline, and the
 * scores must separate before a client's scoring is trusted on real candidates.
 * Pass means the recommendation bands separate in order (advance, hold, pass) with
 * at least 1.5 points between neighbouring personas. With no Anthropic key the
 * harness runs a deterministic stub scorer and says so: that proves the pipeline
 * arithmetic and the transcript spread, never the model's judgement.
 */

export type PersonaName = "strong" | "mid" | "weak";

export interface SyntheticPersona {
  name: PersonaName;
  /** One answer per scripted question, in order. */
  answers: string[];
}

export interface SyntheticSet {
  definitionId: string;
  personas: SyntheticPersona[];
}

export interface PersonaResult {
  name: PersonaName;
  card: ScoreCard;
}

export interface SeparationReport {
  stubbed: boolean;
  results: PersonaResult[];
  /** Neighbouring overall-score gaps, strong-mid and mid-weak. Null when unscored. */
  gaps: [number | null, number | null];
  pass: boolean;
  reasons: string[];
}

export const MIN_GAP = 1.5;
const EXPECTED_BAND: Record<PersonaName, ScoreCard["recommendation"]> = {
  strong: "advance",
  mid: "hold",
  weak: "pass",
};

/** Turns for one persona: opening, then answer and next question alternating. */
export function syntheticTurns(def: InterviewDefinition, persona: SyntheticPersona): CallTurn[] {
  const turns: CallTurn[] = [
    {
      index: 0,
      clientMs: 0,
      candidateText: "",
      prospect: { lineId: null, text: `${def.opening} ${def.questions[0]?.text ?? ""}` },
    },
  ];
  persona.answers.forEach((answer, i) => {
    const next = def.questions[i + 1];
    turns.push({
      index: i + 1,
      clientMs: (i + 1) * 60_000,
      candidateText: answer,
      prospect: { lineId: null, text: next ? next.text : def.closing },
    });
  });
  return turns;
}

const SPECIFICITY_MARKERS = [
  /\b\d+\b/,
  /\b(example|specifically|because|so that|result|changed|learned)\b/i,
  /\b(email|calendar|docs|sheet|tracker|slack|notion|drive|inbox)\b/i,
  /\b(warn|early|backup|deadline|update|document|checklist|system)\b/i,
];

/**
 * Deterministic stand-in scorer for keyless runs. It grades answer substance by
 * length and specificity markers only, so a separation pass here says the transcripts
 * spread and the arithmetic works. It must never be read as model judgement.
 */
export class StubScorer implements Scorer {
  async score(def: InterviewDefinition, turns: CallTurn[]): Promise<ScoreCard> {
    const answers = turns.map((t) => t.candidateText).filter((t) => t.trim() !== "");
    const joined = answers.join(" ");
    const words = joined.split(/\s+/).filter(Boolean).length;
    const markers = SPECIFICITY_MARKERS.reduce(
      (sum, pattern) => sum + (joined.match(new RegExp(pattern, "gi"))?.length ?? 0),
      0,
    );
    const substance = words / Math.max(answers.length, 1) + markers * 4;
    const level: RubricLevel =
      substance >= 90 ? "excellent" : substance >= 55 ? "good" : substance >= 28 ? "mixed" : "poor";
    const competencies = def.competencies.map((competency) => ({
      competencyId: competency.id,
      label: competency.label,
      level,
      score: LEVEL_SCORES[level],
      evidence: answers.slice(0, 1),
      rationale: "Stub scorer: substance heuristic, not model judgement.",
    }));
    const overall = overallScore(def, competencies);
    return {
      status: "scored",
      definitionId: def.id,
      overallScore: overall,
      recommendation: recommendationFor(overall),
      competencies,
      strengths: [],
      gaps: [],
      coverage: coverage(def, turns),
      summary: "Stub scorer result. Run with ANTHROPIC_API_KEY for the real gate.",
    };
  }
}

export async function runSeparation(
  def: InterviewDefinition,
  set: SyntheticSet,
  scorer: Scorer,
  stubbed: boolean,
): Promise<SeparationReport> {
  const order: PersonaName[] = ["strong", "mid", "weak"];
  const results: PersonaResult[] = [];
  for (const name of order) {
    const persona = set.personas.find((p) => p.name === name);
    if (!persona) throw new Error(`synthetic set for ${def.id} has no ${name} persona`);
    results.push({ name, card: await scorer.score(def, syntheticTurns(def, persona)) });
  }
  const overall = results.map((r) => r.card.overallScore);
  const gap = (a: number | null, b: number | null) =>
    a === null || b === null ? null : Math.round((a - b) * 10) / 10;
  const gaps: [number | null, number | null] = [
    gap(overall[0] ?? null, overall[1] ?? null),
    gap(overall[1] ?? null, overall[2] ?? null),
  ];
  const reasons: string[] = [];
  for (const result of results) {
    if (result.card.status !== "scored") {
      reasons.push(`${result.name}: scoring unavailable (${result.card.unavailableReason ?? ""})`);
    } else if (result.card.recommendation !== EXPECTED_BAND[result.name]) {
      reasons.push(
        `${result.name}: band ${result.card.recommendation}, expected ${EXPECTED_BAND[result.name]}`,
      );
    }
  }
  gaps.forEach((value, i) => {
    if (value === null || value < MIN_GAP) {
      reasons.push(`gap ${i + 1} is ${value ?? "unscored"}, under the ${MIN_GAP} point minimum`);
    }
  });
  return { stubbed, results, gaps, pass: reasons.length === 0, reasons };
}

export function formatReport(def: InterviewDefinition, report: SeparationReport): string {
  const lines = [
    `Synthetic separation for ${def.id} (${def.role} at ${def.client.name})`,
    report.stubbed
      ? "STUBBED scorer (no ANTHROPIC_API_KEY): proves pipeline and transcript spread, not model judgement."
      : "Real scorer through the production pipeline.",
    "",
  ];
  for (const result of report.results) {
    const card = result.card;
    lines.push(
      `${result.name}: overall ${card.overallScore ?? "unscored"}/10, band ${card.recommendation ?? "none"}, coverage ${Math.round(card.coverage * 100)}%`,
    );
  }
  lines.push(
    `gaps: strong-mid ${report.gaps[0] ?? "unscored"}, mid-weak ${report.gaps[1] ?? "unscored"} (minimum ${MIN_GAP})`,
    report.pass ? "PASS: bands separate in order." : `FAIL: ${report.reasons.join("; ")}`,
  );
  return lines.join("\n");
}
