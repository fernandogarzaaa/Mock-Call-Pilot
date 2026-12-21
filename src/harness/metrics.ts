import type { TurnManifestEntry } from "../types/index.ts";

/** Estimated unit rates, labelled estimates in every report. Provider invoices
 *  are source of truth. Rates exist so cost per call is never silently zero. */
export const ESTIMATED_RATES = {
  sttUsdPerMinute: 0.00111,
  ttsUsdPerThousandChars: 0.05,
  brainUsdPerTurn: 0.002,
};

export function estimateManifestCost(manifest: TurnManifestEntry[]): TurnManifestEntry[] {
  return manifest.map((entry) => {
    const minutes = Math.max(0, entry.endMs - entry.startMs) / 60000;
    const cost =
      entry.speaker === "candidate"
        ? { sttUsd: round(minutes * ESTIMATED_RATES.sttUsdPerMinute) }
        : {
            ttsUsd: round((entry.text.length / 1000) * ESTIMATED_RATES.ttsUsdPerThousandChars),
            brainUsd: ESTIMATED_RATES.brainUsdPerTurn,
          };
    return { ...entry, cost: { ...cost, ...entry.cost } };
  });
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export interface HarnessMetrics {
  turns: number;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  interruptions: number;
  falseEndpoints: number;
  estimatedCostUsd: number;
  recordingComplete: boolean;
}

export function summarizeManifest(manifest: TurnManifestEntry[]): HarnessMetrics {
  const latencies = manifest
    .map((entry) => entry.latency?.speechEndToFirstAudioMs)
    .filter((value): value is number => typeof value === "number")
    .sort((a, b) => a - b);
  const pick = (p: number) =>
    latencies.length === 0
      ? null
      : (latencies[
          Math.min(latencies.length - 1, Math.round((p / 100) * (latencies.length - 1)))
        ] ?? null);
  const cost = manifest.reduce(
    (sum, entry) =>
      sum + (entry.cost?.sttUsd ?? 0) + (entry.cost?.ttsUsd ?? 0) + (entry.cost?.brainUsd ?? 0),
    0,
  );
  return {
    turns: manifest.length,
    latencyP50Ms: pick(50),
    latencyP95Ms: pick(95),
    interruptions: manifest.filter((entry) => entry.interrupted).length,
    falseEndpoints: manifest.filter((entry) => entry.latency?.falseEndpoint).length,
    estimatedCostUsd: round(cost),
    recordingComplete:
      manifest.some((entry) => entry.speaker === "candidate" && entry.endMs > entry.startMs) &&
      manifest.some((entry) => entry.speaker === "prospect" && entry.endMs > entry.startMs),
  };
}
