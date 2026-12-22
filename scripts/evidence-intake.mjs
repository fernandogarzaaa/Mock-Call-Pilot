import { readFileSync, writeFileSync } from "node:fs";
import { SCENARIOS, scenarioBlockers, unsupported } from "./release-lib.ts";

const [inputPath, collectedPath] = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const write = process.argv.includes("--write");
if (!inputPath || !collectedPath) {
  console.error(
    "usage: node scripts/evidence-intake.mjs <evidence.json> <collected.json> [--write]",
  );
  process.exit(2);
}

const evidence = JSON.parse(readFileSync(inputPath, "utf8"));
const collected = JSON.parse(readFileSync(collectedPath, "utf8"));
const report = JSON.parse(readFileSync("docs/release-report.json", "utf8"));
const NOT_YET = /^(live finals|measured turns|signoff)/;
const rejected = [];
for (const name of SCENARIOS) {
  const given = evidence.scenarios?.[name];
  const merged = given ? { ...report.scenarios[name], ...given } : null;
  const blockers = scenarioBlockers(merged);
  for (const blocker of blockers.filter((text) => !NOT_YET.test(text))) {
    rejected.push(`${name}: ${blocker}`);
  }
  if (merged) {
    for (const problem of unsupported(merged, collected[name]))
      rejected.push(`${name}: ${problem}`);
    merged.verdict = blockers.length === 0 ? "PASS" : "HOLD";
    report.scenarios[name] = merged;
  }
}
if (rejected.length > 0) {
  console.error("EVIDENCE REJECTED");
  for (const line of rejected) console.error(`- ${line}`);
  process.exit(1);
}
report.jointVerdict = SCENARIOS.every((name) => report.scenarios[name].verdict === "PASS")
  ? "PASS BOTH"
  : "HOLD BOTH";
if (write) {
  writeFileSync("docs/release-report.json", `${JSON.stringify(report, null, 2)}\n`);
  console.log(`release report updated: ${report.jointVerdict}`);
} else {
  console.log(`dry run ok: ${report.jointVerdict} (pass --write to persist)`);
}
