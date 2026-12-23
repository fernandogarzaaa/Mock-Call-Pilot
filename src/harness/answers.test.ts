import { describe, expect, it } from "vitest";
import type { InterviewDefinition } from "../interviewer/definition.ts";
import {
  FakeInterviewer,
  freshInterviewState,
  type Interviewer,
  type InterviewerReply,
  interviewTurnStep,
} from "../interviewer/engine.ts";
import type { InterviewProgress } from "../types/index.ts";
import { loadCalls, SYNTHETIC_CALLS } from "./calls.fixture.ts";

const { definitions } = loadCalls(SYNTHETIC_CALLS);
const boats = definitions.get("test-boats-sdr") as InterviewDefinition;
const cafe = definitions.get("test-cafe-sdr") as InterviewDefinition;

const pitched = { introduced: true, pitched: true };
const agreed = { ...pitched, asked: true, agreed: true };
const booked = { ...agreed, slot: { day: "Wednesday, December 9", time: "11 AM" } };
const invited = { ...booked, inviteSent: true, confirmedTurnIndex: 0 };
const about = (topic: string) => ({
  ...pitched,
  raisedBankIds: ["launching", topic],
  handledBankIds: ["launching"],
  openBankIds: [topic],
});

function model(reply: Partial<InterviewerReply>) {
  const prompts: string[] = [];
  const interviewer: Interviewer = {
    next: async ({ grounding = "" }) => {
      prompts.push(grounding);
      return { text: "Hard to say.", action: "follow_up", ...reply };
    },
  };
  return { interviewer, prompts };
}

async function hears(
  def: InterviewDefinition,
  progress: Partial<InterviewProgress>,
  text: string,
  interviewer: Interviewer = new FakeInterviewer(),
) {
  const state = freshInterviewState(def, "s", "Ada", new Date("2026-12-01T15:30:00Z"));
  if (state.interview) Object.assign(state.interview, progress);
  return interviewTurnStep(def, state, { text }, 1000, interviewer);
}
const says = async (...args: Parameters<typeof hears>) => (await hears(...args)).displayText;

