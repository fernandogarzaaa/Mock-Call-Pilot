import { describe, expect, it } from "vitest";
import { LINE_GAP_MS, LineWatch } from "./line.ts";

const listening = (from = 0, to = 20_000) => {
  const line = new LineWatch();
  for (let at = from; at <= to; at += 2000) line.heard("ada", at);
  return line;
};

describe("what the server notices about a call's line", () => {
  it("sees no drop while the page keeps checking in", () => {
    expect(listening().dropped("ada", 21_000)).toEqual({ seen: false, quietMs: 2000 });
  });

  it("sees a silence, also when the line came back before the end", () => {
    expect(listening().dropped("ada", 50_000)).toEqual({ seen: true, quietMs: 30_000 });
    const back = listening();
    back.heard("ada", 40_000);
    back.heard("ada", 42_000);
    expect(back.dropped("ada", 43_000)).toEqual({ seen: true, quietMs: 20_000 });
  });

  it("forgets a silence once the next answer gets through", () => {
    const line = listening();
    line.incoming("ada", 40_000)(200, 41_000);
    line.answered("ada");
    expect(line.dropped("ada", 42_000).seen).toBe(false);
  });

  it("sees an answer that stalled on its way in, or that our side failed to take", () => {
    const waiting = listening();
    waiting.incoming("ada", 20_000);
    for (let at = 22_000; at <= 30_000; at += 2000) waiting.heard("ada", at);
    expect(waiting.dropped("ada", 30_000).seen).toBe(true);
    const cut = listening();
    cut.incoming("ada", 20_000)(422, 20_000 + LINE_GAP_MS);
    expect(cut.dropped("ada", 20_000 + LINE_GAP_MS - 1).seen).toBe(true);
    const failed = listening();
    failed.incoming("ada", 20_000)(503, 20_100);
    expect(failed.dropped("ada", 21_000).seen).toBe(true);
    const refused = listening();
    refused.incoming("ada", 20_000)(422, 20_100);
    expect(refused.dropped("ada", 21_000).seen).toBe(false);
  });

  it("claims nothing about a call it never heard, such as after a restart", () => {
    const line = new LineWatch();
    expect(line.knows("ada")).toBe(false);
    expect(line.dropped("ada", 50_000)).toEqual({ seen: false, quietMs: 0 });
  });
});
