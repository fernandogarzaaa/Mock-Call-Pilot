import { describe, expect, it } from "vitest";
import { loadCalls, runCall, SYNTHETIC_CALLS } from "../harness/calls.fixture.ts";
import type { CallTurn } from "../types/index.ts";
import { callFacts } from "./callFacts.ts";
import { scoreCardSchema } from "./claude.ts";
import type { InterviewDefinition } from "./definition.ts";
import { CALL_RULES, type CallRules, mustRedo, usesUpFinal, verdict } from "./rules.ts";
import { parseScoreCard, scorerSystemPrompt } from "./score.ts";

const without = (rule: keyof CallRules): CallRules => ({ ...CALL_RULES, [rule]: false });
const booked = { booked: true };
const notBooked = { booked: false };

describe("no meeting booked means no advance", () => {
  it("holds a high score, and leaves every other verdict alone", () => {
    expect(verdict("advance", notBooked)).toEqual({
      recommendation: "hold",
      heldFor: "no_meeting",
    });
    expect(verdict("advance", null).recommendation).toBe("hold");
    expect(verdict("advance", booked)).toEqual({ recommendation: "advance" });
    for (const level of ["hold", "pass", null] as const) {
      expect(verdict(level, notBooked)).toEqual({ recommendation: level });
    }
  });

  it("does not touch an interview, which has no meeting to book", () => {
    expect(verdict("advance", undefined)).toEqual({ recommendation: "advance" });
  });
});

it("lets each rule be switched off without changing the other two", () => {
  const dropped = { line: "dropped" as const, harnessComplete: true };
  const finished = { line: "held" as const, harnessComplete: true };
  const seen = (rules: CallRules) => ({
    verdict: verdict("advance", notBooked, rules).recommendation,
    redo: mustRedo(dropped, rules),
    droppedIsFinal: usesUpFinal(dropped, rules),
    finishedIsFinal: usesUpFinal(finished, rules),
  });
  const all = { verdict: "hold", redo: true, droppedIsFinal: false, finishedIsFinal: true };
  expect(seen(CALL_RULES)).toEqual(all);
  expect(seen(without("advanceNeedsMeeting"))).toEqual({ ...all, verdict: "advance" });
  expect(seen(without("droppedLineIsRedone"))).toEqual({
    ...all,
    redo: false,
    droppedIsFinal: true,
  });
  expect(seen(without("oneFinal"))).toEqual({ ...all, finishedIsFinal: false });
});

describe("the meeting, read from what both people meant", () => {
  const set = loadCalls(SYNTHETIC_CALLS);
  const playedCall = async () => {
    const call = set.calls.find((entry) => entry.id === "cafe-full");
    const def = set.definitions.get(call?.definition ?? "");
    if (!call || !def) throw new Error("fixture");
    const { state } = await runCall(set, call);
    return { def, turns: state.turns, facts: callFacts(def, state.interview) };
  };
  const said = (def: InterviewDefinition, turns: CallTurn[], meeting?: unknown) => {
    const quote = turns.find((turn) => turn.candidateText !== "")?.candidateText;
    return {
      competencies: def.competencies.map(({ id }) => ({
        competencyId: id,
        level: "good",
        evidence: [quote],
        rationale: "r",
      })),
      ...(meeting === undefined ? {} : { meeting }),
    };
  };
  const reading = (more: object) => ({
    booked: true,
    when: "Tuesday at 3",
    prospectWords: [],
    candidateWords: [],
    reason: "They settled on it.",
    ...more,
  });

  it("goes by the reading, in any wording, when the prospect's own words back it", async () => {
    const { def, turns, facts } = await playedCall();
    const own = turns.map((turn, i) =>
      i === turns.length - 1
        ? { ...turn, prospect: { ...turn.prospect, text: "Tuesday at three suits me fine." } }
        : turn,
    );
    const record = { ...facts, meeting: { booked: false, when: null } } as typeof facts;
    const meeting = reading({ prospectWords: ["tuesday at three suits me"] });
    const card = parseScoreCard(def, own, said(def, own, meeting), record);
    expect(card).toMatchObject({
      recommendation: "advance",
      meeting: {
        booked: true,
        when: "Tuesday at 3",
        prospectWords: ["Tuesday at three suits me"],
        from: "call",
        recordDiffers: true,
      },
    });
    expect(card?.heldFor).toBeUndefined();
  });

  it("holds the call when the reading says no, even if the app's notes say yes", async () => {
    const { def, turns, facts } = await playedCall();
    expect(facts?.meeting?.booked).toBe(true);
    const meeting = reading({ booked: false, when: "", reason: "They only said maybe." });
    expect(parseScoreCard(def, turns, said(def, turns, meeting), facts)).toMatchObject({
      overallScore: 8,
      recommendation: "hold",
      heldFor: "no_meeting",
      meeting: { booked: false, when: null, reason: "They only said maybe.", recordDiffers: true },
    });
  });

  it("does not take a yes that only the candidate said", async () => {
    const { def, turns, facts } = await playedCall();
    const line = turns.find((turn) => turn.candidateText !== "")?.candidateText;
    const record = { ...facts, meeting: { booked: false, when: null } } as typeof facts;
    const meeting = reading({ prospectWords: [line] });
    expect(parseScoreCard(def, turns, said(def, turns, meeting), record)).toMatchObject({
      recommendation: "hold",
      meeting: { booked: false, from: "record" },
    });
  });

  it("does not take a yes put together from two of the prospect's answers", async () => {
    const { def, turns, facts } = await playedCall();
    const lines = ["No, not Tuesday at three", "works for me to read it later"];
    const own = turns.map((turn, i) => {
      const text = lines[i - (turns.length - lines.length)];
      return text ? { ...turn, prospect: { ...turn.prospect, text } } : turn;
    });
    const record = { ...facts, meeting: { booked: false, when: null } } as typeof facts;
    for (const quote of ["Tuesday at three works for me", "Tuesday at three ... works for me"]) {
      const card = parseScoreCard(
        def,
        own,
        said(def, own, reading({ prospectWords: [quote] })),
        record,
      );
      expect(card, quote).toMatchObject({
        recommendation: "hold",
        meeting: { booked: false, from: "record" },
      });
    }
  });

  it("uses the app's own notes for an answer saved before the scorer was asked", async () => {
    const { def, turns, facts } = await playedCall();
    expect(parseScoreCard(def, turns, said(def, turns), facts)).toMatchObject({
      recommendation: "advance",
      meeting: { booked: true, from: "record" },
    });
  });

  it("asks the scorer for it on a mock call only", async () => {
    const { def } = await playedCall();
    expect(scorerSystemPrompt(def)).toContain("THE MEETING");
    expect(scorerSystemPrompt({ ...def, mode: "interviewer" })).not.toContain("THE MEETING");
    expect(scoreCardSchema(["a"], true).required).toContain("meeting");
    expect(scoreCardSchema(["a"]).required).not.toContain("meeting");
  });
});
