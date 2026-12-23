import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { type InterviewDefinition, parseDefinition } from "../interviewer/definition.ts";
import type { Interviewer } from "../interviewer/engine.ts";
import { FakeInterviewer, freshInterviewState, interviewTurnStep } from "../interviewer/engine.ts";
import type { SessionState, TurnInput } from "../types/index.ts";
import { loadCalls, SYNTHETIC_CALLS } from "./calls.fixture.ts";
import { SERVICE_CHECK_LINE, SERVICE_END_LINE, transcriptionOutage } from "./conversation.ts";
import { lintDefinition, unraisedRequired } from "./router.ts";
import { scenarioFor } from "./scenario.ts";
import { townDefinition } from "./town.fixture.ts";
import { isAffirmation, isEchoOf, saysAddress, spokenSlot } from "./utterance.ts";

const NOW = new Date("2026-12-23T00:00:00Z");

function definition(
  id: string,
  questions: [string, string][],
  extra: Partial<InterviewDefinition> = {},
): InterviewDefinition {
  return {
    id,
    version: 1,
    client: { slug: "client", name: "Client" },
    role: "SDR",
    mode: "mock-call",
    demo: false,
    interviewer: { name: "Pat", tone: "busy polite", objective: "resist" },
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
    ...extra,
  };
}

const town = townDefinition();

const roofing = definition(
  "acme-roofing-sdr",
  [
    ["hail", "We already had the roof looked at after the hail."],
    ["landlord", "The landlord handles all that."],
  ],
  { opening: "Hello?", closing: "Okay, see you then." },
);

const seeded = (def: InterviewDefinition, patch: object = {}): SessionState => {
  const state = freshInterviewState(def, "s", "Ada", NOW);
  if (state.interview) {
    state.interview.raisedBankIds = scenarioFor(def).objections.map((item) => item.topic);
    Object.assign(state.interview, patch);
  }
  return state;
};
const pending = (def = town) => {
  const state = seeded(def, { confirmPending: true, slot: { day: "Thursday", time: "10am" } });
  state.turns.push({
    index: 1,
    clientMs: 0,
    candidateText: "Can we book Thursday at 10am?",
    prospect: {
      lineId: null,
      text: "Just to confirm, Thursday at 10am for 20 minutes with Morgan?",
    },
  });
  return state;
};

async function talk(
  def: InterviewDefinition,
  start: SessionState,
  lines: (string | TurnInput)[],
  interviewer: Interviewer = new FakeInterviewer(),
  practice = false,
) {
  let state = start;
  const said: string[] = [];
  for (const line of lines) {
    if (state.endReason) break;
    const step = await interviewTurnStep(
      def,
      state,
      typeof line === "string" ? { text: line } : line,
      1000,
      interviewer,
      true,
      practice,
    );
    state = step.state;
    said.push(step.displayText);
  }
  return { state, said, last: said[said.length - 1] ?? "" };
}

const saying = (text: string, action: "follow_up" | "next_question" | "close" = "follow_up") => {
  const next = vi.fn(async () => ({ text, action }));
  return { next } satisfies Interviewer;
};

