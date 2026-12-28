import { describe, expect, it } from "vitest";
import { checkedLine, NOT_SURE } from "./check.ts";
import { KILN_SCRIPT } from "./script.fixture.ts";

const said = (line: string, heard = "") => checkedLine(line, KILN_SCRIPT, heard).text;

describe("what the prospect may say out loud", () => {
  it("keeps facts from the script and from the caller, however they are spoken", () => {
    for (const line of [
      "We don't have the floor space for that.",
      "Tuesday the ninth at two works.",
      "Let me think about that for a second.",
    ]) {
      expect(said(line)).toBe(line);
    }
    expect(said("Thursday at four, you said?", "How about Thursday at 4?")).toContain("four");
  });

  it("drops a figure, a day, a person or an address that nobody gave", () => {
    expect(said("Sure. We seat 85 people.")).toBe("Sure.");
    expect(said("Okay. Ask Bernard about it.")).toBe("Okay.");
    expect(said("Send it to ines@tinlantern.example.")).toBe(NOT_SURE);
    expect(said("Friday the twelfth is free.")).toBe(NOT_SURE);
  });

  it("never reads the script's instructions out", () => {
    expect(
      said("A good answer is that a wheel folds away under a counter. Then my staff question."),
    ).not.toContain("good answer is that a wheel folds");
  });
});
