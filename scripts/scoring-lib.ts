import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type CallFacts, callFacts } from "../src/interviewer/callFacts.ts";
import { type InterviewDefinition, parseDefinition } from "../src/interviewer/definition.ts";
import { repliesOnly } from "../src/interviewer/interject.ts";
import { mustRedo } from "../src/interviewer/rules.ts";
import {
  type ScoreCard,
  type Scorer,
  scorerSystemPrompt,
  scorerUserMessage,
  unavailableScoreCard,
} from "../src/interviewer/score.ts";
import type { CallTurn, SessionState } from "../src/types/index.ts";

export interface Expected {
  parts: Record<string, string[]>;
  overall: [number, number] | null;
  reviewers: string[];
  waitsOn?: string;
}

export interface ExpectedFile {
  cases: Record<string, Expected>;
  pairs: { a: string; b: string; except?: string[] }[];
  order: [better: string, worse: string][];
}

export interface ScoringCase {
  id: string;
  def: InterviewDefinition;
  turns: CallTurn[];
  facts: CallFacts | null;
  dropped: boolean;
  expected: Expected;
}

export interface Usage {
  input_tokens?: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  output_tokens?: number;
}

export interface Price {
  input: number;
  write: number;
  read: number;
  output: number;
}

export const PRICES: Record<string, Price> = {
  "claude-opus-5-5": { input: 4, write: 5, read: 0.2, output: 20 },
  "claude-opus-5-6": { input: 4, write: 5, read: 0.2, output: 20 },
};

const CHARS_PER_TOKEN = 3;
const SCHEMA_TOKENS = 600;
export const OUTPUT_TOKENS = { likely: 1500, most: 4096 };

export function cost(usage: Usage, price: Price): number {
  const {
    input_tokens: fresh = 0,
    cache_creation_input_tokens: written,
    cache_read_input_tokens: read,
    output_tokens: out = 0,
  } = usage;
  const total =
    fresh * price.input +
    (written ?? 0) * price.write +
    (read ?? 0) * price.read +
    out * price.output;
  return total / 1_000_000;
}

const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));

export function loadCases(casesDir: string, scriptsDir: string) {
  const file = join(casesDir, "expected.json");
  if (!existsSync(file)) throw new Error(`no expected.json in ${casesDir}`);
  const expected = readJson(file) as ExpectedFile;
  const calls = join(casesDir, "calls", "played");
  const definitions = new Map<string, InterviewDefinition>();
  const cases = readdirSync(calls)
    .filter((name) => name.endsWith(".json"))
    .map((name): ScoringCase => {
      const call = readJson(join(calls, name)) as {
        id: string;
        definition: string;
        state: SessionState;
      };
      const want = expected.cases[call.id];
      if (!want) throw new Error(`no expected grade for ${call.id}`);
      const def =
        definitions.get(call.definition) ??
        parseDefinition(call.definition, readJson(join(scriptsDir, `${call.definition}.json`)));
      definitions.set(call.definition, def);
      const turns = call.state.turns.filter((turn) => !turn.silent);
      return {
        id: call.id,
        def,
        turns: repliesOnly(def, turns),
        facts: callFacts(def, call.state.interview),
        dropped: mustRedo(call.state),
        expected: want,
      };
    })
    .sort((a, b) => a.def.id.localeCompare(b.def.id) || a.id.localeCompare(b.id));
  return { cases, expected };
}

export function estimate(cases: ScoringCase[], runs: number, price: Price, output: number) {
  const tokens = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN);
  const seen = new Set<string>();
  const usage = { input: 0, write: 0, read: 0, output: 0 };
  let dollars = 0;
  for (const { def, turns, facts, dropped } of cases) {
    if (dropped) continue;
    const system = tokens(scorerSystemPrompt(def)) + SCHEMA_TOKENS;
    const message = tokens(scorerUserMessage(def, turns, facts));
    for (let run = 0; run < runs; run++) {
      const cached = seen.has(def.id);
      seen.add(def.id);
      usage.input += message;
      usage[cached ? "read" : "write"] += system;
      usage.output += output;
      dollars += cost(
        {
          input_tokens: message,
          output_tokens: output,
          ...(cached
            ? { cache_read_input_tokens: system }
            : { cache_creation_input_tokens: system }),
        },
        price,
      );
    }
  }
  return { usage, dollars };
}

