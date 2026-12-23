import { describe, expect, it } from "vitest";
import {
  integritySignal,
  opportunitySummary,
  personaGuidance,
  validateFeedback,
} from "./patterns.ts";

describe("foloup adapted patterns", () => {
  it("persona guidance bounded and subordinate to gate", () => {
    const text = personaGuidance({ empathy: 99, exploration: -1, rapport: 5, speed: 5 });
    expect(text).toContain("empathy 10/10");
    expect(text).toContain("never overrides");
  });
  it("opportunity states not asked vs not answered", () => {
    expect(opportunitySummary(["a", "b", "c"], ["a", "b"], ["a"])).toEqual([
      { topic: "a", state: "answered" },
      { topic: "b", state: "not_answered" },
      { topic: "c", state: "not_asked" },
    ]);
  });
  it("tab switch signal proportionate", () => {
    expect(integritySignal(1).flagForReview).toBe(false);
    expect(integritySignal(5).flagForReview).toBe(true);
    expect(integritySignal(5).note).toContain("Never sole basis");
  });
  it("feedback validated and capped", () => {
    expect(
      validateFeedback({ sessionId: "s", satisfaction: 5, comment: "x".repeat(600) })?.comment,
    ).toHaveLength(500);
    expect(validateFeedback({ sessionId: "s", satisfaction: 9 })).toBeNull();
  });
});
