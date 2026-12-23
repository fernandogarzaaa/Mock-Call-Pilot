import { describe, expect, it } from "vitest";
import { briefGivesTime, briefGivesZone, namesOtherTime, namesOtherZone } from "./briefTimes.ts";
import type { IngestInput } from "./generate.ts";
import { draftMockCall } from "./mockCallDraft.ts";

const TIMES = "Offer Tuesday at 10 or Thursday at 2 PM.";

describe("a meeting time the brief gives", () => {
  it.each([
    ["Tuesday", "10 AM", TIMES],
    ["Thursday", "2 PM", TIMES],
    ["Thursday", "2 PM", "Tuesday at 10 or Thursday at 2."],
    ["Tuesday, December 8", "10 AM", "Times: Tuesday, December 8 at 10 AM"],
    ["Tuesday, December 8", "10 AM", "Dec 8 at 10am"],
    ["Thursday", "2 PM", "Tues 10am / Thurs 2pm"],
    ["Thursday", "10 AM", "Tuesdays and Thursdays at 10 a.m."],
    ["Tuesday", "10 AM", "They can do 10 AM Tuesday or 2 PM Thursday"],
  ])("knows %s at %s from: %s", (day, time, brief) => {
    expect(briefGivesTime(day, time, brief)).toBe(true);
  });

  it.each([
    ["Tuesday", "10 AM", "A twenty minute kiln check."],
    ["Tuesday", "2 PM", TIMES],
    ["Tuesday", "10 PM", TIMES],
    ["Thursday", "2 AM", "Tuesday at 10 or Thursday at 2."],
    ["Tuesday, December 8", "10 AM", "Tuesday at 10 AM"],
    ["Thursday, December 8", "10 AM", "Tuesday, December 8 at 10 AM"],
    ["Friday", "9 AM", "Fri 2:30 pm\nMon 9 am"],
    ["Tuesday", "10 AM", "Not Tuesday at 10 AM."],
  ])("does not take %s at %s from: %s", (day, time, brief) => {
    expect(briefGivesTime(day, time, brief)).toBe(false);
  });

  it("checks a spoken line the same way", () => {
    for (const line of [
      "When were you thinking?",
      "Tuesday at 10 or Thursday at 2?",
      "{when} works.",
    ]) {
      expect(namesOtherTime(line, TIMES), line).toBe(false);
    }
    for (const line of ["I've got Friday at 9.", "How about 4 PM?"]) {
      expect(namesOtherTime(line, TIMES), line).toBe(true);
    }
  });

  it("tells a time zone from an ordinary word", () => {
    const brief = "Marlow repairs kilns. Offer Thursday at 10.";
    for (const line of ["10 AM EST works.", "At 10 AM ET.", "I'm on CST.", "Make it Central."]) {
      expect(namesOtherZone(line, brief), line).toBe(true);
    }
    for (const line of [
      "We've got a central office for that.",
      "Our shop is in Mt. Laurel.",
      "I'm over on Pacific Avenue.",
    ]) {
      expect(namesOtherZone(line, brief), line).toBe(false);
    }
    expect(namesOtherZone("10 AM EST works.", "Thursday at 10 ET")).toBe(false);
  });

  it("hears a time zone however it is typed", () => {
    const brief = "Marlow repairs kilns. Offer Thursday at 10.";
    for (const line of [
      "10 AM est works.",
      "At 10 am et.",
      "10 AM EASTERN works.",
      "Say 2 pm Pst.",
      "I'm on cst.",
      "Make it CENTRAL.",
    ]) {
      expect(namesOtherZone(line, brief), line).toBe(true);
    }
    for (const line of [
      "We've been here since, est. 1998.",
      "On Thursday, Mt. Laurel is busy.",
      "We've got a CENTRAL office for that.",
    ]) {
      expect(namesOtherZone(line, brief), line).toBe(false);
    }
    for (const given of ["Thursday at 10 am est", "thursday at 10 et", "10 AM EASTERN"]) {
      expect(namesOtherZone("10 AM EST works.", given), given).toBe(false);
      expect(briefGivesZone("Eastern", given), given).toBe(true);
    }
    expect(briefGivesZone("est", "10 AM Eastern")).toBe(true);
    expect(briefGivesZone("Eastern", "Marlow, est. 1998")).toBe(false);
  });

  it("takes a time zone only from the brief", () => {
    expect(briefGivesZone("Eastern", "10 AM EST")).toBe(true);
    expect(briefGivesZone("Eastern", "10 AM")).toBe(false);
    expect(briefGivesZone("Mountain", "a studio in Mt Laurel, mt view")).toBe(false);
  });
});

