import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { parseDefinition } from "../interviewer/definition.ts";
import { fixtureScript } from "../script/fixture.ts";
import { CachedSynthesizer } from "./cache.ts";
import { splitSpeechText } from "./chunk.ts";
import { warmLines, warmVoice } from "./warm.ts";

const raw = JSON.parse(
  readFileSync(new URL("../../config/definitions/demo-va.json", import.meta.url), "utf8"),
);
const client = parseDefinition("acme-va", {
  ...raw,
  demo: false,
  opening: "Hi, thanks for joining us today. I have a few questions.",
});

describe("warming the voice cache", () => {
  it("prepares openings and goodbyes in the same pieces the call will ask for", () => {
    const lines = warmLines(fixtureScript, [client], "pilot,acme-va");
    const opening = `${client.opening} ${client.questions[0]?.text}`;
    expect(lines).toEqual(expect.arrayContaining(splitSpeechText(opening, undefined, true)));
    expect(lines).toEqual(expect.arrayContaining(splitSpeechText(client.closing, undefined, true)));
    expect(lines).toContain("FIXTURE d4.seeinvite");
    expect(lines).toContain("FIXTURE fallback");
    expect(new Set(lines).size).toBe(lines.length);
  });

  it("makes the first real request instant, and shares one that is still running", async () => {
    let release = () => {};
    const synthesize = vi.fn(
      () =>
        new Promise<{ audio: Uint8Array; mime: string }>((resolve) => {
          release = () => resolve({ audio: new Uint8Array([1]), mime: "audio/mpeg" });
        }),
    );
    const cached = new CachedSynthesizer({ synthesize });
    const both = [cached.synthesize("Hello?"), cached.synthesize("Hello?")];
    release();
    await Promise.all(both);
    await cached.synthesize("Hello?");
    expect(synthesize).toHaveBeenCalledTimes(1);
  });

  it("stops asking a provider that keeps refusing", async () => {
    const synthesize = vi.fn(async () => {
      throw new Error("429");
    });
    expect(await warmVoice({ synthesize }, ["a", "b", "c", "d", "e"])).toBe(0);
    expect(synthesize).toHaveBeenCalledTimes(3);
  });
});
