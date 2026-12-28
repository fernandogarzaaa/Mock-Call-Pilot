import { describe, expect, it } from "vitest";
import { loadCalls, runCall, SYNTHETIC_CALLS } from "../harness/calls.fixture.ts";
import { scoreCardView } from "../server/views.ts";
import { callFacts } from "./callFacts.ts";
import {
  attachEvidenceTimestamps,
  parseScoreCard,
  scorerSystemPrompt,
  scorerUserMessage,
} from "./score.ts";

const set = loadCalls(SYNTHETIC_CALLS);

async function play(id: string) {
  const call = set.calls.find((entry) => entry.id === id);
  const def = set.definitions.get(call?.definition ?? "");
  if (!call || !def) throw new Error(id);
  const { state } = await runCall(set, call);
  const facts = callFacts(def, state.interview);
  if (!facts) throw new Error("no facts");
  const judge = (level: string, evidence: Record<string, string[]> = {}) =>
    parseScoreCard(
      def,
      state.turns,
      {
        competencies: def.competencies.map((competency) => ({
          competencyId: competency.id,
          level,
          evidence: evidence[competency.id] ?? [],
          rationale: "r",
        })),
        strengths: [],
        gaps: [],
        summary: "s",
      },
      facts,
    );
  return { def, state, facts, judge };
}

describe("what the scorer is told about a call", () => {
  it("reports a full call as done at every stage", async () => {
    const { facts } = await play("cafe-full");
    expect(facts.stages).toMatchObject({
      objections: "done",
      ask: "done",
      time: "done",
      confirmation: "done",
    });
    expect(facts.lines).toContain("Day and time settled: Monday at 8 AM.");
    expect(facts.lines).toContain("Calendar invite: confirmed by the prospect.");
  });

  it("never counts an optional concern that did not come up", async () => {
    const { def, facts } = await play("cafe-struggles-first");
    const line = facts.lines.find((entry) => entry.includes("no spare corner"));
    expect(line).toContain("not raised by the prospect. Never count it.");
    const prompt = scorerSystemPrompt(def);
    const [required, optional] = prompt.split("OPTIONAL OBJECTIONS");
    expect(required).toContain("We're moving to a bigger place in March.");
    expect(required).not.toContain("no spare corner");
    expect(optional).toContain("no spare corner");
    expect(prompt).toContain("Not observed is not poor.");
  });

  it("puts the server's record in front of the transcript", async () => {
    const { def, state, facts } = await play("cafe-phones");
    const message = scorerUserMessage(def, state.turns, facts);
    expect(message.indexOf("Server record")).toBeLessThan(message.indexOf("Transcript:"));
    expect(message).toContain("does not offer: 4");
  });
});

