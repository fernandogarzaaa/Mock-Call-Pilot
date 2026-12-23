import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SessionState } from "../types/index.ts";
import { parseDefinition } from "./definition.ts";
import type { Interviewer } from "./engine.ts";
import { FakeInterviewer, freshInterviewState, interviewTurnStep } from "./engine.ts";

const def = parseDefinition(
  "demo-va",
  JSON.parse(
    readFileSync(new URL("../../config/definitions/demo-va.json", import.meta.url), "utf8"),
  ),
);
const NOW = new Date("2026-12-09T01:00:00Z");

function fresh(): SessionState {
  return freshInterviewState(def, "session-id", "Ada Candidate", NOW);
}

async function answer(
  state: SessionState,
  text: string,
  interviewer: Interviewer = new FakeInterviewer(),
) {
  return interviewTurnStep(def, state, { text }, 1000, interviewer);
}

describe("interview engine", () => {
  it("opens with the greeting and the first scripted question", () => {
    const state = fresh();
    expect(state.turns).toHaveLength(1);
    expect(state.turns[0]?.prospect.text).toContain(def.opening);
    expect(state.turns[0]?.prospect.text).toContain(def.questions[0]?.text);
    expect(state.interview).toEqual({
      definitionId: "demo-va",
      definitionVersion: 1,
      harnessEnabled: true,
      mode: "interviewer",
      questionIndex: 0,
      followUpsUsed: 0,
    });
  });

  it("spends the follow-up budget on seeded probes, then moves on", async () => {
    let state = fresh();
    const first = def.questions[0];
    if (!first) throw new Error("fixture");
    for (let i = 0; i < first.followUpBudget; i++) {
      const step = await answer(state, "A real answer with detail.");
      expect(step.displayText).toBe(first.probes[i]);
      expect(step.ended).toBe(false);
      state = step.state;
      expect(state.interview?.questionIndex).toBe(0);
      expect(state.interview?.followUpsUsed).toBe(i + 1);
    }
    const step = await answer(state, "One more answer.");
    expect(step.displayText).toBe(def.questions[1]?.text);
    expect(step.state.interview).toEqual({
      definitionId: "demo-va",
      definitionVersion: 1,
      harnessEnabled: true,
      mode: "interviewer",
      questionIndex: 1,
      followUpsUsed: 0,
    });
  });

  it("overrules a model that asks for one follow-up too many", async () => {
    const greedy: Interviewer = {
      next: async () => ({ text: "One more probe?", action: "follow_up" }),
    };
    let state = fresh();
    const budget = def.questions[0]?.followUpBudget ?? 0;
    for (let i = 0; i < budget; i++) {
      state = (await answer(state, "Answer.", greedy)).state;
    }
    const step = await answer(state, "Answer.", greedy);
    expect(step.displayText).toBe(def.questions[1]?.text);
    expect(step.state.interview?.questionIndex).toBe(1);
    expect(step.state.interview?.followUpsUsed).toBe(0);
  });

  it("closes with the fixed closing after the last question", async () => {
    let state = fresh();
    for (let guard = 0; guard < 50 && state.endReason === undefined; guard++) {
      state = (await answer(state, "A complete answer.")).state;
    }
    expect(state.endReason).toBe("interview_complete");
    expect(state.turns[state.turns.length - 1]?.prospect.text).toBe(def.closing);
    expect(state.interview?.questionIndex).toBe(def.questions.length);
  });

  it("asks again when transcription fails, on the same question, keeping the cause", async () => {
    const step = await interviewTurnStep(
      def,
      fresh(),
      { sttError: "stt_error" },
      1000,
      new FakeInterviewer(),
    );
    expect(step.displayText).toBe("Sorry, I didn't catch that. Could you say that again?");
    expect(step.state.interview?.questionIndex).toBe(0);
    expect(step.state.turns[1]?.fallbackCause).toBe("stt_error");
    expect(step.state.interview?.followUpsUsed).toBe(0);
  });

  it("moves on when the interviewer fails instead of killing the call", async () => {
    const broken: Interviewer = {
      next: async () => {
        throw new Error("vendor down");
      },
    };
    const step = await answer(fresh(), "My answer.", broken);
    expect(step.displayText).toBe(def.questions[1]?.text);
    expect(step.ended).toBe(false);
  });

  it("honours a model close with the fixed closing line", async () => {
    const closer: Interviewer = { next: async () => ({ text: "Bye now.", action: "close" }) };
    const step = await answer(fresh(), "My answer.", closer);
    expect(step.ended).toBe(true);
    expect(step.displayText).toBe(def.closing);
    expect(step.state.endReason).toBe("interview_complete");
  });
});

describe("mock-call objection gate", () => {
  it("overrules an early agreement or close with the next beat", async () => {
    const mockDef = { ...def, mode: "mock-call" as const };
    const state = freshInterviewState(mockDef, "s", "Ada", NOW);
    const agreeable: Interviewer = {
      next: async () => ({ text: "Alright, that works. Booked.", action: "close" }),
    };
    const step = await interviewTurnStep(
      mockDef,
      state,
      { text: "Can we book twenty minutes Thursday?" },
      1000,
      agreeable,
    );
    expect(step.ended).toBe(false);
    expect(step.displayText).toBe(mockDef.questions[0]?.text);
    expect(step.state.interview?.questionIndex).toBe(1);
  });
});
