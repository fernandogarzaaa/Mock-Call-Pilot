import { describe, expect, it } from "vitest";
import { MAX_SPEECH_CHUNK_CHARS, speechChunks, splitSpeechText } from "./chunk.ts";

describe("splitSpeechText", () => {
  it("returns short lines untouched and empty text as no chunks", () => {
    expect(splitSpeechText("Hello?")).toEqual(["Hello?"]);
    expect(splitSpeechText("   ")).toEqual([]);
    expect(splitSpeechText("x".repeat(200))).toEqual(["x".repeat(200)]);
  });

  it("splits a Gary-style opening greeting plus first beat at the sentence boundary", () => {
    const opening =
      "Hi, thanks for calling the city offices, this is the front desk and I only have a moment between meetings this morning. " +
      "Before we go any further, can you tell me in about thirty seconds what this is about and why you are calling our city specifically today?";
    const chunks = splitSpeechText(opening);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(MAX_SPEECH_CHUNK_CHARS);
    expect(chunks.join(" ")).toBe(opening);
  });

  it("packs short sentences into one chunk when they fit", () => {
    const text = `${"One short sentence. ".repeat(5)}${"Another one here. ".repeat(5)}`.trim();
    const chunks = splitSpeechText(text);
    expect(chunks.join(" ")).toBe(text.replace(/\s+/g, " "));
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(200);
  });

  it("splits a long sentence at clause marks without dropping words", () => {
    const text = `We already use Xpress Bill Pay for online payments, ${"and residents seem happy with it, ".repeat(8)}so I am not sure what else we would need from a new vendor right now.`;
    const chunks = splitSpeechText(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(200);
    expect(chunks.join(" ").replace(/\s+/g, " ")).toBe(text.replace(/\s+/g, " "));
  });

  it("hard-cuts a single word longer than the cap", () => {
    const chunks = splitSpeechText("x".repeat(450));
    expect(chunks.map((c) => c.length)).toEqual([200, 200, 50]);
  });
});

describe("speechChunks", () => {
  const scripted = [
    "We wash everything here, in the back.",
    "The rush just ended, so you caught a lull. Go ahead.",
    "Go on then, come and measure.",
    "Fine by me.",
    "Mm-hm.",
    `${"We have been here a very long time and ".repeat(6)}that is that.`,
  ];
  const [wash, rush, agree, fine, , long] = scripted as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const cases: [string, string, string[]][] = [
    ["a scripted line on its own", rush, [rush]],
    [
      "a scripted line after a reaction",
      `So only the greasy ones leave the building. ${wash}`,
      ["So only the greasy ones leave the building.", wash],
    ],
    ["a short word before a scripted line", `Okay. ${wash}`, [`Okay. ${wash}`]],
    ["two scripted lines", `${agree} ${fine}`, [agree, fine]],
    [
      "words after a scripted line",
      `${agree} Thursday at 10, I'll chalk it on the wall.`,
      [agree, "Thursday at 10, I'll chalk it on the wall."],
    ],
    [
      "a short scripted line before other words",
      `${fine} And who else is coming along?`,
      [`${fine} And who else is coming along?`],
    ],
    ["a one-word scripted line", `Mm-hm. ${wash}`, [`Mm-hm. ${wash}`]],
    ["nothing", "  ", []],
  ];
  it.each(cases)("keeps %s in the right pieces", (_name, text, want) => {
    expect(speechChunks(text, scripted)).toEqual(want);
  });

  it("splits as before when nothing in the reply is scripted, and keeps every word", () => {
    const texts = [
      "Okay. Go ahead.",
      "That one is news to me, honestly. Who told you that? I would want to know.",
      `${"The street is narrow and the van is wide, ".repeat(8)}so no.`,
    ];
    for (const text of texts) {
      expect(speechChunks(text, scripted)).toEqual(splitSpeechText(text, undefined, true));
    }
    for (const chunk of speechChunks(`${wash} ${long}`, scripted)) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_SPEECH_CHUNK_CHARS);
    }
    expect(speechChunks(`${wash} ${long}`, scripted).join(" ")).toBe(`${wash} ${long}`);
  });
});