export interface CaseResult {
  id: string;
  overall: number | null;
  recommendation: string | null;
  unavailable?: string;
  heldFor?: string;
  parts: Record<string, string>;
  problems: string[];
}

function reviewersSay(reviewers: string[]): string[] {
  const votes = (verdict: string) => reviewers.filter((given) => given === verdict).length;
  const most = Math.max(...reviewers.map(votes));
  return [...new Set(reviewers)].filter((verdict) => votes(verdict) === most);
}

export function compare({ id, expected }: ScoringCase, card: ScoreCard): CaseResult {
  const parts: Record<string, string> = {};
  const problems: string[] = [];
  for (const { competencyId, level, notObserved, missed } of card.competencies) {
    const got = notObserved ? "not counted" : missed ? "missed" : level;
    parts[competencyId] = got;
    const want = expected.parts[competencyId] ?? [];
    const absent = want.includes("not_reached") && (notObserved || missed);
    const asPoor = got === "missed" && want.includes("poor");
    if (!absent && !asPoor && !want.includes(got)) {
      problems.push(`${competencyId}: ${got}, expected ${want.join(" or ")}`);
    }
  }
  const { overallScore: overall, recommendation } = card;
  if (expected.overall === null) {
    if (overall !== null) problems.push(`scored ${overall}, expected no score`);
  } else if (overall === null) {
    problems.push(`no score: ${card.unavailableReason ?? "no reason given"}`);
  } else if (overall < expected.overall[0] || overall > expected.overall[1]) {
    problems.push(`overall ${overall}, expected ${expected.overall.join(" to ")}`);
  }
  const agreed = reviewersSay(expected.reviewers);
  if (overall !== null && agreed.length > 0 && !agreed.includes(recommendation ?? "none")) {
    problems.push(`verdict ${recommendation ?? "none"}, reviewers said ${agreed.join(" or ")}`);
  }
  return {
    id,
    overall,
    recommendation,
    parts,
    problems,
    ...(card.heldFor ? { heldFor: card.heldFor } : {}),
    ...(card.unavailableReason ? { unavailable: card.unavailableReason } : {}),
  };
}

const MAX_PAIR_GAP = 1;

export function compareCalls(file: ExpectedFile, results: CaseResult[]): string[] {
  const find = (id: string) => results.find((result) => result.id === id);
  const problems: string[] = [];
  for (const { a, b, except = [] } of file.pairs) {
    const [first, second] = [find(a), find(b)];
    if (!first || !second) continue;
    for (const [part, level] of Object.entries(first.parts)) {
      const other = second.parts[part];
      if (!except.includes(part) && other !== undefined && other !== level) {
        problems.push(`${a} and ${b}, same skill: ${part} is ${level} and ${other}`);
      }
    }
    const gap = Math.abs((first.overall ?? Number.NaN) - (second.overall ?? Number.NaN));
    if (except.length === 0 && gap > MAX_PAIR_GAP) {
      problems.push(`${a} and ${b}, same skill: ${first.overall} and ${second.overall}`);
    }
  }
  for (const [better, worse] of file.order) {
    const [high, low] = [find(better)?.overall, find(worse)?.overall];
    if (high === undefined || low === undefined) continue;
    if (high === null || (low !== null && high <= low)) {
      problems.push(
        `${better} (${high ?? "no score"}) should beat ${worse} (${low ?? "no score"})`,
      );
    }
  }
  return problems;
}

export async function scoreAll(
  cases: ScoringCase[],
  scorer: Scorer,
  onResult: (result: CaseResult, card: ScoreCard) => void,
  stop: () => boolean = () => false,
): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  for (const entry of cases) {
    if (stop()) break;
    const card = entry.dropped
      ? unavailableScoreCard(entry.def, entry.turns, "the line dropped, so the call is taken again")
      : await scorer.score(entry.def, entry.turns, entry.facts);
    const result = compare(entry, card);
    results.push(result);
    onResult(result, card);
  }
  return results;
}