describe("closing the call", () => {
  it("books only after every objection is answered, a day and an hour, and a spoken yes", async () => {
    const { state, said } = await talk(town, freshInterviewState(town, "s", "Ada", NOW), [
      "Hi, this is Ada calling from Harbor Notice.",
      "We help cities cut the cost of printing and mailing utility bills.",
      "That's fine, we work right alongside PayPort and nothing changes there.",
      "A couple thousand bills a month is exactly where cities save on postage.",
      "Understood, we can bring the council a one page summary so you are not alone in it.",
      "There is no IT work on your side, our team handles the whole setup.",
      "Resident data is encrypted and we never sell or share any of it.",
      "Older residents can stay on paper for as long as they like.",
      "Several towns smaller than yours already use it every month.",
      "There is no cost to you for the analysis, it only shows the savings.",
      "Can we book 20 minutes with Morgan?",
      "Thursday at 10am.",
      "Yes, that works.",
    ]);
    expect(state.endReason, said.join("\n")).toBe("interview_complete");
    expect(state.interview?.slot).toEqual({ day: "Thursday", time: "10am" });
    expect(state.interview?.confirmedTurnIndex).toBe(state.turns.length - 1);
    expect(state.interview?.openBankIds).toEqual([]);
    expect(new Set(said).size).toBe(said.length);
  });

  it("does not hear a refused time as an offered one", async () => {
    for (const line of [
      "Can we book 20 minutes? I can't do 3pm Thursday.",
      "Let's set up a meeting, but not Friday at 2pm.",
      "Can we schedule a call? Thursday at 10 doesn't work for me.",
    ]) {
      const { state, last } = await talk(town, seeded(town), [line]);
      expect(state.interview?.confirmPending, line).toBe(false);
      expect(last, line).toMatch(/what time/i);
    }
  });

  it("asks for the hour when only a day is given, and for the day when only an hour is", async () => {
    const day = await talk(town, seeded(town), ["Can we book 20 minutes tomorrow?", "Yes."]);
    expect(day.said.join(" ")).toMatch(/what time tomorrow/i);
    expect(day.state.endReason).toBeUndefined();
    const hour = await talk(town, seeded(town), ["Can we book a meeting at 2:30?", "Tuesday."]);
    expect(hour.said[0]).toContain("What day");
    expect(hour.last).toContain("Tuesday at 2:30");
  });

  it("accepts a yes that repeats the time back, instead of calling it an echo", async () => {
    for (const yes of [
      "Yes, that time works for 20 minutes with Morgan.",
      "Yes, Thursday at 10 for 20 minutes with Morgan.",
      "No problem, that works.",
      "Perfect, I'll send the invite.",
      "Okay.",
    ]) {
      const { state } = await talk(town, pending(), [yes]);
      expect(state.endReason, yes).toBe("interview_complete");
    }
  });

  it("does not close on a yes that is about something else, is hedged, or moves the time", async () => {
    for (const line of [
      "Yeah I hear you on the budget.",
      "Yes, and what about security, do you have worries?",
      "Sure, let me check and get back to you.",
      "Yes but not Thursday.",
      "Okay, actually Friday at 2pm is better.",
      "No, that doesn't work.",
      "Um",
      "",
    ]) {
      const { state } = await talk(town, pending(), [line]);
      expect(state.endReason, line).toBeUndefined();
    }
    const moved = await talk(town, pending(), ["Okay, actually Friday at 2pm is better."]);
    expect(moved.last).toContain("Friday at 2pm");
  });

  it("forgets the confirmation once the call moves on", async () => {
    const { state } = await talk(town, pending(), ["No, that doesn't work.", "Yeah, okay."]);
    expect(state.endReason).toBeUndefined();
    expect(state.interview?.confirmPending).toBe(false);
  });

  it("holds the close while an objection it raised is still unanswered", async () => {
    const state = seeded(town, { openBankIds: ["security"], currentBankId: "security" });
    const skipped = await talk(town, state, ["Can we book Thursday at 10am?"]);
    expect(skipped.last).toContain("resident data");
    expect(skipped.state.interview?.confirmPending).toBe(false);
    const handled = await talk(town, skipped.state, [
      "Every resident record is encrypted and access is logged.",
      "Can we book Thursday at 10am?",
    ]);
    expect(handled.last).toContain("confirm");
  });

  it("never closes on an unfinished call, whatever the candidate says", async () => {
    const pool = [
      "Can we book Thursday at 10am?",
      "Yes.",
      "Yeah, sounds good.",
      "Okay.",
      "No.",
      "Friday at 2pm instead.",
      "I can't do Monday at 9am.",
      "What would this cost you?",
      "How many bills do you mail each month?",
      "Resident data is encrypted and access is logged every time.",
      "There is no IT work on your side at all, we handle it.",
      "Your building permit application was approved last week.",
      "Could you repeat that?",
      "",
      "Older residents can stay on paper as long as they like.",
    ];
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom(...pool), { maxLength: 40 }), async (lines) => {
        const { state } = await talk(town, freshInterviewState(town, "s", "Ada", NOW), lines);
        if (state.endReason !== "interview_complete") return;
        const progress = state.interview;
        const final = state.turns[progress?.confirmedTurnIndex ?? -1];
        expect(isAffirmation(final?.candidateText ?? "")).toBe(true);
        expect(progress?.slot?.day).toBeTruthy();
        expect(progress?.slot?.time).toBeTruthy();
        expect(unraisedRequired(town, progress?.raisedBankIds ?? [])).toEqual([]);
        expect(progress?.openBankIds).toEqual([]);
        expect(state.turns[state.turns.length - 2]?.prospect.text).toMatch(/confirm|yes/i);
      }),
      { numRuns: 300 },
    );
  });
});

