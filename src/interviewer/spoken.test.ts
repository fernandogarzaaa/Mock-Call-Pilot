import { describe, expect, it, vi } from "vitest";
import type { GeneratorClient } from "../prospect/claude.ts";
import { ClaudeInterviewer } from "./claude.ts";
import { parseDefinition } from "./definition.ts";
import { spokenSoFar } from "./spoken.ts";

describe("reading a reply while it is being written", () => {
  const reply = JSON.stringify({
    text: 'He said "no", 5\u20446 of it.\nRight.',
    action: "follow_up",
  });

  it("gives a clean start of the text at every point, and the whole of it at the end", () => {
    const { text } = JSON.parse(reply);
    for (let end = 0; end <= reply.length; end++) {
      const soFar = spokenSoFar(reply.slice(0, end));
      if (soFar) expect(text.startsWith(soFar.text)).toBe(true);
      expect(soFar?.done ?? false).toBe(end > reply.indexOf(',"action"') - 1);
    }
    expect(spokenSoFar(reply)).toEqual({ text, done: true });
  });

  it("gives nothing before the text starts or when it is not a reply", () => {
    for (const json of ["", "{", '{"text"', "Sorry, I can't", '{"action":"follow_up"']) {
      expect(spokenSoFar(json)).toBeNull();
    }
  });
});

describe("asking for a reply piece by piece", () => {
  const def = parseDefinition("a-b", {
    version: 1,
    client: { slug: "a", name: "A" },
    role: "SDR",
    mode: "mock-call",
    demo: false,
    interviewer: { name: "Pat", tone: "busy", objective: "resist" },
    candidate: { title: "t", instructions: "i", recordingNotice: "n", clientDetails: "c" },
    maxCallMinutes: 10,
    opening: "Hello?",
    closing: "Bye.",
    questions: [
      { id: "q", text: "We have one.", competencies: ["c"], probes: [], followUpBudget: 0 },
    ],
    competencies: [
      {
        id: "c",
        label: "C",
        weight: 1,
        anchors: { poor: "p", mixed: "m", good: "g", excellent: "e" },
      },
    ],
  });
  const input = { def, questionIndex: 0, followUpsUsed: 0, recentTurns: [], candidateText: "Hi." };
  const answer = {
    stop_reason: "end_turn",
    content: [{ type: "text", text: '{"text":"Go on.","action":"follow_up","pick":"none"}' }],
  };
  const client = (stream: unknown) => {
    const create = vi.fn(async () => answer);
    return {
      create,
      api: { beta: { messages: { create, stream } } } as unknown as GeneratorClient,
    };
  };

  it("hands on the words as they arrive, and returns the finished reply", async () => {
    const { create, api } = client(() => {
      let tell = (_delta: string, _soFar: string) => {};
      return {
        on: (_event: string, listener: typeof tell) => {
          tell = listener;
        },
        finalMessage: async () => {
          tell("", '{"text":"Go');
          tell("", '{"text":"Go on."');
          return answer;
        },
      };
    });
    const said: [string, boolean][] = [];
    const reply = await new ClaudeInterviewer(api, "m", "low").next(input, (text, done) =>
      said.push([text, done]),
    );
    expect(reply).toEqual({ text: "Go on.", action: "follow_up", pick: "none" });
    expect(said).toEqual([
      ["Go", false],
      ["Go on.", true],
    ]);
    expect(create).not.toHaveBeenCalled();
  });

  it("asks the plain way when the piece by piece request is refused, and only then", async () => {
    const failing = (status: number) => () => ({
      on: () => {},
      finalMessage: async () => {
        throw Object.assign(new Error("no"), { status });
      },
    });
    const refused = client(failing(400));
    const reply = await new ClaudeInterviewer(refused.api, "m", "low").next(input, () => {});
    expect(reply.text).toBe("Go on.");
    const down = client(failing(529));
    const failed = new ClaudeInterviewer(down.api, "m", "low").next(input, () => {});
    await expect(failed).rejects.toThrow("interviewer_error");
    expect(down.create).not.toHaveBeenCalled();
  });

  it("gives up on a reply that stops coming halfway", async () => {
    const reason = new DOMException("too slow", "TimeoutError");
    const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(reason));
    const stalled = client((_params: unknown, { signal }: { signal: AbortSignal }) => ({
      on: () => {},
      finalMessage: async () => {
        signal.throwIfAborted();
      },
    }));
    const reply = new ClaudeInterviewer(stalled.api, "m", "low").next(input, () => {});
    await expect(reply).rejects.toThrow("interviewer_timeout");
    expect(spy).toHaveBeenCalledWith(12_000);
    spy.mockRestore();
  });
});
