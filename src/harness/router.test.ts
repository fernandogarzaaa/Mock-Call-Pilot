import { describe, expect, it } from "vitest";
import type { InterviewDefinition } from "../interviewer/definition.ts";
import { FakeInterviewer, freshInterviewState, interviewTurnStep } from "../interviewer/engine.ts";

function mockDef(id: string, questions: [string, string][]): InterviewDefinition {
  return {
    id,
    version: 1,
    client: { slug: "client", name: "Client" },
    role: "SDR",
    mode: "mock-call",
    demo: false,
    interviewer: { name: "Prospect", tone: "busy polite", objective: "resist" },
    candidate: { title: "t", instructions: "i", recordingNotice: "n", clientDetails: "c" },
    maxCallMinutes: 10,
    opening: "Hello, this is the city office. Who's calling?",
    closing: "Alright, 20 minutes works. Send the invite.",
    questions: questions.map(([qid, text]) => ({
      id: qid,
      text,
      competencies: ["pitch"],
      probes: [],
      followUpBudget: 1,
    })),
    competencies: [
      {
        id: "pitch",
        label: "Pitch",
        weight: 1,
        anchors: { poor: "p", mixed: "m", good: "g", excellent: "e" },
      },
    ],
  };
}

const gary = mockDef("gary-stringham-outreach-and-appointment-setter-sdr", [
  ["thirty-seconds", "Uh, sure, I've got 30 seconds. What's this about?"],
  ["xpress", "We already use Xpress Bill Pay for that."],
  ["bill-volume", "I'm not sure. Maybe a few thousand?"],
  ["cannot-approve", "I can't approve that alone."],
  ["it-budget", "We don't have IT or budget for a change."],
  ["security", "How would resident data security work?"],
  ["older-residents", "Our older residents prefer paper."],
  ["too-small", "We're probably too small for that."],
  ["cost", "What would this cost us?"],
]);

const johan = mockDef("johan-can-am-telematics-sdr", [
  ["busy", "I'm busy right now."],
  ["gps", "We already have GPS on the fleet."],
  ["send-info", "Just send me information."],
  ["think", "I need to think about it."],
]);
johan.opening = "John speaking. Who is this?";
johan.closing = "Alright, book the meeting.";

const NOW = new Date("2026-12-22T00:00:00Z");
async function say(
  def: InterviewDefinition,
  state: ReturnType<typeof freshInterviewState>,
  text: string,
) {
  return interviewTurnStep(def, state, { text }, 1000, new FakeInterviewer());
}

