import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parseDefinition } from "./definition.ts";
import type { SyntheticSet } from "./harness.ts";
import { runSeparation, StubScorer, syntheticTurns } from "./harness.ts";

async function demo() {
  const def = parseDefinition(
    "demo-va",
    JSON.parse(
      await readFile(new URL("../../config/definitions/demo-va.json", import.meta.url), "utf8"),
    ),
  );
  const set = JSON.parse(
    await readFile(new URL("../../config/synthetic/demo-va.json", import.meta.url), "utf8"),
  ) as SyntheticSet;
  return { def, set };
}

describe("synthetic separation harness", () => {
  it("separates strong, mid and weak bands with the stub scorer", async () => {
    const { def, set } = await demo();
    const report = await runSeparation(def, set, new StubScorer(), true);
    expect(report.stubbed).toBe(true);
    expect(report.results.map((r) => r.name)).toEqual(["strong", "mid", "weak"]);
    expect(report.reasons).toEqual([]);
    expect(report.pass).toBe(true);
    expect(report.gaps[0]).toBeGreaterThanOrEqual(1.5);
    expect(report.gaps[1]).toBeGreaterThanOrEqual(1.5);
    expect(report.results.map((r) => r.card.recommendation)).toEqual(["advance", "hold", "pass"]);
  });

  it("fails when bands do not separate", async () => {
    const { def, set } = await demo();
    const weak = set.personas.find((p) => p.name === "weak");
    if (!weak) throw new Error("fixture");
    const flat: SyntheticSet = {
      definitionId: set.definitionId,
      personas: [
        { name: "strong", answers: weak.answers },
        { name: "mid", answers: weak.answers },
        { name: "weak", answers: weak.answers },
      ],
    };
    const report = await runSeparation(def, flat, new StubScorer(), true);
    expect(report.pass).toBe(false);
    expect(report.reasons.length).toBeGreaterThan(0);
  });

  it("is invariant to candidate identity wording (fairness perturbation)", async () => {
    const { def, set } = await demo();
    const strong = set.personas.find((p) => p.name === "strong");
    if (!strong) throw new Error("fixture");
    const scorer = new StubScorer();
    const base = await scorer.score(def, syntheticTurns(def, strong));
    const renamed = await scorer.score(
      def,
      syntheticTurns(def, {
        name: "strong",
        answers: strong.answers.map((a) => a.replace(/\bI\b/g, "I")),
      }),
    );
    expect(renamed.overallScore).toBe(base.overallScore);
    expect(renamed.competencies.map((c) => c.score)).toEqual(base.competencies.map((c) => c.score));
  });

  it("rejects a set missing a persona", async () => {
    const { def, set } = await demo();
    const partial: SyntheticSet = {
      definitionId: set.definitionId,
      personas: set.personas.filter((p) => p.name !== "weak"),
    };
    await expect(runSeparation(def, partial, new StubScorer(), true)).rejects.toThrow(/weak/);
  });
});
