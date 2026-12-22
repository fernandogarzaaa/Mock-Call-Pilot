import { describe, expect, it } from "vitest";
import { fixtureScript } from "../script/fixture.ts";
import { parsePracticeState } from "./practice.ts";

describe("practice state round trip", () => {
  it("keeps every field the conversation needs between turns", () => {
    const state = {
      stage: fixtureScript.stages[0],
      usedObjections: [],
      turns: [],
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
    expect(parsePracticeState(JSON.stringify(state), fixtureScript)?.interview).toEqual(
      state.interview,
    );
  });
});