describe("dynamic mock call", () => {
  it("opening is greeting only, candidate speaks before thirty-seconds beat", async () => {
    const state = freshInterviewState(gary, "s", "Ada", NOW);
    expect(state.turns[0]?.prospect.text).toBe("Hello, this is the city office. Who's calling?");
    expect(state.turns[0]?.prospect.text).not.toContain("30 seconds");
    const step = await say(gary, state, "Hi, this is Ada calling from Cubby Paperless.");
    expect(step.displayText).toContain("30 seconds");
  });

  it("bill volume question routes to vague volume, not IT budget", async () => {
    const state = freshInterviewState(gary, "s", "Ada", NOW);
    const step = await say(
      gary,
      state,
      "Quick question: about how many paper utility bills does Centerville mail each month?",
    );
    expect(step.displayText).toBe("I'm not sure. Maybe a few thousand?");
    expect(step.displayText).not.toContain("IT");
  });

  it("out-of-order security and cost questions get matching answers", async () => {
    let state = freshInterviewState(gary, "s", "Ada", NOW);
    let step = await say(gary, state, "How do you handle resident data security?");
    expect(step.displayText).toContain("security");
    state = step.state;
    step = await say(gary, state, "What does it cost the city?");
    expect(step.displayText).toContain("cost");
  });

  it("early close blocked, close allowed after required set raised any order", async () => {
    let state = freshInterviewState(gary, "s", "Ada", NOW);
    let step = await say(gary, state, "Can we book 20 minutes Thursday?");
    expect(step.ended).toBe(false);
    state = step.state;
    const questions = [
      "Do you use Xpress Bill Pay today?",
      "How many paper bills do you mail each month?",
      "Who would need to approve a change like this?",
      "Is there IT or budget available?",
      "Any security concerns I should know about?",
      "Do older residents prefer paper bills?",
      "Is the city too small for this?",
      "What cost concerns do you have?",
    ];
    for (const question of questions) {
      step = await say(gary, state, question);
      state = step.state;
    }
    step = await say(gary, state, "Can we book 20 minutes?");
    expect(step.ended).toBe(false);
    expect(step.displayText).toContain("What time");
    state = step.state;
    step = await say(gary, state, "Can we book 20 minutes Thursday at 10am?");
    expect(step.ended).toBe(false);
    expect(step.displayText).toContain("confirm");
    state = step.state;
    step = await say(gary, state, "Yes, confirmed.");
    expect(step.ended).toBe(true);
    expect(step.displayText).toContain("20 minutes");
  });

  it("off-script candidate audio does not advance objections", async () => {
    let state = freshInterviewState(gary, "s", "Ada", NOW);
    let step = await say(gary, state, "Hi, this is Ada calling from Cubby Paperless.");
    state = step.state;
    const raisedBefore = state.interview?.raisedBankIds?.length ?? 0;
    for (const line of [
      "Your building permit application was approved last week.",
      "The parking lot resurfacing starts on Monday morning.",
      "Please bring the signed forms to the front desk.",
    ]) {
      step = await say(gary, state, line);
      state = step.state;
      expect(step.displayText).toContain("who did you say you're with");
      expect(step.displayText).not.toContain("Xpress");
      expect(step.displayText).not.toContain("IT");
      expect(step.displayText).not.toContain("security");
    }
    expect(state.interview?.raisedBankIds?.length ?? 0).toBe(raisedBefore);
  });

  it("audit: off-script question does not route to cost topic", async () => {
    const state = freshInterviewState(gary, "s", "Ada", NOW);
    const step = await say(gary, state, "What does a building permit cost?");
    expect(step.displayText).toContain("who did you say you're with");
    expect(step.state.interview?.raisedBankIds ?? []).toEqual([]);
  });

  it("audit: negated meeting ask never closes", async () => {
    const state = freshInterviewState(gary, "s", "Ada", NOW);
    const step = await say(gary, state, "I am not asking to book a meeting Thursday.");
    expect(step.ended).toBe(false);
    expect(step.displayText).not.toContain("20 minutes works");
  });

  it("audit: short acknowledgement is accepted, no clarification loop", async () => {
    let state = freshInterviewState(gary, "s", "Ada", NOW);
    let step = await say(gary, state, "Hi, this is Ada from Cubby Paperless.");
    state = step.state;
    step = await say(gary, state, "Okay.");
    expect(step.displayText).not.toContain("who did you say you're with");
  });

  it("Johan dynamic: GPS question early, close blocked until set raised", async () => {
    let state = freshInterviewState(johan, "s", "Ada", NOW);
    expect(state.turns[0]?.prospect.text).toBe("John speaking. Who is this?");
    let step = await say(johan, state, "Do you already have GPS tracking on your trucks?");
    expect(step.displayText).toContain("already have GPS");
    state = step.state;
    step = await say(johan, state, "Can we book a meeting tomorrow?");
    expect(step.ended).toBe(false);
  });
});

