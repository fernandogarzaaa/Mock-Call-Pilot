import { describe, expect, it } from "vitest";
import { quoteFinder } from "./quotes.ts";

const SAID = [
  "Don't worry, we keep the 20-minute slot open. You choose the day.",
  "It's one slim bag, and it hangs on a hook",
  "Nothing changes in the back.",
];
const find = quoteFinder(SAID);

describe("finding a quote in what the candidate said", () => {
  it("keeps a verbatim quote as it is", () => {
    expect(find("one slim bag, and it hangs")).toEqual(["one slim bag, and it hangs"]);
  });

  it.each([
    ["a curly apostrophe", "Don\u2019t worry, we keep", "Don't worry, we keep"],
    ["another first letter", "it's one slim bag", "It's one slim bag"],
    ["an added full stop", "it hangs on a hook!", "it hangs on a hook"],
    ["quote marks", '"one slim bag"', "one slim bag"],
    ["a dropped comma", "one slim bag and it hangs", "one slim bag, and it hangs"],
    ["a lost hyphen", "the 20 minute slot", "the 20-minute slot"],
    ["the speaker's label", "Candidate: Nothing changes", "Nothing changes"],
  ])("allows %s and returns the words as spoken", (_what, quote, spoken) => {
    expect(find(quote)).toEqual([spoken]);
  });

  it("keeps signs around the words when they were there", () => {
    expect(quoteFinder(["It costs $20."])("$20.")).toEqual(["$20."]);
  });

  it("reads three dots as a gap between two quotes", () => {
    expect(find("we keep the 20-minute slot ... you choose the day")).toEqual([
      "we keep the 20-minute slot",
      "You choose the day",
    ]);
  });

  it.each([
    "it hangs on a hook. Nothing changes",
    "it hangs on a hook\nNothing changes in the back.",
    "we keep the 20-minute slot ... it hangs on a hook",
    "you choose the day ... we keep the 20-minute slot",
  ])("never joins words from two answers, or in another order: %s", (quote) => {
    expect(find(quote)).toEqual([]);
  });

  it.each([
    "we never said this",
    "one slim bag that hangs",
    "one slim bag ... and a free oven",
    "hang on a hoo",
    "",
    "...",
    7,
  ])("refuses %s", (quote) => {
    expect(find(quote)).toEqual([]);
  });
});
