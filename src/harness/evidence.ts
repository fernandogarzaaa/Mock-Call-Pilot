import type { SessionState, Storage } from "../types/index.ts";

export interface ScenarioEvidence {
  commit: string | null;
  sessionIds: string[];
  liveFinals: number;
  measuredTurns: number;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  incomplete: { id: string; reasons: string[] }[];
  notCounted: { id: string; why: string }[];
}

function whyNot(state: SessionState, commit: string | null): string | null {
  if (state.duplicateFinal) return "a second final under the same name";
  if (!state.recordingCheck || state.recordingCheck.decodedBy === "none") {
    return "nobody has decoded the recording";
  }
  const { build } = state;
  if (!build?.commit) return "the build it ran on is unknown";
  if ([build.stt, build.tts, build.prospect].includes("fake")) return "a fake provider was on";
  if (build.commit !== commit) return `it ran on another build, ${build.commit.slice(0, 7)}`;
  return null;
}

function percentile(sorted: number[], share: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)] ?? null;
}

export async function collectEvidence<Name extends string>(
  storage: Storage,
  scenarios: Record<Name, string | null>,
  since = "",
): Promise<Record<Name, ScenarioEvidence>> {
  const sessions: SessionState[] = [];
  for (const key of await storage.list("sessions/")) {
    if (!key.endsWith("/state.json")) continue;
    const state = (await storage.getJson<SessionState>(key))?.value;
    if (state?.endedAt && state.startedAt >= since && state.harnessComplete !== undefined) {
      sessions.push(state);
    }
  }
  const collect = (definitionId: string | null): ScenarioEvidence => {
    const mine = sessions.filter(
      (state) => (state.interview?.definitionId ?? null) === definitionId,
    );
    const complete = mine
      .filter((state) => state.harnessComplete)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const commit = complete[complete.length - 1]?.build?.commit ?? null;
    const finals = complete.filter((state) => whyNot(state, commit) === null);
    const waits = finals
      .flatMap((state) => state.manifest ?? [])
      .flatMap((entry) => entry.latency?.speechEndToFirstAudioMs ?? [])
      .sort((a, b) => a - b);
    return {
      commit,
      sessionIds: finals.map((state) => state.id),
      liveFinals: finals.length,
      measuredTurns: waits.length,
      latencyP50Ms: percentile(waits, 0.5),
      latencyP95Ms: percentile(waits, 0.95),
      incomplete: mine
        .filter((state) => !state.harnessComplete)
        .map((state) => ({ id: state.id, reasons: state.harnessIncompleteReasons ?? [] })),
      notCounted: complete.flatMap((state) => {
        const why = whyNot(state, commit);
        return why ? [{ id: state.id, why }] : [];
      }),
    };
  };
  return Object.fromEntries(
    Object.entries<string | null>(scenarios).map(([name, id]) => [name, collect(id)]),
  ) as Record<Name, ScenarioEvidence>;
}