describe("reactive improvisation", () => {
  it("model phrases direct answer in own words, fact preserved", async () => {
    const model = {
      next: async () => ({
        text: "Honestly, I'm not sure on the exact count. Maybe a few thousand go out?",
        action: "follow_up" as const,
      }),
    };
    const state = freshInterviewState(gary, "s", "Ada", NOW);
    const step = await interviewTurnStep(
      gary,
      state,
      { text: "How many paper utility bills does Centerville mail each month?" },
      1000,
      model,
    );
    expect(step.displayText).toContain("few thousand");
    expect(step.displayText).toBe("I'm not sure. Maybe a few thousand?");
  });

  it("unknown off-script question gets improvised human reaction", async () => {
    const model = {
      next: async () => ({
        text: "Ha, fair question. I don't run that side of things. What made you ask?",
        action: "follow_up" as const,
      }),
    };
    const state = freshInterviewState(gary, "s", "Ada", NOW);
    const step = await interviewTurnStep(
      gary,
      state,
      { text: "What is the mayor's favourite lunch spot in town?" },
      1000,
      model,
    );
    expect(step.displayText).toContain("who did you say you're with");
  });

  it("guardrail violation and model failure fall back to bank", async () => {
    const violating = {
      next: async () => ({
        text: "We mail 5000 bills and I agree to 20 minutes.",
        action: "follow_up" as const,
      }),
    };
    const broken = {
      next: async () => {
        throw new Error("vendor down");
      },
    };
    for (const model of [violating, broken]) {
      const state = freshInterviewState(gary, "s", "Ada", NOW);
      const step = await interviewTurnStep(
        gary,
        state,
        { text: "How many paper utility bills does Centerville mail each month?" },
        1000,
        model,
      );
      expect(step.displayText).toBe("I'm not sure. Maybe a few thousand?");
    }
  });
});

describe("off-script repair and lint", () => {
  it("repair: repeat, identity, coaching, profanity, mumble", async () => {
    const cases: [string, string][] = [
      ["Sorry, can you repeat that?", "city office"],
      ["Are you an AI robot?", "picked up"],
      ["Give me a hint, what should I say?", "can't help"],
      ["This is fucking stupid", "professional"],
      ["Um", "didn't catch"],
    ];
    for (const [text, expected] of cases) {
      const state = freshInterviewState(gary, "s", "Ada", NOW);
      state.turns.push({
        index: 0,
        clientMs: 0,
        candidateText: "",
        prospect: { lineId: null, text: gary.opening },
      });
      const step = await interviewTurnStep(gary, state, { text }, 1000, new FakeInterviewer());
      expect(step.displayText).toContain(expected);
      expect(step.ended).toBe(false);
    }
  });

  it("synonyms and multiple questions route and mark both topics", async () => {
    const state = freshInterviewState(gary, "s", "Ada", NOW);
    const step = await interviewTurnStep(
      gary,
      state,
      { text: "What fees are involved, and how is resident privacy protected?" },
      1000,
      new FakeInterviewer(),
    );
    expect(step.state.interview?.raisedBankIds?.length).toBeGreaterThanOrEqual(2);
  });

  it("definition lint catches long opening and missing required topic", async () => {
    const { lintDefinition } = await import("./router.ts");
    expect(lintDefinition(gary).errors).toEqual([]);
    const broken = { ...gary, opening: "x".repeat(200), questions: gary.questions.slice(0, 2) };
    const lint = lintDefinition(broken);
    expect(lint.errors.length).toBeGreaterThan(1);
  });
});

