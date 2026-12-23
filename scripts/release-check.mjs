import { readFileSync } from "node:fs";
import { changedSince } from "./changed-since.ts";
import { releaseBlockers } from "./release-lib.ts";

const path = process.argv[2] ?? "docs/release-report.json";
let report;
try {
  report = JSON.parse(readFileSync(path, "utf8"));
} catch {
  console.error(`HOLD BOTH: release report unreadable at ${path}`);
  process.exit(1);
}
const blockers = releaseBlockers(report, { changedSince });
if (blockers.length > 0) {
  console.error("HOLD BOTH");
  for (const blocker of blockers) console.error(`- ${blocker}`);
  process.exit(1);
}
console.log("RELEASE GATE PASS (both scenarios, same build)");
