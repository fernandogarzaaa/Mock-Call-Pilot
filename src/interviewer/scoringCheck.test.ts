import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  type CaseResult,
  compare,
  compareCalls,
  cost,
  estimate,
  loadCases,
  PRICES,
  scoreAll,
} from "../../scripts/scoring-lib.ts";
import { loadCalls, runCall, SYNTHETIC_CALLS } from "../harness/calls.fixture.ts";
import type { InterviewDefinition } from "./definition.ts";
import { parseScoreCard, type Scorer } from "./score.ts";

const PARTS = {
  opening: ["good", "excellent"],
  needs: ["good"],
  concerns: ["good"],
  ask: ["good"],
  scheduling: ["good"],
  invite: ["good"],
};

async function folder() {
  const set = loadCalls(SYNTHETIC_CALLS);
  const call = set.calls.find((entry) => entry.id === "cafe-full");
  if (!call) throw new Error("fixture");
  const { state } = await runCall(set, call);
  const dir = mkdtempSync(join(tmpdir(), "scoring-"));
  mkdirSync(join(dir, "calls", "played"), { recursive: true });
  const saved = { id: call.id, definition: call.definition, state };
  writeFileSync(join(dir, "calls", "played", "cafe-full.json"), JSON.stringify(saved));
  writeFileSync(
    join(dir, "expected.json"),
    JSON.stringify({
      cases: { "cafe-full": { parts: PARTS, overall: [7.5, 8.5], reviewers: ["advance"] } },
      pairs: [],
      order: [],
    }),
  );
  return dir;
}

const scorerThatSays = (level: string): Scorer => ({
  score: async (def: InterviewDefinition, turns, facts) => {
    const card = parseScoreCard(
      def,
      turns,
      {
        competencies: def.competencies.map(({ id }) => ({
          competencyId: id,
          level,
          evidence: ["Any preference?"],
          rationale: "r",
        })),
      },
      facts,
    );
    if (!card) throw new Error("card");
    return card;
  },
});

const result = (id: string, overall: number | null, parts = {}): CaseResult => ({
  id,
  overall,
  recommendation: null,
  parts,
  problems: [],
});

describe("the scoring check", () => {
  it("passes a scorer that agrees and names each part of one that does not", async () => {
    const { cases } = loadCases(await folder(), SYNTHETIC_CALLS);
    const [agrees] = await scoreAll(cases, scorerThatSays("good"), () => {});
    expect(agrees).toMatchObject({ id: "cafe-full", overall: 8, problems: [] });
    const [differs] = await scoreAll(cases, scorerThatSays("mixed"), () => {});
    expect(differs?.problems).toContain("needs: mixed, expected good");
    expect(differs?.problems).toContain("overall 5, expected 7.5 to 8.5");
  });

  it("says so when a call that should be scored is not", async () => {
    const { cases } = loadCases(await folder(), SYNTHETIC_CALLS);
    const [entry] = cases;
    if (!entry) throw new Error("case");
    const card = await scorerThatSays("good").score(entry.def, entry.turns, entry.facts);
    const lost = { ...card, overallScore: null, unavailableReason: "it broke" };
    expect(compare(entry, lost).problems).toEqual(["no score: it broke"]);
  });

  it("names a verdict the reviewers did not give, even when every grade is in range", async () => {
    const { cases } = loadCases(await folder(), SYNTHETIC_CALLS);
    const [entry] = cases;
    if (!entry) throw new Error("case");
    const card = await scorerThatSays("good").score(entry.def, entry.turns, entry.facts);
    const against = (reviewers: string[], recommendation = card.recommendation) =>
      compare({ ...entry, expected: { ...entry.expected, reviewers } }, { ...card, recommendation })
        .problems;
    expect(against(["advance", "advance", "hold"])).toEqual([]);
    expect(against(["advance"], "hold")).toEqual(["verdict hold, reviewers said advance"]);
    expect(against(["hold", "pass", "pass"], "hold")).toEqual([
      "verdict hold, reviewers said pass",
    ]);
    expect(against(["hold", "pass"], "hold")).toEqual([]);
    expect(against([])).toEqual([]);
  });

  it("stops before the next call once the limit is reached", async () => {
    const { cases } = loadCases(await folder(), SYNTHETIC_CALLS);
    expect(
      await scoreAll(
        cases,
        scorerThatSays("good"),
        () => {},
        () => true,
      ),
    ).toEqual([]);
  });

  it("compares calls of the same skill, and better calls with worse ones", () => {
    const file = { cases: {}, pairs: [{ a: "one", b: "two" }], order: [["one", "two"]] } as never;
    const same = [result("one", 8, { ask: "good" }), result("two", 6, { ask: "mixed" })];
    expect(compareCalls(file, same)).toEqual([
      "one and two, same skill: ask is good and mixed",
      "one and two, same skill: 8 and 6",
    ]);
    expect(compareCalls(file, [result("one", 5), result("two", 5)])).toEqual([
      "one (5) should beat two (5)",
    ]);
    expect(compareCalls(file, [result("one", 5)])).toEqual([]);
  });

  it("prices a request, and writes the prompt to the cache only once", async () => {
    const price = PRICES["claude-opus-5-5"];
    if (!price) throw new Error("price");
    const million = 1_000_000;
    expect(cost({ input_tokens: million, output_tokens: million }, price)).toBe(24);
    expect(cost({ cache_creation_input_tokens: million }, price)).toBe(5);
    expect(cost({ cache_read_input_tokens: million }, price)).toBeCloseTo(0.2);
    const { cases } = loadCases(await folder(), SYNTHETIC_CALLS);
    const once = estimate(cases, 1, price, 1000);
    const twice = estimate(cases, 2, price, 1000);
    expect(twice.usage.write).toBe(once.usage.write);
    expect(twice.usage.read).toBe(once.usage.write);
    expect(twice.usage.output).toBe(2000);
  });

  it("sends nothing unless it is told to run live", async () => {
    const script = new URL("../../scripts/scoring-check.ts", import.meta.url).pathname;
    const env = {
      ...process.env,
      SCORING_CASES_DIR: await folder(),
      CLIENT_SCRIPTS_DIR: SYNTHETIC_CALLS,
      ANTHROPIC_API_KEY: "not-a-key",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
    };
    const run = promisify(execFile);
    const { stdout } = await run(process.execPath, [script], { env });
    expect(stdout).toContain("Nothing was sent.");
    expect(stdout).toContain("1 requests to claude-opus-5-5");
  });
});