const answer = (close: object) => ({
  opening: "Hello?",
  maxCallMinutes: 12,
  interviewer: { name: "Ines", tone: "dry", objective: "A studio owner." },
  candidate: {
    title: "Practice call",
    instructions: "Call the studio and ask for a kiln check.",
    clientDetails: "Marlow repairs kilns.",
    recordingNotice: "This call is recorded, transcribed and shared with the hiring team.",
  },
  competencies: ["opening", "objections", "ask"].map((stage) => ({
    id: stage,
    label: stage,
    stage,
    weight: 1 / 3,
    anchors: { poor: "a", mixed: "b", good: "c", excellent: "d" },
  })),
  harness: {
    meeting: "the kiln check",
    company: ["marlow"],
    product: ["kiln"],
    onTopicWords: ["kiln", "glaze"],
    intro: "What's this about?",
    pickup: { casual: "Yes?", formal: "This is Ines." },
    objections: [
      {
        topic: "works-fine",
        label: "the kiln working fine",
        line: "Our kiln works fine.",
        again: ["It fires okay.", "Nothing is broken.", "It still gets hot."],
        keywords: ["kiln"],
        need: "required",
        after: "pitch",
        goodAnswer: "Small faults show late.",
        answeredBy: ["crack", "element"],
      },
    ],
    noQuestions: "No.",
    close: {
      agree: "Okay then.",
      pick: "{when} works.",
      final: "See you {day}.",
      goodbye: "Bye.",
      invite: { confirm: "It's here.", noted: "Fine.", needsAsk: false },
      ...close,
    },
  },
});
const close = {
  askTimes: ["Tuesday at 10 works, or what else?"],
  times: [{ day: "Tuesday", time: "10 AM" }],
  zone: "Eastern",
  otherTime: ["I only have Friday at 3.", "Not then."],
};
const draft = (material: string) =>
  draftMockCall(
    {
      id: "marlow-sdr",
      clientSlug: "marlow",
      clientName: "Marlow",
      role: "SDR",
      mode: "mock-call",
      material,
    } as IngestInput,
    answer(close),
  );

describe("the close of a generated mock call", () => {
  it("leaves out times and a zone the brief never gave, and asks about them", () => {
    const { definition, openQuestions } = draft("Marlow repairs kilns. Ask for a kiln check.");
    const made = definition?.harness?.close;
    expect(made?.times).toBeUndefined();
    expect(made?.zone).toBeUndefined();
    expect(made?.askTimes).toEqual(["When were you thinking?"]);
    expect(made?.otherTime).toEqual(["Not then."]);
    for (const left of ["Tuesday at 10 AM", "Eastern time", "Tuesday at 10 works", "Friday at 3"]) {
      expect(openQuestions.join("\n")).toContain(left);
    }
  });

  it("leaves out figure replies naming a time or zone abbreviation the brief never gave", () => {
    const raw = answer(close) as { harness: Record<string, unknown> };
    raw.harness.figures = {
      approved: [],
      lines: ["That number sounds high.", "Call me Friday at 3 EST.", "Try 10 AM CST."],
    };
    const { definition } = draftMockCall(
      {
        id: "marlow-sdr",
        clientSlug: "marlow",
        clientName: "Marlow",
        role: "SDR",
        mode: "mock-call",
        material: "Marlow repairs kilns. Offer Tuesday at 10 Eastern.",
      } as IngestInput,
      raw,
    );
    expect(definition?.harness?.figures?.lines).toEqual(["That number sounds high."]);
  });

  it("keeps the times and the zone the brief gives", () => {
    const { definition } = draft("Marlow repairs kilns. Offer Tuesday at 10 Eastern.");
    const made = definition?.harness?.close;
    expect(made?.times).toEqual(close.times);
    expect(made?.zone).toBe("Eastern");
    expect(made?.askTimes).toEqual(close.askTimes);
  });
});
