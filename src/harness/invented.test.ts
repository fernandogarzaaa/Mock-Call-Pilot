import { describe, expect, it } from "vitest";
import type { InterviewDefinition } from "../interviewer/definition.ts";
import { loadCalls, SYNTHETIC_CALLS } from "./calls.fixture.ts";
import { figuresIn, invents, unknownNames } from "./invented.ts";

const cafe = loadCalls(SYNTHETIC_CALLS).definitions.get("test-cafe-sdr") as InterviewDefinition;
const heard =
  "Hi, this is Ada with Bluebell Laundry. We fold the aprons and drop them at the back door.";

describe("counts and amounts", () => {
  it.each([
    ["we see fifty kayaks a month", ["50"]],
    ["twenty-five of them", ["25"]],
    ["twenty five of them", ["25"]],
    ["a couple hundred", ["couple hundred"]],
    ["a couple of hundred", ["couple hundred"]],
    ["a few thousand", ["few thousand"]],
    ["twelve hundred", ["1200"]],
    ["one thousand two hundred", ["1200"]],
    ["1,200", ["1200"]],
    ["a hundred and fifty", ["150"]],
    ["three hundred thousand", ["300000"]],
    ["two dozen", ["24"]],
    ["dozens, maybe hundreds", ["dozens", "hundreds"]],
    ["5k, or five grand", ["5000", "5000"]],
    ["$3.50 is 3.5 dollars", ["dollar", "3.5", "3.5", "dollar"]],
    ["one percent", ["1", "percent"]],
    ["our twentieth year", ["twentieth"]],
    ["four, maybe five", ["4", "5"]],
    ["That's a new one on me, just one of those things", []],
    ["a couple of people, a few of us", []],
    ["That's a grand idea", []],
    ["Often. Someone weighed it. The first one, the second one.", []],
  ])("reads %s", (text, figures) => {
    expect(figuresIn(text)).toEqual(figures);
  });
});

describe("a generated reaction", () => {
  it.each([
    "We see fifty kayaks a month.",
    "Fifty a week, easy.",
    "Okay, we've got a couple hundred of those.",
    "That's about twelve hundred a year.",
    "We're down to nineteen now.",
    "One person handles that.",
    "We've got one part-time guy on it.",
  ])("may not invent a count: %s", (text) => {
    expect(invents(cafe, text, heard)).toBe(true);
  });

  it.each([
    "Maria handles that.",
    "Okay. Maria handles that.",
    "Okay, Maria handles that.",
    "Right... Maria would know.",
    '"Maria would know."',
    "Maria's the one who does that.",
    "José handles that.",
    "O'Brien handles that.",
    "DeShawn handles that.",
    "Don handles that.",
    "Bill handles that.",
    "Bill's the one who handles washing.",
    "Okay. Bill's our laundry man.",
    "Will would know.",
    "Mark Dunn does that.",
    "I leave that to Grace.",
    "You'd want Maria for that.",
  ])("may not invent a name: %s", (text) => {
    expect(invents(cafe, text, heard)).toBe(true);
  });

  it.each([
    "Okay.",
    "Alright.",
    "Hmm, okay. That's one way to do it.",
    "Fair enough. I hear you.",
    "Don't know about that.",
    "Haven't thought about it.",
    "Will do.",
    "Mark my words, somebody has to fold them.",
    "Bill's too high already.",
    "One second.",
    "Windy, mostly.",
    "Laminated, if you can believe it.",
    "The bill's the problem. I will look at it.",
    "That's the one person I'd ask.",
    "No one person decides that.",
    "One of us, anyway. That one's new.",
    "Folding them too, huh.",
    "Aprons, right. Those pile up.",
    "Ada, right?",
    "Okay Ada, the back door, I heard you.",
    "Bluebell, was it?",
    "Never thought of it that way.",
    "Sounds like a lot of moving parts.",
    "Yeah, hard to say. Some days are like that.",
    "Interesting. Nobody ever said that before.",
    "Who does the folding?",
  ])("still passes when it is ordinary: %s", (text) => {
    expect(invents(cafe, text, `${heard} Folding is on us.`)).toBe(false);
  });
});

describe("what the script itself says", () => {
  const scripted: InterviewDefinition = {
    ...cafe,
    interviewer: { ...cafe.interviewer, objective: "You run the shop with Odette Bill Marsh." },
    harness: {
      ...(cafe.harness as NonNullable<InterviewDefinition["harness"]>),
      facts: [
        { id: "loads", keywords: ["loads"], line: "Maybe a few hundred, or 40 on a bad day." },
      ],
    },
  };

  it("may be said again, in digits or in words", () => {
    for (const text of ["A few hundred, I guess.", "Forty on a bad day.", "Odette would know."]) {
      expect(invents(scripted, text, ""), text).toBe(false);
      expect(invents(cafe, text, ""), text).toBe(true);
    }
  });

  it("does not cover a different count or half of a longer number", () => {
    for (const text of ["A couple hundred.", "Four of them.", "Four hundred."]) {
      expect(invents(scripted, text, ""), text).toBe(true);
    }
  });

  it("does not turn part of a product name into a person", () => {
    expect(unknownNames("Bill handles that.", "We use Quick Bill Pay.")).toEqual(["Bill"]);
    expect(unknownNames("Quick Bill Pay handles that.", "We use Quick Bill Pay.")).toEqual([]);
    expect(unknownNames("Bill handles that.", "Hi, this is Bill.")).toEqual([]);
  });
});
