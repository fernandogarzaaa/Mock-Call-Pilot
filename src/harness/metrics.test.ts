import { describe, expect, it } from "vitest";
import { estimateManifestCost, summarizeManifest } from "./metrics.ts";

describe("harness metrics", () => {
  it("estimates cost and summarizes latency, never silent zero", () => {
    const manifest = estimateManifestCost([
      { turnIndex: 1, speaker: "candidate", text: "", startMs: 0, endMs: 60000 },
      {
        turnIndex: 1,
        speaker: "prospect",
        text: "x".repeat(200),
        startMs: 60000,
        endMs: 65000,
        latency: { speechEndToFirstAudioMs: 700 },
      },
      {
        turnIndex: 2,
        speaker: "prospect",
        text: "Final.",
        startMs: 65000,
        endMs: 68000,
        interrupted: true,
        latency: { speechEndToFirstAudioMs: 1100 },
      },
    ]);
    const summary = summarizeManifest(manifest);
    expect(summary.estimatedCostUsd).toBeGreaterThan(0);
    expect(summary.latencyP50Ms).toBe(1100);
    expect(summary.interruptions).toBe(1);
    expect(summary.recordingComplete).toBe(true);
  });
});