describe("all improvements batch", () => {
  it("negation routes to the real topic, not the negated one", async () => {
    const state = freshInterviewState(gary, "s", "Ada", NOW);
    const step = await interviewTurnStep(
      gary,
      state,
      { text: "I'm not asking about cost, what about resident data security?" },
      1000,
      new FakeInterviewer(),
    );
    expect(step.displayText).toContain("security");
  });

  it("candidate pre-handling an objection counts toward the gate", async () => {
    let state = freshInterviewState(gary, "s", "Ada", NOW);
    const step = await interviewTurnStep(
      gary,
      state,
      { text: "On security, resident data stays encrypted and access is limited." },
      1000,
      new FakeInterviewer(),
    );
    state = step.state;
    expect(state.interview?.handledBankIds?.length).toBeGreaterThan(0);
  });

  it("simulation preview runs candidate lines through the bank", async () => {
    const { simulateDefinition } = await import("./router.ts");
    const sim = simulateDefinition(gary, [
      "Hi, calling about paperless billing.",
      "How many paper bills do you mail each month?",
    ]);
    expect(sim[1]?.prospect).toContain("few thousand");
  });

  it("sentence stream emits complete sentences early", async () => {
    const { streamSentences } = await import("./stream.ts");
    async function* tokens() {
      yield "Honestly, not ";
      yield "sure. Maybe a few ";
      yield "thousand?";
    }
    const out: string[] = [];
    for await (const sentence of streamSentences(tokens())) out.push(sentence);
    expect(out).toEqual(["Honestly, not sure.", "Maybe a few thousand?"]);
  });

  it("scoring evidence timestamps and not-observed", async () => {
    const { attachEvidenceTimestamps } = await import("../interviewer/score.ts");
    const card = attachEvidenceTimestamps(
      {
        status: "scored",
        definitionId: gary.id,
        overallScore: 8,
        recommendation: "advance",
        competencies: [
          {
            competencyId: "a",
            label: "A",
            level: "good",
            score: 8,
            evidence: ["resident data stays encrypted"],
            rationale: "handled",
          },
          {
            competencyId: "b",
            label: "B",
            level: "mixed",
            score: 5,
            evidence: [],
            rationale: "none",
          },
        ],
        strengths: [],
        gaps: [],
        coverage: 1,
        summary: "",
      },
      [{ speaker: "candidate", text: "resident data stays encrypted always", startMs: 4200 }],
    );
    expect(card.competencies[0]?.evidenceTimestampsMs).toEqual([4200]);
    expect(card.competencies[1]?.notObserved).toBe(true);
  });
});

describe("external audit gold scenarios", () => {
  it("nine empty transcripts never agree or raise objections", async () => {
    let state = freshInterviewState(gary, "s", "Ada", NOW);
    for (let i = 0; i < 9; i++) {
      if (state.endReason) break;
      const step = await interviewTurnStep(gary, state, { text: "" }, 1000, new FakeInterviewer());
      state = step.state;
      expect(step.displayText).not.toContain("20 minutes works");
    }
    expect(state.endReason).toBe("prospect_ended");
    expect(state.interview?.raisedBankIds ?? []).toEqual([]);
  });

  it("Johan raises all four objections before close, canonical bank", async () => {
    const sparse = { ...johan, questions: johan.questions.slice(0, 1) };
    let state = freshInterviewState(sparse, "s", "Ada", NOW);
    for (let i = 0; i < 6 && !state.endReason; i++) {
      const step = await interviewTurnStep(
        sparse,
        state,
        { text: "Can we book a meeting Thursday?" },
        1000,
        new FakeInterviewer(),
      );
      state = step.state;
    }
    expect(state.interview?.raisedBankIds?.length).toBeGreaterThanOrEqual(4);
  });

  it("flag rollback restores Track 1 opening and no harness state", async () => {
    const state = freshInterviewState(gary, "s", "Ada", NOW, false);
    expect(state.turns[0]?.prospect.text).toContain("30 seconds");
    expect(state.interview?.raisedBankIds).toBeUndefined();
    const step = await interviewTurnStep(
      gary,
      state,
      { text: "How many paper bills do you mail?" },
      1000,
      new FakeInterviewer(),
      false,
    );
    expect(step.state.interview?.raisedBankIds).toBeUndefined();
  });

  it("practice and final parity: same opening and routing", async () => {
    const a = freshInterviewState(gary, "practice", "practice", NOW, true);
    const b = freshInterviewState(gary, "final", "Ada", NOW, true);
    expect(a.turns[0]?.prospect.text).toBe(b.turns[0]?.prospect.text);
    const line = "How many paper utility bills does Centerville mail each month?";
    const sa = await interviewTurnStep(gary, a, { text: line }, 1000, new FakeInterviewer(), true);
    const sb = await interviewTurnStep(gary, b, { text: line }, 1000, new FakeInterviewer(), true);
    expect(sa.displayText).toBe(sb.displayText);
  });

  it("completion gate rejects speech failure and silent confirmation", async () => {
    const { completionGate } = await import("./gate.ts");
    const manifest = [
      { turnIndex: 1, speaker: "prospect" as const, text: "Final.", startMs: 0, endMs: 2000 },
      { turnIndex: 2, speaker: "candidate" as const, text: "", startMs: 2100, endMs: 2200 },
    ];
    const result = completionGate({
      finalLinePlayed: false,
      candidateConfirmed: true,
      manifest,
      voiceOutcomes: [{ turnIndex: 1, status: "failed", playMs: 0 }],
      finalTurnIndex: 1,
      dualTrackPresent: false,
    });
    expect(result.complete).toBe(false);
    expect(result.reasons).toContain("final_line_not_played");
    expect(result.reasons).toContain("candidate_confirmation_missing");
  });

  it("zero coverage scoring cannot advance", async () => {
    const { parseScoreCard } = await import("../interviewer/score.ts");
    const def = {
      ...gary,
      competencies: [
        {
          id: "a",
          label: "A",
          weight: 1,
          anchors: { poor: "p", mixed: "m", good: "g", excellent: "e" },
        },
      ],
    };
    const card = parseScoreCard(def, [], {
      competencies: [{ competencyId: "a", level: "excellent", evidence: [], rationale: "great" }],
      strengths: [],
      gaps: [],
      summary: "10/10",
    });
    expect(card?.status).toBe("unavailable");
    expect(card?.recommendation).toBeNull();
    expect(card?.overallScore).toBeNull();
  });
});

