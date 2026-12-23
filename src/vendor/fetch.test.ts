import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GroqTranscriber } from "../stt/groq.ts";
import { DeepgramSynthesizer } from "../tts/deepgram.ts";
import { GroqSynthesizer } from "../tts/groq.ts";
import { retryAfterMs } from "./fetch.ts";

const adapters = {
  "Deepgram voice": () => new DeepgramSynthesizer("k").synthesize("Hello?"),
  "Groq voice": () => new GroqSynthesizer("k", "m", "troy").synthesize("Hello?"),
  "Groq speech-to-text": () =>
    new GroqTranscriber("k", "m").transcribe(new Uint8Array(9), "audio/webm"),
};
const good = () => new Response(JSON.stringify({ text: "hi" }), { status: 200 });
const refused = (after?: string, status = 429) =>
  new Response("{}", { status, headers: after === undefined ? {} : { "retry-after": after } });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function run(call: () => Promise<unknown>, replies: (() => Response)[]) {
  const started = Date.now();
  const times: number[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      times.push(Date.now() - started);
      const reply = replies[Math.min(times.length, replies.length) - 1] as () => Response;
      return reply();
    }),
  );
  const result = call().then(
    () => "ok",
    (error: { detail?: string; kind?: string }) => error.detail ?? error.kind,
  );
  await vi.runAllTimersAsync();
  return { result: await result, times };
}

describe.each(Object.entries(adapters))("%s retries", (_name, call) => {
  it("tries once more after the wait the provider asked for", async () => {
    expect(await run(call, [() => refused("1.5"), good])).toEqual({
      result: "ok",
      times: [0, 1500],
    });
    expect(await run(call, [() => refused("0"), good])).toEqual({ result: "ok", times: [0, 0] });
    expect(await run(call, [() => refused(undefined, 503), good])).toEqual({
      result: "ok",
      times: [0, 300],
    });
  });

  it("tries once more when the connection drops", async () => {
    const drop = () => {
      throw new TypeError("network down");
    };
    expect(await run(call, [drop, good])).toEqual({ result: "ok", times: [0, 300] });
    expect((await run(call, [drop])).times).toHaveLength(2);
  });

  it("does not hang the call on a long wait, retry a bad key or repeat a timeout", async () => {
    const long = await run(call, [() => refused("30")]);
    expect(long.times).toEqual([0]);
    expect(long.result).toContain("answered 429");
    expect((await run(call, [() => refused(undefined, 401)])).times).toEqual([0]);
    const slow = () => {
      throw Object.assign(new Error("slow"), { name: "TimeoutError" });
    };
    expect((await run(call, [slow])).times).toEqual([0]);
    expect((await run(call, [() => refused("0")])).times).toHaveLength(2);
  });
});

it("reads Retry-After as seconds or a date", () => {
  const now = Date.parse("2026-12-23T10:00:00Z");
  expect(retryAfterMs("2", now)).toBe(2000);
  expect(retryAfterMs("Wed, 23 Dec 2026 10:00:05 GMT", now)).toBe(5000);
  expect(retryAfterMs("soon", now)).toBeNull();
  expect(retryAfterMs(null, now)).toBeNull();
});
