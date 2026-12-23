export const SCENARIOS = ["johan", "gary"] as const;

export interface EvidenceEntry {
  revision?: string;
  rubricVersion?: string;
  promptVersion?: string;
  approvedBy?: string;
  approvedAt?: string;
  calibration?: string;
  commit?: string;
  sessionIds?: string[];
  liveFinals?: number;
  measuredTurns?: number;
  signoffs?: Record<string, boolean>;
  verdict?: string;
}

export interface ReleaseReport {
  build?: string;
  policyVersion?: string;
  providers?: object;
  voices?: object;
  jointVerdict?: string;
  scenarios?: Partial<Record<(typeof SCENARIOS)[number], EvidenceEntry>>;
}

export const NEEDED_FINALS = 20;
export const NEEDED_TURNS = 200;

const SESSION_ID = /^[A-Za-z0-9_-]{22}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const PLACEHOLDER = /synthetic|unapproved|replace|fixture|example|placeholder|todo|tbd/i;

function filled(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "" && !PLACEHOLDER.test(value);
}

export function scenarioBlockers(
  entry: EvidenceEntry | null | undefined,
  now = Date.now(),
): string[] {
  if (!entry || typeof entry !== "object") return ["missing"];
  const blockers: string[] = [];
  for (const field of [
    "revision",
    "rubricVersion",
    "promptVersion",
    "approvedBy",
    "calibration",
  ] as const) {
    if (!filled(entry[field])) blockers.push(`${field} is missing or a placeholder`);
  }
  const approvedAt = Date.parse(entry.approvedAt ?? "");
  if (Number.isNaN(approvedAt)) blockers.push("approvedAt is not a date");
  else if (approvedAt > now) blockers.push("approvedAt is in the future");
  if (!COMMIT.test(entry.commit ?? "")) blockers.push("commit is not a full commit hash");

  const ids = Array.isArray(entry.sessionIds) ? entry.sessionIds : [];
  const real = new Set(ids.filter((id) => SESSION_ID.test(id)));
  if (real.size !== ids.length)
    blockers.push("sessionIds holds a repeat or something not a call id");
  const finals = Number.isInteger(entry.liveFinals) ? (entry.liveFinals as number) : 0;
  if (finals < NEEDED_FINALS) blockers.push(`live finals ${finals}/${NEEDED_FINALS}`);
  if (real.size !== finals) blockers.push(`${real.size} call ids for ${finals} live finals`);
  const turns = Number.isInteger(entry.measuredTurns) ? (entry.measuredTurns as number) : 0;
  if (turns < NEEDED_TURNS) blockers.push(`measured turns ${turns}/${NEEDED_TURNS}`);
  for (const signoff of ["conversation", "audio", "rubric"]) {
    if (entry.signoffs?.[signoff] !== true) blockers.push(`signoff ${signoff} is missing`);
  }
  return blockers;
}

export interface Collected {
  commit?: string | null;
  sessionIds?: string[];
  measuredTurns?: number;
}

export function unsupported(entry: EvidenceEntry, collected: Collected | undefined): string[] {
  if (!collected) return ["nothing was collected from storage for it"];
  const found = new Set(collected.sessionIds ?? []);
  const missing = (entry.sessionIds ?? []).filter((id) => !found.has(id));
  const problems: string[] = [];
  if (missing.length > 0)
    problems.push(`${missing.length} call ids are not verified finals in storage`);
  if ((entry.measuredTurns ?? 0) > (collected.measuredTurns ?? 0)) {
    problems.push(
      `${entry.measuredTurns} measured turns claimed, storage holds ${collected.measuredTurns ?? 0}`,
    );
  }
  if ((entry.liveFinals ?? 0) > 0 && entry.commit !== collected.commit) {
    problems.push("the calls in storage ran on another commit");
  }
  return problems;
}

export function releaseBlockers(
  report: ReleaseReport,
  options: { now?: number; changedSince?: (commit: string) => string[] | null } = {},
): string[] {
  const { now, changedSince } = options;
  const blockers: string[] = [];
  for (const field of ["build", "policyVersion", "providers", "voices"] as const) {
    if (!report[field]) blockers.push(`missing ${field}`);
  }
  for (const scenario of SCENARIOS) {
    for (const blocker of scenarioBlockers(report.scenarios?.[scenario], now)) {
      blockers.push(`${scenario}: ${blocker}`);
    }
  }
  for (const name of SCENARIOS) {
    if (report.scenarios?.[name]?.verdict !== "PASS") blockers.push(`${name}: verdict is not PASS`);
  }
  if (report.jointVerdict !== "PASS BOTH") blockers.push("joint verdict is not PASS BOTH");
  const johan = report.scenarios?.johan ?? {};
  const gary = report.scenarios?.gary ?? {};
  const shared = (johan.sessionIds ?? []).filter((id) => (gary.sessionIds ?? []).includes(id));
  if (shared.length > 0) blockers.push(`${shared.length} call ids are used for both scenarios`);
  if (johan.commit !== gary.commit)
    blockers.push("the two scenarios were tested on different builds");
  else if (johan.commit && COMMIT.test(johan.commit)) {
    const changed = changedSince?.(johan.commit) ?? null;
    if (changed === null) blockers.push("the tested commit is not in this repository");
    else if (changed.length > 0) {
      blockers.push(`${changed.length} files changed since the tested commit: ${changed[0]}`);
    }
  }
  return blockers;
}