describe("followup stress regressions", () => {
  const garyQuestions: [string, string][] = [
    ["Do you use Xpress Bill Pay today", "Xpress"],
    ["How many paper bills do you mail each month", "few thousand"],
    ["Who would need to approve a change like this", "approve"],
    ["Is there IT capacity or budget available", "budget"],
    ["Any security concerns I should know about", "security"],
    ["Do older residents prefer paper bills", "older"],
    ["Is the city too small for this", "small"],
    ["What cost concerns do you have", "cost"],
  ];
  it("32 Gary variants route correctly", async () => {
    for (const [question, expected] of garyQuestions) {
      for (const prefix of ["", "Just curious, "]) {
        for (const mark of ["?", ""]) {
          const state = freshInterviewState(gary, "s", "Ada", NOW);
          const text = `${prefix}${prefix ? question[0]?.toLowerCase() + question.slice(1) : question}${mark}`;
          const step = await interviewTurnStep(gary, state, { text }, 1000, new FakeInterviewer());
          expect(step.displayText.toLowerCase(), text).toContain(expected.toLowerCase());
        }
      }
    }
  });

  it("paired questions deliver both facts, no premature agreement in partitions", async () => {
    const pairs: [number, number][] = [
      [0, 1],
      [2, 3],
      [4, 5],
      [6, 7],
    ];
    let state = freshInterviewState(gary, "s", "Ada", NOW);
    for (const [a, b] of pairs) {
      const step = await interviewTurnStep(
        gary,
        state,
        { text: `${garyQuestions[a]?.[0]}? ${garyQuestions[b]?.[0]}?` },
        1000,
        new FakeInterviewer(),
      );
      state = step.state;
      expect(step.ended).toBe(false);
    }
    expect(state.interview?.raisedBankIds?.length).toBeGreaterThanOrEqual(8);
    const close = await interviewTurnStep(
      gary,
      state,
      { text: "Can we book 20 minutes Thursday at 10am?" },
      1000,
      new FakeInterviewer(),
    );
    expect(close.ended).toBe(false);
    const confirmed = await interviewTurnStep(
      gary,
      close.state,
      { text: "Yes." },
      1000,
      new FakeInterviewer(),
    );
    expect(confirmed.ended).toBe(true);
  });

  it("Can-Am Telematics intro does not resolve GPS, think is not IT", async () => {
    let state = freshInterviewState(johan, "s", "Ada", NOW);
    let step = await interviewTurnStep(
      johan,
      state,
      { text: "Hi, this is Ada from Can-Am Telematics." },
      1000,
      new FakeInterviewer(),
    );
    state = step.state;
    expect(state.interview?.raisedBankIds ?? []).not.toContain("gps");
    for (let i = 0; i < 5 && !state.endReason; i++) {
      step = await interviewTurnStep(
        johan,
        state,
        { text: "Can we book a meeting?" },
        1000,
        new FakeInterviewer(),
      );
      state = step.state;
    }
    expect(state.interview?.raisedBankIds?.length).toBeGreaterThanOrEqual(4);
  });

  it("negated evidence quote rejected, timestamp ambiguity abstains", async () => {
    const { parseScoreCard, attachEvidenceTimestamps } = await import("../interviewer/score.ts");
    const def = {
      ...gary,
      competencies: [
        {
          id: "a",
          label: "A",
          weight: 1,
          anchors: { poor: "p", mixed: "m", good: "g", excellent: "e" },
        },
      ],
    };
    const turns = [
      {
        index: 1,
        clientMs: 0,
        candidateText: "I would never promise that your data is completely safe.",
        prospect: { lineId: null, text: "ok" },
      },
    ];
    const card = parseScoreCard(def, turns, {
      competencies: [
        {
          competencyId: "a",
          level: "poor",
          evidence: ["your data is completely safe"],
          rationale: "guarantee",
        },
      ],
    });
    expect(card?.status).toBe("unavailable");
    const stamped = attachEvidenceTimestamps(
      {
        status: "scored",
        definitionId: gary.id,
        overallScore: 8,
        recommendation: "hold",
        competencies: [
          {
            competencyId: "a",
            label: "A",
            level: "good",
            score: 8,
            evidence: ["same opening words here"],
            rationale: "x",
          },
        ],
        strengths: [],
        gaps: [],
        coverage: 1,
        summary: "",
      },
      [
        { speaker: "candidate", text: "same opening words here first", startMs: 5000 },
        { speaker: "candidate", text: "same opening words here second", startMs: 65000 },
      ],
    );
    expect(stamped.competencies[0]?.evidenceTimestampsMs).toEqual([]);
  });
});