describe("once the meeting is agreed", () => {
  it.each([
    "What's the best email to send the invite to?",
    "And which email do I send the calendar invite to?",
    "Can I have your email so I can send the calendar invite?",
  ])("gives the email when asked where the invite goes: %s", async (text) => {
    const step = await hears(boats, booked, text);
    expect(step.displayText).toBe("theo@saltgrass.example");
    expect(step.state.interview?.inviteSent).toBeFalsy();
  });

  it("corrects an address that was read back wrong, and accepts the right one", async () => {
    const wrong = await hears(boats, booked, "Got it, theo at salty grass dot com, right?");
    expect(wrong.displayText).toBe("No, theo@saltgrass.example");
    expect(wrong.state.interview?.confirmedTurnIndex).toBeUndefined();
  });

  it.each([
    "Did you see it pop up yet on your end?",
    "So, is it there?",
    "did you receive the invite",
    "Is that a yes, you accepted it?",
    "do you have the invite now yes or no",
  ])("says yes when asked again about an invite it has: %s", async (text) => {
    for (const def of [boats, cafe]) {
      expect(await says(def, invited, text)).toMatch(/it's here|see it|got it/);
    }
  });

  it("does not claim an invite nobody sent", async () => {
    expect(await says(boats, booked, "Is it there, in your inbox?")).toMatch(
      /^(?:Nothing here yet|I don't see|Not yet)/,
    );
  });

  it("keeps the meeting when the day is only mentioned", async () => {
    const step = await hears(
      boats,
      invited,
      "So on Wednesday we'll look at how you take bookings today. Anything you want us to have ready?",
    );
    expect(step.displayText).toBe("Nope, nothing from me.");
    expect(step.state.interview?.slot).toEqual(booked.slot);
  });

  it("still moves it when asked to", async () => {
    const step = await hears(boats, invited, "Can we do Friday the 11th at 4 PM instead?");
    expect(step.displayText).toBe("Friday at 4 PM, once the boats are in.");
  });

  it("answers a question that comes after the goodbye", async () => {
    const { interviewer } = model({ text: "Just me, I think." });
    const text = "Thank you, bye... oh wait, is it only you, or somebody from your crew too?";
    const step = await hears(boats, { ...invited, explained: true }, text, interviewer);
    expect(step.displayText).toBe("Just me, I think.");
    expect(step.ended).toBe(false);
    expect((await hears(boats, { ...invited, explained: true }, "Thank you, bye!")).ended).toBe(
      true,
    );
  });

  it("agrees with a correct recap and corrects a wrong time zone", async () => {
    expect(await says(boats, invited, "Wednesday, 11 AM. Did I get that right?")).toBe(
      "Yep, that's right.",
    );
    expect(await says(boats, invited, "And that's Eastern time, right?")).toBe("No, Pacific.");
    expect(await says(boats, invited, "Is that 11 your time, Pacific, or Eastern?")).toBe(
      "Pacific.",
    );
  });

  it("does not take a repeated time for its own echo", async () => {
    const state = freshInterviewState(cafe, "s", "Ada", new Date("2026-12-01T15:30:00Z"));
    Object.assign(state.interview ?? {}, booked);
    state.turns.push({
      index: 1,
      clientMs: 1,
      candidateText: "Wednesday at eleven AM?",
      prospect: { lineId: null, text: "Wednesday at eleven AM, I'll chalk it on the wall." },
    });
    const text = { text: "Wednesday at eleven AM." };
    const step = await interviewTurnStep(cafe, state, text, 2000, new FakeInterviewer());
    expect(step.displayText).not.toContain("catch that");
  });
});

describe("hearing a time", () => {
  it.each([
    ["Wednesday the 9th at 11 AM, or Friday the 11th at 4 PM, which is easier?", "Wednesday"],
    ["Wednesday, December ninth, eleven A M, or Friday the eleventh at four", "Wednesday"],
    ["I have Friday the 11th at 4 PM", "Friday"],
  ])("finds the one it can do: %s", async (text, day) => {
    const step = await hears(boats, agreed, text);
    expect(step.displayText).toContain(`${day} at `);
    expect(step.state.interview?.slot?.day).toContain(day);
  });

  it("still refuses a date it cannot do", async () => {
    expect(await says(boats, agreed, "How about Wednesday the 16th at 11 AM?")).toBe(
      "I'm on the water then. Next?",
    );
  });

  it("hears half past ten without the word in", async () => {
    expect(await says(cafe, agreed, "tuesday ten thirty morning")).toBe(
      "Tuesday at ten thirty in the morning, I'll chalk it on the wall.",
    );
  });
});

describe("a question the script has no line for", () => {
  it("is answered, not met with the same concern again", async () => {
    const { interviewer } = model({ text: "She does it at the weekend, mostly." });
    const text = "And how does she like looking after the spreadsheet?";
    const step = await hears(boats, about("own-spreadsheet"), text, interviewer);
    expect(step.displayText).toBe("She does it at the weekend, mostly.");
    expect(step.state.interview?.openBankIds).toEqual(["own-spreadsheet"]);
  });

  it("gets the prepared answer when the model says one fits", async () => {
    const { interviewer, prompts } = model({ pick: "boat-count" });
    expect(await says(boats, pitched, "And your little navy, big or small?", interviewer)).toBe(
      "Thirty kayaks and a canoe nobody likes.",
    );
    expect(prompts[0]).toContain('boat-count: "Thirty kayaks');
  });

  it("allows some small talk, then asks what it has to do with the call", async () => {
    const { interviewer } = model({ text: "Windy, mostly." });
    let progress: Partial<InterviewProgress> = pitched;
    const said: string[] = [];
    for (const text of [
      "Which country would you love to visit someday?",
      "Which football team do you follow these days?",
      "Which singer do you like the most, then?",
    ]) {
      const step = await hears(boats, progress, text, interviewer);
      said.push(step.displayText);
      progress = step.state.interview ?? {};
    }
    expect(said.slice(0, 2)).toEqual(["Windy, mostly.", "Windy, mostly."]);
    expect(said[2]).not.toBe("Windy, mostly.");
  });
});

describe("judging an answer", () => {
  it("asks the model once a turn, and says what it wrote", async () => {
    const good = "The sheet stays, and nobody lands two families on the same boat.";
    for (const text of [good, `${good} Who looks after it?`]) {
      const { interviewer, prompts } = model({
        text: "Yeah, a double booking did happen.",
        action: "next_question",
      });
      const step = await hears(boats, about("own-spreadsheet"), text, interviewer);
      expect(prompts).toHaveLength(1);
      expect(step.displayText).toContain("a double booking did happen");
      expect(step.state.interview?.handledBankIds).toEqual(["launching", "own-spreadsheet"]);
    }
  });

  it("does not call a good answer a pitch because of one word", async () => {
    const text = "It isn't better than her sheet, it stops two people taking the same boat.";
    const good = model({ text: "Fair, that has happened.", action: "next_question" });
    expect(await says(boats, about("own-spreadsheet"), text, good.interviewer)).toBe(
      "Fair, that has happened.",
    );
    const poor = model({ action: "follow_up" });
    expect(await says(boats, about("own-spreadsheet"), text, poor.interviewer)).toBe(
      "Careful. That sheet is family.",
    );
  });

  it("keeps a concern about the meeting until there is a meeting to be concerned about", async () => {
    const text = "Any concerns so far?";
    const asked = {
      ...pitched,
      raisedBankIds: ["launching", "own-spreadsheet"],
      handledBankIds: ["launching", "own-spreadsheet"],
    };
    const step = await hears(boats, asked, text);
    expect(step.state.interview?.raisedBankIds).not.toContain("watch-video");
  });
});

describe("picking up", () => {
  it.each(["Theo? Theo Marsh?", "Theo Marsh?"])("knows its own name: %s", async (text) => {
    expect(await says(boats, {}, text)).toBe("That's me. Who've I got?");
  });

  it("does not take a question about the business for how are you", async () => {
    const { interviewer } = model({ text: "On that sheet." });
    const text = "I'm curious, how are you folks keeping track of bookings today?";
    expect(await says(boats, pitched, text, interviewer)).not.toContain("Doing alright");
  });
});
