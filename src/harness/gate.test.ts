import { describe, expect, it } from "vitest";
import {
  checkReply,
  completionGate,
  GARY_PROFILE,
  harnessEnabled,
  JOHAN_PROFILE,
  parseManifest,
  profileForDefinition,
} from "./gate.ts";

describe("voice harness gate", () => {
  it("profiles Johan and Gary", () => {
    expect(profileForDefinition(undefined)?.id).toBe("johan");
    expect(profileForDefinition("gary-stringham-outreach-and-appointment-setter-sdr")?.id).toBe(
      "gary",
    );
    expect(JOHAN_PROFILE.requiredObjections).toEqual([
      "busy",
      "already_have_gps",
      "send_information",
      "need_to_think",
    ]);
    expect(GARY_PROFILE.requiredObjections).toContain("xpress_bill_pay");
    expect(GARY_PROFILE.requiredObjections).toContain("older_residents");
  });

  it("blocks early agreement both, allows after gate opens", () => {
    expect(
      checkReply(JOHAN_PROFILE, "That works, book the meeting.", { canClose: false }).allowed,
    ).toBe(false);
    expect(
      checkReply(GARY_PROFILE, "I agree to 20 minutes.", { canClose: false }).violations,
    ).toContain("early_agreement");
    expect(checkReply(GARY_PROFILE, "I agree to 20 minutes.", { canClose: true }).allowed).toBe(
      true,
    );
  });

  it("Gary guardrails: figures, coaching, long replies", () => {
    expect(
      checkReply(GARY_PROFILE, "We send 5000 bills a month.", { canClose: false }).violations,
    ).toContain("invented_figure");
    expect(
      checkReply(GARY_PROFILE, "You should try saying that differently.", { canClose: false })
        .violations,
    ).toContain("coaching");
    expect(
      checkReply(GARY_PROFILE, Array(40).fill("word").join(" "), { canClose: false }).violations,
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