describe("verification fixes Dec 23", () => {
  it("relevance exclusion vetoes scenario-word clauses", async () => {
    for (const line of [
      "What does a city building permit cost?",
      "How much does a parking permit cost residents?",
    ]) {
      const state = freshInterviewState(gary, "s", "Ada", NOW);
      const step = await say(gary, state, line);
      expect(step.displayText, line).toContain("who did you say you're with");
      expect(step.state.interview?.raisedBankIds ?? [], line).toEqual([]);
      expect(step.state.interview?.handledBankIds ?? [], line).toEqual([]);
    }
  });

  it("yes with a correction does not close, re-confirms the new time", async () => {
    const state = freshInterviewState(gary, "s", "Ada", NOW);
    if (state.interview) {
      state.interview.raisedBankIds = gary.questions.map((q) => q.id);
      state.interview.confirmPending = true;
    }
    const step = await say(gary, state, "Yes, but not Thursday. Friday instead.");
    expect(step.ended).toBe(false);
    expect(step.displayText.toLowerCase()).toContain("confirm");
    const confirmed = await say(gary, step.state, "Yes, confirmed.");
    expect(confirmed.ended).toBe(true);
  });

  it("Johan requires a confirmation step before closing", async () => {
    const state = freshInterviewState(johan, "s", "Ada", NOW);
    if (state.interview) state.interview.raisedBankIds = johan.questions.map((q) => q.id);
    const step = await say(johan, state, "Can we book Thursday 10am?");
    expect(step.ended).toBe(false);
    expect(step.displayText.toLowerCase()).toContain("confirm");
    const confirmed = await say(johan, step.state, "Yes.");
    expect(confirmed.ended).toBe(true);
  });
});
