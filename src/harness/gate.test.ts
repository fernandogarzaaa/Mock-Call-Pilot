import { describe, expect, it } from "vitest";
import {
  checkReply,
  completionGate,
  harnessEnabled,
  JOHAN_PROFILE,
  parseManifest,
} from "./gate.ts";

const STRICT_PROFILE = {
  id: "strict",
  requiredObjections: ["xpress-bill-pay"],
  maxWords: 35,
  strictFigures: true,
};

describe("voice harness gate", () => {
  it("the pilot profile keeps John's four objections", () => {
    expect(JOHAN_PROFILE.requiredObjections).toEqual([
      "busy",
      "already_have_gps",
      "send_information",
      "need_to_think",
    ]);
  });

  it("blocks early agreement both, allows after gate opens", () => {
    expect(
      checkReply(JOHAN_PROFILE, "That works, book the meeting.", { canClose: false }).allowed,
    ).toBe(false);
    expect(
      checkReply(STRICT_PROFILE, "I agree to 20 minutes.", { canClose: false }).violations,
    ).toContain("early_agreement");
    expect(checkReply(STRICT_PROFILE, "I agree to 20 minutes.", { canClose: true }).allowed).toBe(
      true,
    );
  });

  it("Gary guardrails: figures, coaching, long replies", () => {
    expect(
      checkReply(STRICT_PROFILE, "We send 5000 bills a month.", { canClose: false }).violations,
    ).toContain("invented_figure");
    expect(
      checkReply(STRICT_PROFILE, "You should try saying that differently.", { canClose: false })
        .violations,
    ).toContain("coaching");
    expect(
      checkReply(STRICT_PROFILE, Array(40).fill("word").join(" "), { canClose: false }).violations,
    ).toContain("reply_too_long");
  });

  it("flag is per definition and empty is rollback", () => {
    expect(harnessEnabled(undefined, "gary-x")).toBe(false);
    expect(harnessEnabled("", undefined)).toBe(false);
    expect(harnessEnabled("pilot", undefined)).toBe(true);
    expect(
      harnessEnabled(
        "gary-stringham-outreach-and-appointment-setter-sdr",
        "gary-stringham-outreach-and-appointment-setter-sdr",
      ),
    ).toBe(true);
    expect(harnessEnabled("pilot", "gary-stringham-outreach-and-appointment-setter-sdr")).toBe(
      false,
    );
  });

  it("completion gate needs final line, confirmation, both voices", () => {
    const manifest = parseManifest(
      JSON.stringify([
        { turnIndex: 1, speaker: "candidate", text: "Confirmed.", startMs: 1000, endMs: 2000 },
        { turnIndex: 1, speaker: "prospect", text: "Booked.", startMs: 0, endMs: 900 },
      ]),
    );
    expect(
      completionGate({
        finalLinePlayed: true,
        candidateConfirmed: true,
        manifest,
        voiceOutcomes: [{ turnIndex: 1, status: "played", playMs: 900 }],
      }).complete,
    ).toBe(true);
    expect(
      completionGate({ finalLinePlayed: false, candidateConfirmed: true, manifest }).complete,
    ).toBe(false);
    expect(
      completionGate({ finalLinePlayed: true, candidateConfirmed: false, manifest }).reasons,
    ).toContain("candidate_confirmation_missing");
  });
});

describe("verification fixes Dec 23", () => {
  it("fabricated manifest with no voice outcomes is not complete", () => {
    const manifest = parseManifest(
      JSON.stringify([
        { turnIndex: 0, speaker: "prospect", text: "Hello.", startMs: 0, endMs: 1000 },
        { turnIndex: 1, speaker: "prospect", text: "Booked.", startMs: 2000, endMs: 3000 },
        { turnIndex: 2, speaker: "candidate", text: "Confirmed.", startMs: 3100, endMs: 4200 },
      ]),
    );
    const none = completionGate({ finalLinePlayed: true, candidateConfirmed: true, manifest });
    expect(none.complete).toBe(false);
    expect(none.reasons).toContain("prospect_line_missing_outcome");
    const partial = completionGate({
      finalLinePlayed: true,
      candidateConfirmed: true,
      manifest,
      voiceOutcomes: [{ turnIndex: 0, status: "played", playMs: 900 }],
    });
    expect(partial.complete).toBe(false);
    expect(partial.reasons).toContain("prospect_line_missing_outcome");
    const wrongTurn = completionGate({
      finalLinePlayed: true,
      candidateConfirmed: true,
      manifest,
      voiceOutcomes: [
        { turnIndex: 7, status: "played", playMs: 900 },
        { turnIndex: 8, status: "played", playMs: 900 },
      ],
    });
    expect(wrongTurn.complete).toBe(false);
    const covered = completionGate({
      finalLinePlayed: true,
      candidateConfirmed: true,
      manifest,
      voiceOutcomes: [
        { turnIndex: 0, status: "played", playMs: 900 },
        { turnIndex: 1, status: "played", playMs: 900 },
      ],
    });
    expect(covered.complete).toBe(true);
  });
});

describe("a prospect nobody could hear", () => {
  const reasons = (lines: [status: string, playMs?: number][]) =>
    completionGate({
      finalLinePlayed: true,
      candidateConfirmed: false,
      booked: false,
      prospectClosed: false,
      dualTrackPresent: true,
      manifest: parseManifest(
        JSON.stringify(
          lines.flatMap((_, turnIndex) => [
            {
              turnIndex,
              speaker: "prospect",
              text: "A line.",
              startMs: turnIndex * 5000,
              endMs: turnIndex * 5000 + 900,
            },
            {
              turnIndex,
              speaker: "candidate",
              text: "An answer.",
              startMs: turnIndex * 5000 + 1000,
              endMs: turnIndex * 5000 + 3000,
            },
          ]),
        ),
      ),
      voiceOutcomes: lines.map(([status, playMs], turnIndex) => ({
        turnIndex,
        status,
        ...(playMs === undefined ? {} : { playMs }),
      })),
    }).reasons;

  it("is not complete when most lines were cut off within a second", () => {
    expect(
      reasons([
        ["interrupted", 0],
        ["interrupted", 202],
      ]),
    ).toEqual(["prospect_cut_off"]);
    expect(reasons([["played", 500], ["interrupted"], ["interrupted", 999]])).toEqual([
      "prospect_cut_off",
    ]);
  });

  const cut: [string, number] = ["interrupted", 410];
  const heard: [string, number] = ["played", 1500];

  it("allows a candidate who pauses inside each answer, and a burst of noise at the start", () => {
    expect(reasons([heard, cut, cut, heard, cut, cut, heard, cut, cut, heard])).toEqual([]);
    expect(reasons([cut, heard])).toEqual([]);
    expect(reasons([cut, cut, heard])).toEqual([]);
    expect(reasons([cut, cut, cut, heard, heard, heard])).toEqual([]);
  });

  it("still refuses a call where the prospect hardly got a word in", () => {
    for (const lines of [
      [cut],
      [cut, cut],
      [cut, cut, cut, heard, heard],
      [heard, cut, cut, cut, heard, cut, cut, cut],
    ]) {
      expect(reasons(lines)).toEqual(["prospect_cut_off"]);
    }
  });

  it("allows ordinary talking over, and a short line that played to its end", () => {
    expect(
      reasons([
        ["played", 400],
        ["interrupted", 100],
      ]),
    ).toEqual([]);
    expect(
      reasons([
        ["interrupted", 1000],
        ["interrupted", 2500],
      ]),
    ).toEqual([]);
  });
});
