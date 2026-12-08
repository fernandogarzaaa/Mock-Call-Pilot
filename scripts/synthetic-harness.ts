import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadDefinitions } from "../src/interviewer/definition.ts";
import type { SyntheticSet } from "../src/interviewer/harness.ts";
import { formatReport, runSeparation, StubScorer } from "../src/interviewer/harness.ts";
import type { Scorer } from "../src/interviewer/score.ts";

/**
 * The D18 go-live gate, runnable: strong, mid and weak synthetic transcripts through
 * the real scoring pipeline for one definition. With ANTHROPIC_API_KEY set it calls
 * the real scorer; without one it runs the stub scorer and says so in the report.
 * Exit code 0 only when the bands separate. Usage:
 *   npm run eval:synthetic -- [definitionId]
 * Definitions load from config/definitions; transcripts from config/synthetic.
 */
async function main(): Promise<void> {
  const definitionId = process.argv[2] ?? "demo-va";
  const definitions = loadDefinitions(process.env.DEFINITIONS_DIR || "./config/definitions");
  const def = definitions.get(definitionId);
  if (!def) throw new Error(`no definition "${definitionId}" in config/definitions`);
  const set = JSON.parse(
    readFileSync(join("config", "synthetic", `${definitionId}.json`), "utf8"),
  ) as SyntheticSet;

  let scorer: Scorer = new StubScorer();
  let stubbed = true;
  if (process.env.ANTHROPIC_API_KEY) {
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const { ClaudeScorer } = await import("../src/interviewer/claude.ts");
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    scorer = new ClaudeScorer(
      client,
      process.env.PICKER_MODEL || "claude-opus-5-5",
      process.env.PICKER_EFFORT || "low",
    );
    stubbed = false;
  }
  const report = await runSeparation(def, set, scorer, stubbed);
  console.log(formatReport(def, report));
  if (!report.pass) process.exit(1);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
