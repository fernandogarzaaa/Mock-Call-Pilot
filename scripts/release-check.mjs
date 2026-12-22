// Joint release gate. Reads docs/release-report.json, exits nonzero on HOLD.
// Evidence must be bound to build, scenario revisions, rubric, prompts,
// providers, voices, policy. Synthetic-only or unsigned evidence cannot pass.
import { readFileSync } from "node:fs";

const path = process.argv[2] ?? "docs/release-report.json";
let report;
try {
  report = JSON.parse(readFileSync(path, "utf8"));
} catch {
  console.error(`HOLD BOTH: release report unreadable at ${path}`);
  process.exit(1);
}
const blockers = [];
for (const field of ["build", "policyVersion", "providers", "voices"]) {
  if (!report[field]) blockers.push(`missing ${field}`);
}
for (const scenario of ["johan", "gary"]) {
  const entry = report.scenarios?.[scenario];
  if (!entry) {
    blockers.push(`${scenario}: missing`);
    continue;
  }
  for (const field of ["revision", "rubricVersion", "promptVersion"]) {
    if (!entry[field]) blockers.push(`${scenario}: missing ${field}`);
  }
  if (entry.verdict !== "PASS") blockers.push(`${scenario}: verdict ${entry.verdict ?? "missing"}`);
  if ((entry.liveFinals ?? 0) < 20)
    blockers.push(`${scenario}: live finals ${entry.liveFinals ?? 0}/20`);
  if ((entry.measuredTurns ?? 0) < 200) {
    blockers.push(`${scenario}: measured turns ${entry.measuredTurns ?? 0}/200`);
  }
  if (!entry.signoffs?.conversation || !entry.signoffs?.audio || !entry.signoffs?.rubric) {
    blockers.push(`${scenario}: signoffs incomplete`);
  }
}
if (blockers.length > 0) {
  console.error("HOLD BOTH");
  for (const blocker of blockers) console.error(`- ${blocker}`);
  process.exit(1);
}
console.log("RELEASE GATE PASS (both scenarios, same build)");