describe("what the scorer needs to be fair", () => {
  it("does not say a concern went unanswered when the candidate only asked about it", async () => {
    const { facts } = await play("cafe-raises-optional");
    const line = facts.lines.find((entry) => entry.includes("kept losing our towels"));
    expect(line).toContain("only because the candidate asked about it");
    expect(line).not.toContain("never answered");
    expect(facts.lines.find((entry) => entry.includes("We wash everything here"))).toContain(
      "raised",
    );
  });

  it("still says so when the prospect raised it", async () => {
    const { facts } = await play("cafe-weak-answers");
    expect(facts.lines.join("\n")).toMatch(/bigger place in March\.": raised.*never answered/);
    expect(facts.stages.objections).toBe("missed");
  });

  it("gives the scorer the answers, times and facts its rubric names", async () => {
    const { def } = await play("cafe-full");
    const prompt = scorerSystemPrompt(def);
    expect(prompt).toContain("WHAT THE RUBRIC REFERS TO");
    for (const { goodAnswer } of def.harness?.objections ?? []) {
      expect(prompt).toContain(goodAnswer);
    }
    for (const { day, time } of def.harness?.close?.times ?? []) {
      expect(prompt).toContain(`${day} at ${time}`);
    }
    for (const fact of def.harness?.persona ?? []) expect(prompt).toContain(fact);
    expect(prompt).toContain("never lower a level for its mistakes, for an accent or for grammar");
  });

  it("tells the scorer when our system lost an answer", async () => {
    const { def, state, facts } = await play("cafe-full");
    const turns = state.turns.map((turn) =>
      turn.index === 4 ? { ...turn, candidateText: "", fallbackCause: "stt_error" as const } : turn,
    );
    expect(scorerUserMessage(def, turns, facts)).toContain("[answer lost: our system");
    expect(scorerUserMessage(def, state.turns, facts)).not.toContain("answer lost");
  });

  it("counts discovery that happened on a call that never got to the ask", async () => {
    const { judge } = await play("cafe-noise");
    const quote = { opening: ["aprons"], needs: ["aprons"], concerns: ["greasy loads"] };
    const card = judge("good", quote);
    const { facts } = await play("cafe-noise");
    expect(facts.stages.discovery).toBe("not_reached");
    expect(card?.competencies.find((entry) => entry.competencyId === "needs")).toMatchObject({
      notObserved: false,
      level: "good",
    });
    expect(
      judge("good", { opening: ["aprons"], concerns: ["greasy loads"] })?.competencies[1],
    ).toMatchObject({
      notObserved: true,
    });
  });

  it("scores a call where the candidate did nothing worth quoting", async () => {
    const { judge } = await play("cafe-weak-answers");
    expect(judge("poor")).toMatchObject({ status: "scored", overallScore: 2 });
    expect(judge("good")).toMatchObject({ status: "unavailable", overallScore: null });
  });
});

describe("not observed is not poor", () => {
  it("leaves out what the call never reached, even when the model calls it poor", async () => {
    const { judge } = await play("boats-settles-for-video");
    const card = judge("poor", {
      opening: ["Two families turned up for the same boat"],
      scheduling: ["I'll email you a link"],
    });
    const time = card?.competencies.find((entry) => entry.competencyId === "scheduling");
    expect(time).toMatchObject({ notObserved: true });
    expect(time?.missed).toBeUndefined();
  });

  it("counts a chance the candidate had and did not take", async () => {
    const { def, judge } = await play("cafe-no-invite");
    const good = Object.fromEntries(
      def.competencies
        .filter((entry) => entry.id !== "invite")
        .map((entry) => [entry.id, ["Any preference?"]]),
    );
    const card = judge("excellent", good);
    const confirmation = card?.competencies.find((entry) => entry.competencyId === "invite");
    expect(confirmation).toMatchObject({ missed: true, level: "poor", notObserved: false });
    const weight = def.competencies.find((entry) => entry.id === "invite")?.weight ?? 0;
    expect(card?.overallScore).toBe(Math.round((10 * (1 - weight) + 2 * weight) * 10) / 10);
  });

  it("keeps both marks through the evidence timestamps and shows them to the reviewer", async () => {
    const { judge } = await play("cafe-no-invite");
    const card = judge("good", {
      opening: ["Have you got a quick minute?"],
      concerns: ["Keep your washer for the small stuff"],
    });
    if (!card) throw new Error("card");
    const stamped = attachEvidenceTimestamps(card, [
      { speaker: "candidate", text: "Morning. Have you got a quick minute?", startMs: 65_000 },
    ]);
    expect(stamped.competencies.find((entry) => entry.competencyId === "invite")).toMatchObject({
      missed: true,
      notObserved: false,
    });
    const page = String(await scoreCardView(stamped));
    expect(page).toContain("Heard at 1:05");
    expect(page).toContain("did not do it");
  });

  it("does not hold a quote the check threw out against the candidate", async () => {
    const { def, judge } = await play("cafe-full");
    const all = Object.fromEntries(
      def.competencies.map((entry) => [entry.id, ["Any preference?"]]),
    );
    const card = judge("good", { ...all, concerns: ["not in the transcript"] });
    expect(card?.competencies.find((entry) => entry.competencyId === "concerns")).toMatchObject({
      notObserved: true,
    });
  });

  it("keeps a quote that follows a negated clause", async () => {
    const { def } = await play("cafe-full");
    const turns = [
      "We don't touch your washer, we only take the greasy loads off your hands.",
      "we don't touch your washer we only take the greasy loads off your hands",
    ];
    for (const candidateText of turns) {
      const card = parseScoreCard(
        def,
        [{ index: 1, clientMs: 0, candidateText, prospect: { lineId: null, text: "ok" } }],
        {
          competencies: def.competencies.map((competency) => ({
            competencyId: competency.id,
            level: "good",
            evidence: ["we only take the greasy loads off your hands"],
            rationale: "r",
          })),
        },
      );
      expect(card?.competencies[0]?.evidence, candidateText).toHaveLength(1);
    }
  });

  it("gives no score and no advance to a call that stopped after the opener", async () => {
    const def = set.definitions.get("test-cafe-sdr");
    if (!def) throw new Error("fixture");
    const lines = ["Hi, this is Priya with Fernwood Linen. We wash aprons.", "I have to go, bye."];
    const { state } = await runCall(set, {
      id: "early",
      definition: def.id,
      title: "",
      lines,
      expect: { end: null, raised: [] },
    });
    const card = parseScoreCard(
      def,
      state.turns,
      {
        competencies: def.competencies.map((competency) => ({
          competencyId: competency.id,
          level: "good",
          evidence: competency.id === "opening" ? ["this is Priya with Fernwood Linen"] : [],
          rationale: "r",
        })),
      },
      callFacts(def, state.interview),
    );
    expect(card).toMatchObject({ status: "unavailable", overallScore: null, recommendation: null });
    expect(card?.unavailableReason).toContain("ended too early");
  });
});
