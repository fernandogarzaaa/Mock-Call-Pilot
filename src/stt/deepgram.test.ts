import { afterEach, describe, expect, it, vi } from "vitest";
import { TranscribeError } from "../types/index.ts";
import { DeepgramTranscriber, FallbackTranscriber } from "./deepgram.ts";

afterEach(() => vi.restoreAllMocks());

describe("DeepgramTranscriber", () => {
  it("posts the clip and returns the transcript", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        results: { channels: [{ alternatives: [{ transcript: " Hi, this is Fernando. " }] }] },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const text = await new DeepgramTranscriber("key-123").transcribe(
      new Uint8Array([1, 2]),
      "audio/webm;codecs=opus",
    );
    expect(text).toBe("Hi, this is Fernando.");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("model=nova-3");
    expect((init.headers as Record<string, string>)["content-type"]).toBe("audio/webm");
  });

  it("names the vendor status on failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 401 })),
    );
    const err = await new DeepgramTranscriber("key-123")
      .transcribe(new Uint8Array([1]), "audio/webm")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TranscribeError);
    expect((err as TranscribeError).detail).toContain("Deepgram answered 401");
    expect((err as TranscribeError).detail).not.toContain("key-123");
  });
});

describe("FallbackTranscriber", () => {
  it("falls back on vendor error, never on silence", async () => {
    const fallback = { transcribe: vi.fn(async () => "heard by fallback") };
    const failing = {
      transcribe: vi.fn(async () => {
        throw new TranscribeError("stt_error", "Deepgram answered 429");
      }),
    };
    const chain = new FallbackTranscriber(failing, fallback, "deepgram", "groq");
    expect(await chain.transcribe(new Uint8Array([1]), "audio/webm")).toBe("heard by fallback");

    const silent = { transcribe: vi.fn(async () => "") };
    const quiet = new FallbackTranscriber(silent, fallback, "deepgram", "groq");
    expect(await quiet.transcribe(new Uint8Array([1]), "audio/webm")).toBe("");
    expect(fallback.transcribe).toHaveBeenCalledTimes(1);
  });
});
