import { afterEach, describe, expect, it, vi } from "vitest";
import { DeepgramSynthesizer } from "./deepgram.ts";

afterEach(() => vi.unstubAllGlobals());

describe("DeepgramSynthesizer", () => {
  it("posts text with model per voice and returns mp3", async () => {
    const fetchStub = vi.fn(
      async (_url: string) => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchStub);
    const synth = new DeepgramSynthesizer("dg-test");
    const male = await synth.synthesize("Hello?", "male");
    expect(male.mime).toBe("audio/mpeg");
    expect(String(fetchStub.mock.calls[0]?.[0])).toContain("aura-2-orpheus-en");
    await synth.synthesize("Hello?", "female");
    expect(String(fetchStub.mock.calls[1]?.[0])).toContain("aura-2-thalia-en");
  });
  it("reports upstream status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 429 })),
    );
    await expect(new DeepgramSynthesizer("dg-test").synthesize("Hello?")).rejects.toMatchObject({
      detail: expect.stringContaining("Deepgram answered 429"),
    });
  });
});
