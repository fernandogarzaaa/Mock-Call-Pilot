import { describe, expect, it } from "vitest";
import { GeminiLive, type LiveConnect, wav24k } from "./live.ts";

function fake(reply: (callbacks: Parameters<LiveConnect>[0]["callbacks"]) => void): LiveConnect {
  return async (params) => {
    queueMicrotask(() => reply(params.callbacks));
    return { sendClientContent() {}, sendRealtimeInput() {}, close() {} };
  };
}

describe("GeminiLive", () => {
  it("collects structured text", async () => {
    const live = new GeminiLive(
      { project: "mock-call-pilot" },
      fake((cb) =>
        cb.onmessage({
          serverContent: {
            modelTurn: { parts: [{ text: '{"ok":true}' }] },
            turnComplete: true,
          },
        }),
      ),
    );
    await expect(live.askJson("s", "m", { type: "object" }, 1000)).resolves.toBe('{"ok":true}');
  });

  it("collects input transcription and spoken audio", async () => {
    const pcm = Buffer.from([1, 0, 2, 0]).toString("base64");
    const live = new GeminiLive(
      { project: "mock-call-pilot" },
      fake((cb) =>
        cb.onmessage({
          serverContent: {
            inputTranscription: { text: "hello " },
            outputTranscription: { text: "Okay" },
            modelTurn: { parts: [{ inlineData: { data: pcm } }] },
            turnComplete: true,
          },
        }),
      ),
    );
    await expect(live.transcribePcm(new Uint8Array([0, 0]))).resolves.toBe("hello");
    const wav = await live.speak("Hello");
    expect(Buffer.from(wav.subarray(0, 4)).toString()).toBe("RIFF");
    expect(wav.byteLength).toBe(48);
  });

  it("wraps 24k pcm", () => {
    expect(wav24k(new Uint8Array(4)).byteLength).toBe(48);
  });
});
