import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { definitionLines, parseDefinition } from "../interviewer/definition.ts";
import { fixtureScript } from "../script/fixture.ts";
import { CachedSynthesizer } from "./cache.ts";
import { speechChunks } from "./chunk.ts";
import { callLines, warmLines, warmVoice } from "./warm.ts";

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const raw = read("../../config/definitions/demo-va.json");
const client = parseDefinition("acme-va", {
  ...raw,
  demo: false,
  opening: "Hi, thanks for joining us today. I have a few questions.",
});

describe("warming the voice cache", () => {
  it("prepares openings and goodbyes in the same pieces the call will ask for", () => {
    const lines = warmLines(fixtureScript, [client], "pilot,acme-va");
    const opening = `${client.opening} ${client.questions[0]?.text}`;
    const scripted = definitionLines(client);
    expect(lines).toEqual(expect.arrayContaining(speechChunks(opening, scripted)));
    expect(lines).toEqual(expect.arrayContaining(speechChunks(client.closing, scripted)));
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

  it("picks a call's likely lines, each one spoken whole, without the ones that need a day", () => {
    const cafe = parseDefinition("cafe", read("../harness/fixtures/test-cafe-sdr.json"));
    const lines = callLines(cafe);
    expect(lines.slice(0, 5)).toEqual([
      "Uh-huh, and you are?",
      "You've got the counter. Who wants to know?",
      "The rush just ended, so you caught a lull. Go ahead.",
      "We wash everything here, in the back.",
      "We're moving to a bigger place in March.",
    ]);
    expect(lines).toContain("Go on then, come and measure.");
    expect(lines).toContain("Hello? It went quiet.");
    expect(lines).toContain("An old top loader. It came with the building.");
    expect(lines).toContain("Sorry, let me stop you there. I've only got a minute.");
    expect(lines).not.toContain("There's no spare corner back there for bins.");
    expect(lines.some((line) => line.includes("{"))).toBe(false);
    const silence = Array.from({ length: 40 }, (_, i) => `Are you still there, number ${i}?`);
    const wordy = { ...cafe, harness: { ...cafe.harness, silence } } as typeof cafe;
    expect(callLines(wordy)).toHaveLength(40);
  });

  it("warms only the voice that was chosen", async () => {
    const synthesize = vi.fn(async () => ({ audio: new Uint8Array([1]), mime: "audio/mpeg" }));
    expect(await warmVoice({ synthesize }, ["a", "b"], ["female"])).toBe(2);
    expect(synthesize.mock.calls).toEqual([
      ["a", "female"],
      ["b", "female"],
    ]);
  });

  it("stops asking a provider that keeps refusing", async () => {
    const synthesize = vi.fn(async () => {
      throw new Error("429");
    });
    expect(await warmVoice({ synthesize }, ["a", "b", "c", "d", "e"])).toBe(0);
    expect(synthesize).toHaveBeenCalledTimes(3);
  });
});
