import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ClaudeScorer } from "../src/interviewer/claude.ts";
import { parseScoreCard, type ScoreCard, type Scorer } from "../src/interviewer/score.ts";
import type { GeneratorClient } from "../src/prospect/claude.ts";
import {
  type CaseResult,
  compareCalls,
  cost,
  estimate,
  loadCases,
  OUTPUT_TOKENS,
  PRICES,
  type ScoringCase,
  scoreAll,
  type Usage,
} from "./scoring-lib.ts";

const HELP = `Scores sample calls and compares each grade with the one reviewers expect.

  node scripts/scoring-check.ts                 lists the calls and what a live run would cost; sends nothing
  node scripts/scoring-check.ts --live          scores them with Claude (needs ANTHROPIC_API_KEY, costs money)
  node scripts/scoring-check.ts --saved a.json  grades answers saved earlier; sends nothing

  --runs 3        score every call this many times
  --max-cost 2    stop a live run at this many dollars (default 2)
  --only id,id    just these calls

SCORING_CASES_DIR holds expected.json and calls/played; CLIENT_SCRIPTS_DIR holds the definitions. Neither belongs in this repository.`;

const { values: flags } = parseArgs({
  options: {
    live: { type: "boolean", default: false },
    saved: { type: "string" },
    runs: { type: "string", default: "1" },
    "max-cost": { type: "string", default: "2" },
    only: { type: "string" },
    help: { type: "boolean", default: false },
  },
});

function show(entry: ScoringCase, result: CaseResult): void {
  const want = entry.expected.overall?.join(" to ") ?? "no score";
  const got = result.overall === null ? "no score" : `${result.overall} ${result.recommendation}`;
  const mark = result.problems.length === 0 ? "ok  " : "DIFF";
  console.log(`${mark} ${entry.id.padEnd(20)} ${got.padEnd(14)} expected ${want}`);
  for (const problem of result.problems) console.log(`       ${problem}`);
  if (entry.expected.waitsOn) console.log(`       waits on: ${entry.expected.waitsOn}`);
}

function savedScorer(cases: ScoringCase[], file: string): Scorer {
  const answers = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  return {
    score: async (def, turns, facts): Promise<ScoreCard> => {
      const id = cases.find((entry) => entry.turns === turns)?.id ?? "";
      const card = parseScoreCard(def, turns, answers[id], facts);
      if (!card) throw new Error(`no usable saved answer for ${id}`);
      return card;
    },
  };
}

async function main(): Promise<void> {
  const { SCORING_CASES_DIR: casesDir, CLIENT_SCRIPTS_DIR: scriptsDir } = process.env;
  if (flags.help || !casesDir || !scriptsDir) {
    console.log(HELP);
    process.exitCode = flags.help ? 0 : 2;
    return;
  }
  const { cases: all, expected } = loadCases(casesDir, scriptsDir);
  const only = flags.only?.split(",");
  const cases = only ? all.filter((entry) => only.includes(entry.id)) : all;
  const runs = Math.max(1, Number.parseInt(flags.runs, 10) || 1);
  const model = process.env.PICKER_MODEL || "claude-opus-5-5";
  const effort = process.env.PICKER_EFFORT || "low";
  const price = PRICES[model];

  if (!flags.live && !flags.saved) {
    if (!price) throw new Error(`no price on file for ${model}`);
    for (const { id, expected: want } of cases) {
      const range = want.overall?.join(" to ") ?? "no score";
      console.log(`${id.padEnd(20)} expected ${range}${want.waitsOn ? ` (${want.waitsOn})` : ""}`);
    }
    const likely = estimate(cases, runs, price, OUTPUT_TOKENS.likely);
    const most = estimate(cases, runs, price, OUTPUT_TOKENS.most);
    const { input, write, read, output } = likely.usage;
    console.log(
      `\nNothing was sent. A live run is ${cases.filter((entry) => !entry.dropped).length * runs} requests to ${model}, effort ${effort}.`,
      `\nEstimated tokens: ${input} input, ${write} cache write, ${read} cache read, ${output} output.`,
      `\nEstimated cost: about $${likely.dollars.toFixed(2)}, at most $${most.dollars.toFixed(2)}.`,
    );
    return;
  }

  const spent: Usage[] = [];
  const raw: unknown[] = [];
  let dollars = 0;
  let scorer: Scorer;
  if (flags.saved) {
    console.log(`SAVED ANSWERS from ${flags.saved}. This is not a live run.\n`);
    scorer = savedScorer(cases, flags.saved);
  } else {
    if (!process.env.ANTHROPIC_API_KEY) throw new Error("--live needs ANTHROPIC_API_KEY");
    if (!price) throw new Error(`no price on file for ${model}, so the cost limit cannot work`);
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const real = new Anthropic({
      apiKey: process.env.ANTHROPIC_API_KEY,
    }) as unknown as GeneratorClient;
    const counted: GeneratorClient = {
      beta: {
        messages: {
          create: async (params, options) => {
            const response = await real.beta.messages.create(params, options);
            const { usage = {} } = response as { usage?: Usage };
            spent.push(usage);
            dollars += cost(usage, price);
            raw.push(response);
            return response;
          },
        },
      },
    };
    console.log(`LIVE RUN: ${model}, effort ${effort}, ${runs} time(s) each.\n`);
    scorer = new ClaudeScorer(counted, model, effort);
  }

  const limit = Number(flags["max-cost"]);
  const overLimit = () => dollars >= limit;
  const problems: string[] = [];
  const history: CaseResult[][] = [];
  for (let run = 1; run <= runs && !overLimit(); run++) {
    if (runs > 1) console.log(`\nRun ${run}`);
    const byId = new Map(cases.map((entry) => [entry.id, entry]));
    const results = await scoreAll(
      cases,
      scorer,
      (result) => {
        const entry = byId.get(result.id);
        if (entry) show(entry, result);
      },
      overLimit,
    );
    history.push(results);
    const across = compareCalls(expected, results);
    for (const line of across) console.log(`DIFF ${line}`);
    problems.push(...results.flatMap((result) => result.problems), ...across);
  }
  if (overLimit()) console.log(`\nStopped at the $${limit} limit.`);

  if (runs > 1) {
    console.log("\nSame call, scored again");
    for (const { id } of cases) {
      const scores = history.map((run) => run.find((result) => result.id === id)?.overall ?? null);
      if (new Set(scores).size > 1) console.log(`  ${id.padEnd(20)} ${scores.join(", ")}`);
    }
  }
  if (flags.live) {
    const dir = join(casesDir, "live-runs", new Date().toISOString().replace(/[:.]/g, "-"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "results.json"), JSON.stringify({ model, effort, history }, null, 1));
    writeFileSync(join(dir, "responses.json"), JSON.stringify(raw, null, 1));
    console.log(`\nCost: $${dollars.toFixed(3)} for ${spent.length} requests. Saved in ${dir}`);
  }
  console.log(problems.length === 0 ? "\nAll as expected." : `\n${problems.length} differences.`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
