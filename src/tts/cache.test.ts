import { describe, expect, it } from "vitest";
import type { Synthesizer } from "../types/index.ts";
import { CachedSynthesizer } from "./cache.ts";

describe("CachedSynthesizer", () => {
  it("synthesizes a repeated line once per voice", async () => {
    let calls = 0;
    const inner: Synthesizer = {
      async synthesize(text, voice) {
        calls++;
        return { audio: new TextEncoder().encode(`${voice}:${text}`), mime: "audio/wav" };
      },
    };
    const cached = new CachedSynthesizer(inner);
    const a = await cached.synthesize("Hello?", "male");
    const b = await cached.synthesize("Hello?", "male");
    const c = await cached.synthesize("Hello?", "female");
    expect(calls).toBe(2);
    expect(b).toEqual(a);
    expect(c.audio).not.toEqual(a.audio);
  });

  it("never caches a failure", async () => {
    let calls = 0;
    const inner: Synthesizer = {
      async synthesize() {
        calls++;
        if (calls === 1) throw new Error("429");
        return { audio: new Uint8Array([1]), mime: "audio/wav" };
      },
    };
    const cached = new CachedSynthesizer(inner);
    await expect(cached.synthesize("Hello?")).rejects.toThrow("429");
    await expect(cached.synthesize("Hello?")).resolves.toBeDefined();
    expect(calls).toBe(2);
  });
});
