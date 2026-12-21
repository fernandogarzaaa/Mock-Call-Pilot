import { describe, expect, it } from "vitest";
import { MAX_SPEECH_CHUNK_CHARS, splitSpeechText } from "./chunk.ts";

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
