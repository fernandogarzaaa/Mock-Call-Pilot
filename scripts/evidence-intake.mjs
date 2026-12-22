// Evidence intake: owner evidence closes external gaps without more code.
// Usage: node scripts/evidence-intake.mjs evidence.json [--write]
// Validates shape, rejects synthetic/unapproved markers, updates release report.
import { readFileSync, writeFileSync } from "node:fs";

const inputPath = process.argv[2];
const write = process.argv.includes("--write");
if (!inputPath) {
  console.error("usage: node scripts/evidence-intake.mjs <evidence.json> [--write]");
  process.exit(2);
}
const evidence = JSON.parse(readFileSync(inputPath, "utf8"));
const errors = [];
for (const scenario of ["johan", "gary"]) {
  const entry = evidence.scenarios?.[scenario];
  if (!entry) {
    errors.push(`${scenario}: missing`);
    continue;
  }
  for (const field of [
    "revision",
    "rubricVersion",
    "approvedBy",
    "approvedAt",
    "commit",
    "calibration",
  ]) {
    if (!entry[field]) errors.push(`${scenario}: missing ${field}`);
    if (
      String(entry[field] ?? "").includes("synthetic") ||
      String(entry[field] ?? "").includes("unapproved") ||
      String(entry[field] ?? "").includes("REPLACE")
    ) {
      errors.push(`${scenario}: ${field} is synthetic/unapproved`);
    }
  }
  if (!Number.isInteger(entry.liveFinals) || entry.liveFinals < 0)
    errors.push(`${scenario}: liveFinals invalid`);
  if (!Array.isArray(entry.sessionIds) || entry.sessionIds.length < (entry.liveFinals ?? 0))
    errors.push(`${scenario}: sessionIds must cover liveFinals`);
  if (!Number.isInteger(entry.measuredTurns) || entry.measuredTurns < 0)
    errors.push(`${scenario}: measuredTurns invalid`);
  for (const signoff of ["conversation", "audio", "rubric"]) {
    if (typeof entry.signoffs?.[signoff] !== "boolean")
      errors.push(`${scenario}: signoff ${signoff} must be boolean`);
  }
  if (
    entry.liveFinals >= 20 &&
    entry.measuredTurns >= 200 &&
    entry.signoffs?.conversation &&
    entry.signoffs?.audio &&
    entry.signoffs?.rubric
  ) {
    entry.verdict = "PASS";
  } else {
    entry.verdict = "HOLD";
  }
}
if (errors.length > 0) {
  console.error("EVIDENCE REJECTED");
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}
const report = JSON.parse(readFileSync("docs/release-report.json", "utf8"));
for (const scenario of ["johan", "gary"]) {
  Object.assign(report.scenarios[scenario], evidence.scenarios[scenario]);
}
report.jointVerdict =
  report.scenarios.johan.verdict === "PASS" && report.scenarios.gary.verdict === "PASS"
    ? "PASS BOTH"
    : "HOLD BOTH";
if (write) {
  writeFileSync("docs/release-report.json", `${JSON.stringify(report, null, 2)}\n`);
  console.log(`release report updated: ${report.jointVerdict}`);
} else {
  console.log(`dry run ok: ${report.jointVerdict} (pass --write to persist)`);
}
