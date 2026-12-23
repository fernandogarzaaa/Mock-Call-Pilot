import { describe, expect, it } from "vitest";
import { fixtureScript } from "../script/fixture.ts";
import { parsePracticeState } from "./practice.ts";

describe("practice state round trip", () => {
  it("keeps every field the conversation needs between turns", () => {
    const state = {
      stage: fixtureScript.stages[0],
      usedObjections: [],
      turns: [
        {
          index: 0,
          clientMs: 0,
          candidateText: "So we pick up, and we wash, and",
          prospect: { lineId: null, text: "Hold on a second. What do you want?" },
          cutIn: true,
        },
        {
          index: 1,
          clientMs: 9000,
          candidateText: "",
          prospect: { lineId: null, text: "Still there?" },
          silent: true,
        },
      ],
      startedAt: "2026-12-23T00:00:00.000Z",
      interview: {
        definitionId: "gary",
        mode: "mock-call",
        questionIndex: 2,
        followUpsUsed: 0,
        definitionVersion: 1,
        raisedBankIds: ["a"],
        handledBankIds: ["a"],
        openBankIds: ["b"],
        reaskedBankIds: ["b"],
        currentBankId: "b",
        emptyTurns: 1,
        weakTurns: 1,
        confirmPending: true,
        awaitingSlot: false,
        harnessEnabled: true,
        slot: { day: "Thursday", time: "10am" },
      },
    };
    const parsed = parsePracticeState(JSON.stringify(state), fixtureScript);
    expect(parsed?.interview).toEqual(state.interview);
    expect(parsed?.turns).toEqual(state.turns);
    const forged = { ...state, turns: [{ ...state.turns[0], cutIn: "yes" }] };
    expect(parsePracticeState(forged, fixtureScript)).toBeNull();
  });
});