describe("listening", () => {
  it("raises one concern at a time and waits for a real answer", async () => {
    const { state, said } = await talk(town, freshInterviewState(town, "s", "Ada", NOW), [
      "Hi, this is Ada calling from Harbor Notice.",
      "We help cities send fewer paper utility bills every month.",
      "Okay.",
      "Sure.",
    ]);
    expect(state.interview?.openBankIds).toHaveLength(1);
    expect(state.interview?.raisedBankIds).toHaveLength(2);
    expect(said[2]).not.toBe(said[3]);
  });

  it("lets a candidate mirror the prospect's words but not a played back echo", () => {
    const line = "We already use PayPort for that.";
    expect(isEchoOf("So you already use PayPort.", line)).toBe(false);
    expect(isEchoOf("We already use PayPort for that", line)).toBe(true);
    expect(isEchoOf("use PayPort for that", line)).toBe(true);
    expect(isEchoOf("PayPort", line)).toBe(false);
  });

  it("an echo or a missed transcript never moves the call or loses a pending confirmation", async () => {
    const { state } = await talk(town, pending(), [
      "Just to confirm, Thursday at 10am for 20 minutes",
      { sttError: "stt_timeout" },
      "",
    ]);
    expect(state.endReason).toBeUndefined();
    expect(state.interview?.confirmPending).toBe(true);
    const done = await talk(town, state, ["Yes, confirmed."]);
    expect(done.state.endReason).toBe("interview_complete");
  });

  it("a transcription outage stops the call as our fault, and silence never hangs up", async () => {
    const outage = await talk(
      town,
      freshInterviewState(town, "s", "Ada", NOW),
      Array.from({ length: 6 }, () => ({ sttError: "stt_error" as const })),
    );
    expect(outage.said).toEqual([
      "Sorry, I didn't catch that. Could you say that again?",
      SERVICE_CHECK_LINE,
      SERVICE_END_LINE,
    ]);
    expect(outage.said.join(" ")).not.toMatch(/can't hear you|check your microphone/i);
    expect(outage.state.interview).toMatchObject({ raisedBankIds: [], emptyTurns: 0 });
    expect(transcriptionOutage(outage.state)).toBe(true);
    const silence = await talk(town, freshInterviewState(town, "s", "Ada", NOW), ["", "", ""]);
    expect(silence.state.endReason).toBeUndefined();
    expect(silence.state.interview?.raisedBankIds).toEqual([]);
  });

  it("practice unheard loop escalates across causes and ends at three", async () => {
    const { state, said } = await talk(
      town,
      freshInterviewState(town, "s", "Ada", NOW),
      ["", { sttError: "stt_error" }, "uh", ""],
      new FakeInterviewer(),
      true,
    );
    expect(said).toHaveLength(4);
    expect(said[1]).not.toContain("microphone");
    expect(said[2]).toContain("Check your microphone");
    expect(said[3]).toContain("end this call");
    expect(state.endReason).toBe("prospect_ended");
    expect(state.interview?.emptyTurns).toBe(3);
  });

  it("final unheard turns get a mic check and never hang up", async () => {
    const { state, said } = await talk(town, freshInterviewState(town, "s", "Ada", NOW), [
      "",
      "thank you for watching",
      { sttError: "stt_timeout" },
      "",
    ]);
    expect(said[1]).toContain("Check your microphone");
    expect(said[3]).toContain("Check your microphone");
    expect(state.endReason).toBeUndefined();
    expect(state.interview?.emptyTurns).toBe(3);
  });

  it("speech resets the count of silent turns", async () => {
    const { state } = await talk(town, freshInterviewState(town, "s", "Ada", NOW), [
      "",
      "",
      "Hi, this is Ada from Harbor Notice.",
      "",
      "",
    ]);
    expect(state.endReason).toBeUndefined();
  });

  it("keeps ordinary words like mayor and forms in the conversation", async () => {
    const { said, state } = await talk(town, freshInterviewState(town, "s", "Ada", NOW), [
      "Hi, this is Ada from Harbor Notice.",
      "Would the mayor or council need to approve this?",
      "Residents don't fill in any forms, they just pick paperless bills.",
    ]);
    expect(said.join(" ")).not.toContain("who did you say");
    expect(said[1]).toContain("approve");
    expect(state.turns).toHaveLength(4);
  });

  it("audio about something else never advances the call, in any wording", async () => {
    const start = (
      await talk(town, freshInterviewState(town, "s", "Ada", NOW), ["Hi, Ada from Harbor Notice."])
    ).state;
    for (const line of [
      "Your building permit application was approved last week.",
      "The permit office said the security deposit costs forty dollars.",
      "Parking is closed on Monday while they work on the budget.",
    ]) {
      const { state } = await talk(town, start, [line]);
      expect(state.interview?.raisedBankIds, line).toEqual(start.interview?.raisedBankIds);
      expect(state.interview?.handledBankIds, line).toEqual(start.interview?.handledBankIds);
    }
  });

  it("does not repeat a line word for word when asked the same thing again", async () => {
    const { said } = await talk(town, freshInterviewState(town, "s", "Ada", NOW), [
      "What would this cost you today?",
      "What would this cost you today?",
      "But what would it cost you?",
      "How many bills do you mail each month?",
      "How many bills is it, roughly?",
      "How many bills, though?",
    ]);
    expect(new Set(said).size).toBe(said.length);
    for (const line of said.slice(3)) expect(line).toContain("couple thousand");
  });

  it("vague volume holds in every phrasing of the question", async () => {
    for (const question of [
      "About how many paper utility bills does Centerville mail each month?",
      "What's your bill volume?",
      "How many statements go out?",
      "Roughly what number of bills do you send?",
      "How many bills a month, five thousand?",
    ]) {
      const { last } = await talk(town, freshInterviewState(town, "s", "Ada", NOW), [question]);
      expect(last, question).toBe("I'm not sure. Maybe a couple thousand?");
    }
  });
});

describe("model phrasing inside the server's limits", () => {
  const midCall = () => {
    const state = seeded(town, {
      raisedBankIds: ["current-portal", "security"],
      openBankIds: ["security"],
      currentBankId: "security",
    });
    return state;
  };
  const answer = "Every resident record is encrypted and access is logged.";

  it("keeps a reply that hears the last answer and raises one new concern", async () => {
    const text = "Okay, encrypted and logged, that helps.";
    const { state, last } = await talk(town, midCall(), [answer], saying(text));
    expect(last).toBe(`${text} I can't approve that alone.`);
    expect(state.interview?.openBankIds).toEqual(["cannot-approve"]);
    expect(state.interview?.handledBankIds).toContain("security");
  });

  it("the server, not the model, decides which concern comes next and how it is worded", async () => {
    const text = "My older folks still want a paper bill though.";
    const { state, last } = await talk(town, midCall(), [answer], saying(text));
    expect(last).not.toContain("older");
    expect(last).toContain("I can't approve that alone.");
    expect(state.interview?.raisedBankIds).not.toContain("older-residents");
  });

  it("drops topic dumps, agreements, invented figures, coaching, closes and repeats", async () => {
    const spoken = "How would resident data security work?";
    for (const reply of [
      saying("Older residents want paper, we're too small, and what's the cost?"),
      saying("Alright, that works for me."),
      saying("We mail five thousand bills a month."),
      saying("You should tell me about savings first."),
      saying("Okay then.", "close"),
      saying("How would the resident data security work?"),
      saying("word ".repeat(40)),
    ]) {
      const state = midCall();
      state.turns.push({
        index: 1,
        clientMs: 0,
        candidateText: "x",
        prospect: { lineId: null, text: spoken },
      });
      const { last } = await talk(town, state, [answer], reply);
      expect(last).not.toBe(await reply.next().then((r) => r.text));
      expect(last).toMatch(/^\S+(?: \S+){0,2}\. I can't approve that alone\.$/);
    }
  });

  it("tells the model what was just answered and never hints at booking", async () => {
    const model = saying("Okay, encrypted, that helps.");
    await talk(town, midCall(), [answer], model);
    const grounding = (model.next.mock.calls as unknown as [{ grounding: string }][])[0]?.[0]
      .grounding as string;
    expect(grounding).toContain("just answered your concern about keeping resident data safe");
    expect(grounding).toContain("do not agree to anything, do not mention a meeting");
  });

  it("falls back in time when the model hangs", async () => {
    vi.useFakeTimers();
    const hung: Interviewer = { next: () => new Promise(() => {}) };
    const step = talk(town, midCall(), [answer], hung);
    await vi.advanceTimersByTimeAsync(4000);
    expect((await step).last).toContain("I can't approve that alone.");
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});

describe("a client the code has never heard of", () => {
  const configured = definition(
    "bright-dental-front-desk-sdr",
    [["hello", "What is this regarding?"]],
    {
      opening: "Bright Dental, this is Sam.",
      closing: "Okay, talk then.",
      harness: {
        maxWords: 30,
        strictFigures: true,
        meeting: "a 15 minute demo",
        objections: [
          {
            topic: "has-software",
            label: "the scheduling software we have",
            line: "We already have scheduling software.",
            keywords: ["software", "scheduling"],
          },
          {
            topic: "doctor-decides",
            label: "the doctor making the call",
            line: "The doctor decides on anything like that.",
            keywords: ["doctor", "decides"],
          },
        ],
        onTopicWords: ["dental", "patients", "appointments"],
        offTopicWords: ["pizza"],
      },
    },
  );

  it("runs the same rules from data alone", async () => {
    const { state, said } = await talk(
      configured,
      freshInterviewState(configured, "s", "Ada", NOW),
      [
        "Hi, this is Ada with Smile Reminders.",
        "We cut missed appointments for dental patients by texting them.",
        "It plugs into the scheduling software you already have today.",
        "Your large pizza is ready for pickup.",
        "Happy to include the doctor on a quick look together.",
        "Can we set up a call Tuesday at 2pm?",
        "Yes.",
      ],
    );
    expect(said[3]).toContain("who did you say");
    expect(said[5]).toContain("Tuesday at 2pm for a 15 minute demo");
    expect(state.endReason, said.join("\n")).toBe("interview_complete");
  });

  it("without a harness block it still listens to an ordinary pitch", async () => {
    const { said, state } = await talk(roofing, freshInterviewState(roofing, "s", "Ada", NOW), [
      "Hi, this is Ada with Acme Roofing.",
      "We inspect storm damage for free and handle the insurance claim.",
      "We would be glad to call the landlord directly for you.",
      "Can we book Tuesday at 2pm?",
      "Yes.",
    ]);
    expect(said.join(" ")).not.toContain("who did you say");
    expect(state.endReason).toBe("interview_complete");
  });

  it("lint refuses a definition that cannot work and accepts one that can", () => {
    expect(lintDefinition(configured).errors).toEqual([]);
    expect(lintDefinition(town).errors).toEqual([]);
    const harness = configured.harness;
    if (!harness) throw new Error("fixture");
    const broken = {
      ...configured,
      harness: {
        ...harness,
        objections: [
          { topic: "deaf", label: "x", line: "We are happy as we are.", keywords: ["zebra"] },
          { topic: "agrees", label: "y", line: "Sounds good, that works.", keywords: ["works"] },
        ],
      },
    };
    const errors = lintDefinition(broken).errors.join("\n");
    expect(errors).toContain("deaf");
    expect(errors).toContain("early_agreement");
    expect(() => parseDefinition("bad", { harness: { objections: [] } })).toThrow();
  });
});

describe("times as people say them", () => {
  it("reads day and hour, and leaves numbers that are not hours alone", () => {
    const cases: [string, object][] = [
      ["Thursday at 10am", { day: "Thursday", time: "10am" }],
      ["Tuesday at ten thirty", { day: "Tuesday", time: "ten thirty" }],
      ["tomorrow at 2:30 p.m. works", { day: "tomorrow", time: "2:30 pm" }],
      ["Friday around noon", { day: "Friday", time: "noon" }],
      ["at 20 minutes a month", {}],
      ["I have 30 seconds", {}],
      ["not Thursday, Friday at 2pm", { day: "Friday", time: "2pm" }],
      ["I'm not free at 3pm on Monday", {}],
      ["about 5000 bills", {}],
    ];
    for (const [text, slot] of cases) expect(spokenSlot(text), text).toEqual(slot);
  });
});

describe("ordinary ways a candidate talks", () => {
  const facing = (id: string) => {
    const item = scenarioFor(town).objections.find((entry) => entry.topic === id);
    const state = seeded(town, { openBankIds: [id], currentBankId: id });
    state.turns.push({
      index: 1,
      clientMs: 0,
      candidateText: "x",
      prospect: { lineId: null, text: item?.line ?? "" },
    });
    return state;
  };

  it.each([
    "Why don't we schedule 20 minutes with Morgan on Thursday at 10am?",
    "I know you don't have much time, so let's book 20 minutes for Thursday at 10am.",
    "Why don't we meet Thursday at 10am?",
    "No pressure, but can we book Thursday at 10am?",
    "Can't we meet Thursday at 10am?",
    "It won't take long. Can we meet Thursday at 10 o'clock?",
  ])("takes a polite ask as an ask: %s", async (line) => {
    const { last } = await talk(town, seeded(town), [line]);
    expect(last).toMatch(/^Just to confirm, Thursday at 10/);
  });

  it.each([
    "I don't want to schedule a meeting.",
    "There's no need for a meeting.",
    "Let's not book anything, I can't meet.",
    "You don't need to book a meeting.",
    "No, I don't want the call.",
    "You know I don't want to meet.",
    "You don't want to meet.",
    "You don't have to meet with us.",
    "You know we can't meet.",
    "You know I don't want the call.",
    "You don't want this call.",
  ])("still hears a real refusal: %s", async (line) => {
    const { state, last } = await talk(town, seeded(town), [line]);
    expect(last).toMatch(/no meeting/i);
    expect(state.interview?.confirmPending).toBe(false);
  });

  it.each([
    "This is not a sales call, I promise.",
    "It's not a long call, just fifteen minutes.",
    "You don't need to call around anymore, you just call our one number.",
    "You never have to call three different people again.",
    "On a weekend there's no one to call.",
    "I know you were not expecting this call.",
    "You don't want to call around all day.",
    "You don't have to call anyone else.",
    "You never have to meet with three different vendors.",
    "You don't need to meet another repair guy.",
    "You don't want a call center answering for you.",
    "You know nobody likes to call around for quotes.",
  ])("does not hear a refusal in: %s", async (line) => {
    const { last } = await talk(town, seeded(town), [line]);
    expect(last).not.toMatch(/no meeting/i);
  });

  it.each([
    "Our team will take care of everything for you.",
    "You have a great shop, and we help shops like yours.",
    "We have a great program for a place like yours.",
    "You can say goodbye to calling around.",
    "We have a nice morning spot on Thursday.",
  ])("does not hang up on: %s", async (line) => {
    const { state } = await talk(town, seeded(town), [line]);
    expect(state.endReason).toBeUndefined();
  });

  it.each([
    "Okay, take care.",
    "Have a great day!",
    "Have a good one.",
    "Have a nice rest of your day.",
    "Goodbye.",
  ])("still hears a goodbye: %s", async (line) => {
    const { state } = await talk(town, seeded(town), [line]);
    expect(state.endReason).toBe("prospect_ended");
  });

  it("knows its own address read back as all one word", () => {
    const own = "pat@fernhilllinen.com";
    expect(saysAddress("So that's Pat, at fernhill linen, all one word, dot com.", own)).toBe(true);
    expect(saysAddress("Matt, at fernhill linen, all one word, dot com.", own)).toBe(false);
  });

  it.each(["10 o'clock.", "10.", "Ten.", "10 in the morning.", "Let's say 10."])(
    "hears the hour in an answer to what time: %s",
    async (line) => {
      const { last } = await talk(town, seeded(town), [
        "Can we book 20 minutes on Thursday?",
        line,
      ]);
      expect(last).toMatch(/^Just to confirm, Thursday at (?:10|ten)/i);
    },
  );

  it.each([
    "Yes, I'll see you then.",
    "Yes, Thursday at 10 works and I won't keep you long.",
    "Yes, Thursday, December 3rd at 10am.",
    "Yes, looking forward to it, thank you so much.",
    "Thursday at 10 works.",
    "Yes, Thursday morning at 10.",
  ])("takes a clear yes: %s", async (line) => {
    expect((await talk(town, pending(), [line])).state.endReason).toBe("interview_complete");
  });

  it.each([
    "Thursday at 10?",
    "Yes, but Friday at 10 is better.",
    "I'll see if Thursday at 10 works.",
    "Thursday at 10 doesn't work.",
  ])("does not take this for a yes: %s", async (line) => {
    expect((await talk(town, pending(), [line])).state.endReason).toBeUndefined();
  });

  it.each([
    [
      "current-portal",
      "What we do is sit alongside PayPort, so nothing changes for your residents.",
    ],
    ["older-residents", "When older residents want paper, they keep getting paper."],
    ["security", "We meet the same security standards as the banks and everything is encrypted."],
    ["security", "Everything is encrypted and we never sell resident data. Does that make sense?"],
    [
      "cannot-approve",
      "That's fine, we give you a one page summary for the council, so can we meet Thursday at 10am?",
    ],
  ])("credits a real answer about %s: %s", async (id, line) => {
    const { state } = await talk(town, facing(id), [line]);
    expect(state.interview?.handledBankIds).toContain(id);
    expect(state.interview?.openBankIds).toEqual([]);
  });
});

describe("the model judges an answer, the server keeps the script", () => {
  const { definitions, calls } = loadCalls(SYNTHETIC_CALLS);
  const cafe = definitions.get("test-cafe-sdr");
  const lines = calls.find((call) => call.id === "cafe-full")?.lines ?? [];
  if (!cafe) throw new Error("fixture");
  const judged = (
    action: "follow_up" | "next_question",
    text = "Okay, only the heavy stuff, I see.",
  ) =>
    talk(
      cafe,
      freshInterviewState(cafe, "s", "Ada", NOW),
      [
        ...lines.slice(0, 2),
        "Your people would be out the door when the shop shuts, every single day.",
      ],
      saying(text, action),
    );

  it("takes a good answer in words no keyword list has", async () => {
    const { state, last } = await judged("next_question");
    expect(state.interview?.handledBankIds).toEqual(["own-washer"]);
    expect(last).not.toContain("machine");
  });

  it("stays on the concern when the model says it was dodged, and says it heard", async () => {
    const { state, last } = await judged("follow_up");
    expect(state.interview?.handledBankIds).toEqual([]);
    expect(last).toBe(
      "Okay, only the heavy stuff, I see. There's a machine behind the kitchen and it does the job.",
    );
  });

  it.each([
    "You've convinced me.",
    "I'm sold.",
    "That actually sounds great, I'm in.",
    "I'm the owner, I can sign for it.",
    "The staff would love that.",
    "Is it free?",
    "We pay 80 dollars a week for soap now.",
    "We wash fifty aprons a week.",
    "Maria handles the washing.",
    "Okay. Maria handles the washing.",
  ])("never lets the model say: %s", async (text) => {
    const { last } = await judged("follow_up", text);
    expect(last).not.toContain(text);
    expect(last).toContain("There's a machine behind the kitchen and it does the job.");
  });
});
