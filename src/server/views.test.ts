import { describe, expect, it } from "vitest";
import type { ScoreCard } from "../interviewer/score.ts";
import type { SessionState } from "../types/index.ts";
import { recordingPage, scoreCardView } from "./views.ts";

describe("recordingPage approved reply", () => {
  it("never renders a placeholder callerReply from a stored recording", async () => {
    const state: SessionState = {
      id: "abc",
      name: "Gabriel",
      stage: "d4_schedule",
      usedObjections: ["obj.havetelematics"],
      startedAt: "2026-12-10T01:53:00Z",
      endReason: "booked",
      turns: [
        {
          index: 0,
          clientMs: 1,
          candidateText: "pitch",
          prospect: {
            lineId: "obj.havetelematics",
            text: "We've already got GPS on our trucks.",
            callerReply: "PLACEHOLDER obj.havetelematics.reply: not client-approved",
          },
        },
      ],
    };
    const html = await recordingPage(state, false);
    expect(html).not.toContain("PLACEHOLDER");
    expect(html).not.toContain("Approved reply");
    expect(html).toContain("already got GPS");
  });
});

describe("the meeting on a scorecard", () => {
  const card: ScoreCard = {
    status: "scored",
    definitionId: "acme",
    overallScore: 7.7,
    recommendation: "hold",
    heldFor: "no_meeting",
    competencies: [],
    strengths: [],
    gaps: [],
    coverage: 1,
    summary: "Fine.",
    meeting: {
      booked: false,
      when: null,
      prospectWords: ["Not this month."],
      candidateWords: [],
      reason: "The prospect turned the time down.",
      from: "call",
      recordDiffers: true,
    },
  };

  it("tells an admin, and nobody else, which model scored it", () => {
    const scored = { ...card, scoredBy: "model-a" };
    expect(String(scoreCardView(scored, true))).toContain("Scored by model-a.");
    expect(String(scoreCardView(scored))).not.toContain("model-a");
    expect(String(scoreCardView(card, true))).not.toContain("Scored by");
  });

  it("says why a high score is held, with the prospect's words", () => {
    const shown = String(scoreCardView(card));
    expect(shown).toContain("Held because no meeting was booked");
    expect(shown).toContain("The score alone would say advance");
    expect(shown).toContain("Prospect: Not this month.");
    expect(shown).toContain("say the opposite, so listen before deciding");
  });

  it("says when nobody read it from the call", () => {
    const { heldFor: _heldFor, ...rest } = card;
    const meeting = { ...card.meeting, booked: true, when: "Tuesday at 10", from: "record" };
    const shown = String(scoreCardView({ ...rest, meeting } as ScoreCard));
    expect(shown).toContain("Meeting booked: Tuesday at 10");
    expect(shown).toContain("app's own notes of the call, not from a reading");
    expect(shown).not.toContain("Held because");
    expect(String(scoreCardView({ ...rest, meeting: null }))).toContain("could not tell");
  });
});
