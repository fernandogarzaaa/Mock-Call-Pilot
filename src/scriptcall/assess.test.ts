import { describe, expect, it } from "vitest";
import { CALL_RULES } from "../interviewer/rules.ts";
import { UnavailableScorer } from "../interviewer/score.ts";
import type { CallTurn } from "../types/index.ts";
import { assessMessage, cardFrom, ScriptScorer } from "./assess.ts";
import { KILN, kilnAnswer, scripted } from "./script.fixture.ts";
import { definitionFromScript } from "./setup.ts";

const def = definitionFromScript(KILN, kilnAnswer());
const turn = (index: number, candidateText: string, text: string, more = {}): CallTurn => ({
  index,
  clientMs: index * 9000,
  candidateText,
  prospect: { lineId: null, text },
  ...more,
});
const turns = [
  turn(0, "", "Tin Lantern, Ines here."),
  turn(1, "Hi Ines, it's Ada from Kilnhouse.", "We don't have the floor space for that."),
  turn(2, "It folds under a counter, and you'd earn $900 a week.", "Okay, Tuesday at two."),
];
const goal = (id: string, level = "excellent", quotes = ["It folds under a counter"]) => ({
  id,
  level,
  quotes,
  why: "Shown in the call.",
  sure: true,
});
const answer = (over: Record<string, unknown> = {}) => ({
  outcome: "reached",
  outcome_why: "She took Tuesday at two.",
  invented: [] as string[],
  goals: ["opening", "concerns", "asking", "arranging"].map((id) => goal(id)),
  summary: "Good call.",
  strengths: ["Clear"],
  gaps: [],
  unsure: [],
  ...over,
});

describe("assessing a call from its meaning", () => {
  it("scores each goal on quotes that are really in the transcript", () => {
    const card = cardFrom(def, turns, answer());
    expect(card).toMatchObject({ status: "scored", overallScore: 10, recommendation: "advance" });
    const goals = [goal("opening", "good", ["I love pottery"]), ...answer().goals.slice(1)];
    const doubted = cardFrom(def, turns, answer({ goals }));
    expect(doubted?.competencies[0]).toMatchObject({
      evidence: [],
      notObserved: true,
      unsure: true,
    });
    expect(doubted?.unsure).toEqual(["Opening: no exact words from the candidate back this up."]);
  });

  it("holds a call that reached no meeting, and shows what was made up", () => {
    const madeUp = ["you'd earn $900 a week", "never said this"];
    const none = cardFrom(def, turns, answer({ outcome: "not_reached", invented: madeUp }));
    expect(none).toMatchObject({
      recommendation: "hold",
      heldFor: "no_meeting",
      meeting: { booked: false, reason: "She took Tuesday at two." },
      invented: ["you'd earn $900 a week"],
    });
    const facts = { lines: [], stages: {} as never, meeting: { booked: false, when: null } };
    expect(cardFrom(def, turns, answer(), facts)?.meeting).toMatchObject({
      booked: true,
      recordDiffers: true,
    });
  });

  it("holds a made-up claim only once that rule is switched on", () => {
    const raw = answer({ invented: ["you'd earn $900 a week"] });
    expect(cardFrom(def, turns, raw)?.recommendation).toBe("advance");
    const rules = { ...CALL_RULES, madeUpClaimIsHeld: true };
    expect(cardFrom(def, turns, raw, null, rules)).toMatchObject({
      recommendation: "hold",
      heldFor: "made_up_claim",
    });
  });

  it("refuses an answer that skips a goal, and says who lost the words", async () => {
    expect(cardFrom(def, turns, answer({ goals: [goal("opening")] }))).toBeNull();
    const lost = [...turns, turn(3, "", "Sorry?", { fallbackCause: "stt_error" })];
    expect(assessMessage(lost, null)).toContain("our system lost what they said");
    const { ai } = scripted({ assess: () => ({}) });
    const card = await new ScriptScorer(ai, new UnavailableScorer()).score(def, turns);
    expect(card).toMatchObject({ status: "unavailable", retryable: true });
  });
});
