import { describe, expect, it, vi } from "vitest";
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
import { stripUncertaintyFiller, transcriptionOutage } from "./conversation.ts";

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

describe("uncertainty filler after a real answer", () => {
  it("strips the Prod36 concern lead so the bank line is not doubled", () => {
    expect(
      stripUncertaintyFiller(
        "I don't know, whatever matters for a crew hauling on county roads, I guess. Keep it short, I won't read a novel.",
      ),
    ).toBe(
      "Whatever matters for a crew hauling on county roads. Keep it short, I won't read a novel.",
    );
  });

  it("strips the Prod36 confirm tail", () => {
    expect(
      stripUncertaintyFiller(
        "Whoa, hold on now. I didn't agree to Thursday or anything else, so don't go sending invites I never said yes to. Yeah, I don't know. I'm not sure about that.",
      ),
    ).toBe(
      "Whoa, hold on now. I didn't agree to Thursday or anything else, so don't go sending invites I never said yes to.",
    );
  });

  it("keeps a genuine unknown when nothing else is said", () => {
    expect(stripUncertaintyFiller("I don't know.")).toBe("I don't know.");
    expect(stripUncertaintyFiller("I'm not sure about that one.")).toBe(
      "I'm not sure about that one.",
    );
  });

  it("keeps substantive uncertainty about a named thing", () => {
    const text = "I don't know what that misses, honestly. We hardly look at it.";
    expect(stripUncertaintyFiller(text)).toBe(text);
  });
});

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
      expect(await says(def, invited, text)).toMatch(/it's here|see it|got it|accept/);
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

describe("ordinary sentences after the booking", () => {
  it.each([
    "You should get an email from Ravi with the calendar invite.",
    "I got your email address, so I'm sending the invite now.",
  ])("hears that the invite is on its way: %s", async (text) => {
    const step = await hears(cafe, booked, text);
    expect(step.state.interview?.confirmedTurnIndex).toBe(1);
  });

  it.each([
    "You won't be the first shop we've helped, so don't worry.",
    "I don't want to take more of your time today.",
    "Ravi can't stay past 11:30, by the way.",
    "You keep the notes even if you never call us again.",
  ])("does not cancel anything: %s", async (text) => {
    const { state } = await hears(boats, invited, text);
    expect(state.interview).toMatchObject({ agreed: true, slot: booked.slot });
  });

  it("still gives up a time the candidate withdraws", async () => {
    const step = await hears(boats, invited, "Wednesday at 11 AM doesn't work for Ravi, sorry.");
    expect(step.displayText).toBe("Alright. What would work instead?");
  });

  it("does not correct somebody else's address, or recite its own unasked", async () => {
    const theirs = await says(boats, booked, "It comes from ravi at tidebook dot com.");
    expect(theirs).not.toContain("theo@");
    const { interviewer } = model({ text: "It is blowing." });
    const check = "Please check your email and hit accept. How's the wind over there?";
    expect(await says(boats, { ...booked, inviteSent: true }, check, interviewer)).toBe(
      "My pocket buzzed. I pressed yes. It is blowing.",
    );
  });

  it.each(["Yep, just got the invite.", "Actually, I think I'll pass on this.", "Friday at noon."])(
    "does not let the model change what was booked: %s",
    async (text) => {
      const { interviewer } = model({ text });
      const asks = "Anything on your mind about the day itself, or the crew?";
      expect(await says(boats, booked, asks, interviewer)).not.toContain(text);
    },
  );

  it("keeps the answer when the model adds a question", async () => {
    const { interviewer } = model({ text: "Seals, mostly. Do you kayak?" });
    const asks = "What do people like to see out there on the water?";
    expect(await says(boats, invited, asks, interviewer)).toBe("Seals, mostly.");
  });
});

describe("hearing a time", () => {
  it("does not mix up two offers, or take a number of openings for an hour", async () => {
    expect(await says(cafe, agreed, "thursday ten or um friday two pm")).toBe(
      "Thursday at ten, I'll chalk it on the wall.",
    );
    expect(await says(cafe, agreed, "I have two afternoon slots, Tuesday or Wednesday")).toBe(
      "What time on Tuesday?",
    );
  });

  it("remembers the times offered before the last concern", async () => {
    const offer =
      "Sure, it hangs on a hook. Tuesday at 10 AM or Thursday at 2 PM, which is easier?";
    const last = { ...pitched, raisedBankIds: ["own-washer", "moving-soon"] };
    const done = { ...last, handledBankIds: ["own-washer", "moving-soon"], openBankIds: [] };
    const first = await hears(cafe, done, offer);
    expect(first.state.interview?.agreed).toBeFalsy();
    const { interviewer } = model({ text: "Right.", action: "next_question" });
    const second = await hears(
      cafe,
      first.state.interview ?? {},
      "We tag every towel and count them both ways, and there is no bin at all.",
      interviewer,
    );
    expect(second.displayText).toContain("Go on then, come and measure. Tuesday at 10 AM");
  });

  it("answers the time zone and still picks a time", async () => {
    const text =
      "Wednesday the 9th at 11 or Friday the 11th at 4, you pick. Is that Eastern for you?";
    expect(await says(boats, agreed, text)).toBe(
      "Wednesday at 11 AM, once the boats are in. No, Pacific.",
    );
    expect(await says(boats, agreed, "What time zone are you in?")).toBe("Pacific.");
  });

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
  it("raises the concern that is due after a pitch that ends in a question", async () => {
    const { interviewer } = model({ text: "Some days." });
    const text = "We make a booking page for small tour shops. Do you get two parties at once?";
    const shown = { ...pitched, raisedBankIds: ["launching"], handledBankIds: ["launching"] };
    expect(await says(boats, shown, text, interviewer)).toBe(
      "Some days. My daughter built us a spreadsheet for that.",
    );
  });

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

describe("a reply to the whole turn", () => {
  const LONG =
    "We make a booking page for small tour shops, and it stops two families landing on one boat. My brother runs a kayak shop, so I know the morning rush.";

  it("reacts before a prepared line that would ignore most of what was said", async () => {
    const text = "A kayak shop, huh, then you know what our mornings look like.";
    const { interviewer, prompts } = model({ text });
    const shown = { introduced: true };
    const plain = await says(boats, shown, LONG);
    expect(await says(boats, shown, LONG, interviewer)).toBe(`${text} ${plain}`);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(plain);
    expect(prompts[0]).toContain("not only the last sentence");
  });

  it("says the prepared line alone after a quick remark, or when there is nothing to add", async () => {
    const quick = model({ text: "Kayaks, huh." });
    const short = "We make a booking page for tour shops.";
    expect(await says(boats, { introduced: true }, short, quick.interviewer)).toBe(
      await says(boats, { introduced: true }, short),
    );
    expect(quick.prompts).toHaveLength(0);
    const none = model({ text: "None." });
    expect(await says(boats, { introduced: true }, LONG, none.interviewer)).toBe(
      await says(boats, { introduced: true }, LONG),
    );
  });

  it("keeps the good start of a reply when a later sentence breaks the rules", async () => {
    const start = "Mornings are the worst of it, and the phone never stops.";
    const { interviewer } = model({ text: `${start} We lose 400 dollars a week on it.` });
    const said = await says(boats, { introduced: true }, LONG, interviewer);
    expect(said).toContain(start);
    expect(said).not.toContain("400");
  });

  it("does not wait long for words it can do without", async () => {
    vi.useFakeTimers();
    const slow: Interviewer = { next: () => new Promise(() => {}) };
    const reply = says(boats, { introduced: true }, LONG, slow);
    await vi.advanceTimersByTimeAsync(2000);
    vi.useRealTimers();
    expect(await reply).toBe(await says(boats, { introduced: true }, LONG));
  });
});

describe("a prepared answer to part of a longer turn", () => {
  const heard = {
    ...pitched,
    raisedBankIds: ["launching", "own-spreadsheet"],
    handledBankIds: ["launching", "own-spreadsheet"],
  };
  const asks =
    "I was reading about your shop this morning. And your little navy, is it big or small, and who paints the hulls when they get scratched?";

  it("is followed by what it leaves out", async () => {
    const { interviewer } = model({
      pick: "boat-count",
      text: "My nephew does the painting, badly.",
    });
    expect(await says(boats, heard, asks, interviewer)).toBe(
      "Thirty kayaks and a canoe nobody likes. My nephew does the painting, badly.",
    );
  });

  it("stands alone when the rest only says it again", async () => {
    const { interviewer } = model({
      pick: "boat-count",
      text: "We have thirty kayaks and a canoe that nobody likes.",
    });
    expect(await says(boats, heard, asks, interviewer)).toBe(
      "Thirty kayaks and a canoe nobody likes.",
    );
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

it("still sees a speech-to-text outage when the prospect filled a silence in between", () => {
  const state = freshInterviewState(boats, "s", "Ada", new Date("2026-12-01T15:30:00Z"));
  const turn = { clientMs: 1, candidateText: "", prospect: { lineId: null, text: "Hello?" } };
  state.turns.push(
    { ...turn, index: 1, fallbackCause: "stt_error" },
    { ...turn, index: 2, silent: true },
    { ...turn, index: 3, fallbackCause: "stt_error" },
  );
  expect(transcriptionOutage(state)).toBe(true);
});

describe("the last slips from the replayed calls", () => {
  it.each(["Wednesday the 9th at 11, Central", "Friday the 11th at 4 Central"])(
    "hears a time zone, not an amount in cents: %s",
    async (when) => {
      const step = await hears(boats, pitched, `Can I get you ten minutes, ${when}?`);
      expect(boats.harness?.figures?.lines).not.toContain(step.displayText);
      expect(step.state.interview?.figureTurns ?? 0).toBe(0);
    },
  );

  it("still doubts a real amount", async () => {
    const step = await hears(boats, pitched, "It's only 85 cents a booking.");
    expect(step.state.interview?.figureTurns).toBe(1);
  });

  it("does not accept an invite that went to the wrong address", async () => {
    const step = await hears(
      boats,
      booked,
      "So that's theo at salty grass dot com. I just sent it. Can you open it and hit accept?",
    );
    expect(step.displayText).toBe("No, theo@saltgrass.example");
    expect(step.state.interview?.inviteSent).toBeFalsy();
  });

  it("does not call an address right when it cannot follow it", async () => {
    const text =
      "Let me read that back, theo at salty grass, all one word, dot com. Is that right?";
    expect(await says(boats, booked, text)).toBe("No, theo@saltgrass.example");
  });

  it("gives the email when it is asked for in the middle of a sentence", async () => {
    const text = "okay. i will send you invite in the email, what is your email sir";
    const step = await hears(boats, booked, text);
    expect(step.displayText).toBe("theo@saltgrass.example");
    expect(step.state.interview?.inviteSent).toBeFalsy();
  });

  it("says it accepted when asked about accepting", async () => {
    expect(await says(boats, invited, "so you accept already sir? or not yet")).toMatch(/accept/i);
  });

  it("answers the question asked, not the words around it", async () => {
    const text = "I know you have people on the dock. So how many boats are out there?";
    const line = await says(boats, { ...pitched, raisedBankIds: ["launching"] }, text);
    expect(line).toContain("Thirty kayaks");
    expect(line).not.toContain("Four guides");
  });

  it("moves the meeting when the caller corrects the day", async () => {
    const text = "Wait, sorry, wrong day, I meant Friday the 11th at 4 PM.";
    const step = await hears(boats, invited, text);
    expect(step.displayText).toBe("Friday at 4 PM, once the boats are in.");
    expect(await says(boats, pitched, "Oh, sorry, wrong number.")).toMatch(/trying to reach/);
  });

  describe("an address with another ending", () => {
    const written = (address: string) =>
      JSON.parse(
        JSON.stringify(boats).replaceAll("theo@saltgrass.example", address),
      ) as InterviewDefinition;

    it.each([
      ["theo@saltgrass.edu", "So that's theo@saltgrass.edu, right?"],
      ["theo@saltgrass.edu", "So that's theo at saltgrass dot edu, right?"],
      ["theo@saltgrass.io", "That's theo at saltgrass dot i o, correct?"],
      ["theo@saltgrass.co.uk", "theo@saltgrass.co.uk, is that right?"],
      ["theo-b@salt-grass.ai", "theo dash b at salt dash grass dot ai, right?"],
      ["theo@saltgrass.edu", "So that's th eo at saltgrass dot edu, right?"],
      ["theo@saltgrass.edu", "Um, theo, at saltgrass dot edu, right?"],
      ["theo.reed@saltgrass.edu", "So theo dot reed at saltgrass dot edu, right?"],
      ["frontdesk@saltgrass.edu", "That's front desk at saltgrass dot edu, right?"],
      ["info2@saltgrass.edu", "So info 2 at saltgrass dot edu, right?"],
      ["theo@saltgrass.edu", "I have theo@saltgrass.edu, is that right?"],
      ["theo@saltgrass.edu", "Is it theo@saltgrass.edu?"],
      ["theo@saltgrass.edu", "I'm sending it to theo at saltgrass dot edu, right?"],
      ["theo@saltgrass.edu", "So that's t h e o at saltgrass dot edu, right?"],
    ])("%s is right when read back: %s", async (address, text) => {
      expect(await says(written(address), booked, text)).toMatch(/right|yep|yes/i);
      expect(await says(written(address), booked, text)).not.toMatch(/^No/);
    });

    it.each([
      ["theo@saltgrass.edu", "So theo at saltgrass dot com, right?"],
      ["theo@saltgrass.edu", "theo at salty grass dot edu, right?"],
      ["theo@saltgrass.com", "So theo at saltgrass dot co, right?"],
      ["theo@saltgrass.co", "theo at saltgrass dot co dot uk, right?"],
      ["theo@saltgrass.edu", "So that's not-theo@saltgrass.edu, right?"],
      ["theo@saltgrass.edu", "I have mtheo@saltgrass.edu, is that right?"],
      ["theo@saltgrass.edu", "So that's m theo at saltgrass dot edu, right?"],
      ["theo@saltgrass.edu", "So that's theo dash m theo at saltgrass dot edu, right?"],
      ["reed@saltgrass.edu", "So that's theo dot reed at saltgrass dot edu, right?"],
    ])("%s is corrected when read back wrong: %s", async (address, text) => {
      expect(await says(written(address), booked, text)).toBe(`No, ${address}`);
    });

    it("does not take a website for a wrong address", async () => {
      const text = "You can see how it works at tideboard.io before we talk, right?";
      expect(await says(written("theo@saltgrass.io"), booked, text)).not.toMatch(/^No/);
    });
  });
});

describe("times offered as a statement", () => {
  const ready = {
    ...pitched,
    raisedBankIds: cafe.harness?.objections.map((objection) => objection.topic) ?? [],
    handledBankIds: cafe.harness?.objections.map((objection) => objection.topic) ?? [],
  };

  it.each([
    [{ asked: true }, "I had Tuesday at ten in the morning, or Wednesday at two in the afternoon."],
    [
      {},
      "I have Tuesday at ten, or Wednesday at two in the afternoon. Which one's easier for you?",
    ],
  ])("picks one of them (%j): %s", async (progress, line) => {
    const { state } = await hears(cafe, { ...ready, ...progress }, line);
    expect(state.interview?.agreed).toBe(true);
    expect(state.interview?.slot?.day).toMatch(/tuesday/i);
  });

  it("still waits for an answer to an open concern", async () => {
    const open = { ...about("own-washer"), asked: true };
    const { state } = await hears(cafe, open, "I had Tuesday at ten, or Wednesday at two.");
    expect(state.interview?.agreed).toBeFalsy();
  });
});

it("keeps the agreed day when another day comes up in passing", async () => {
  const { state } = await hears(
    cafe,
    { ...agreed, slot: { day: "Wednesday", time: "ten" }, inviteSent: true },
    "So that's Wednesday at ten, Central time. Thank you so much, and have fun with the kids on Saturday!",
  );
  expect(state.interview?.slot).toEqual({ day: "Wednesday", time: "ten" });
});

it("still moves the meeting when asked to", async () => {
  const { state } = await hears(
    cafe,
    { ...agreed, slot: { day: "Wednesday", time: "11 AM" } },
    "Sorry, instead of Wednesday at eleven, could we do Thursday at two in the afternoon?",
  );
  expect(state.interview?.slot?.day).toMatch(/thursday/i);
});

describe("another time offered beside the agreed one", () => {
  const set = { ...agreed, slot: { day: "Wednesday", time: "ten" }, inviteSent: true };

  it.each([
    ["Wednesday at ten works, but Thursday at two would work better.", "Thursday", "two"],
    ["Wednesday at ten is fine, but I'd prefer Thursday at two.", "Thursday", "two"],
    ["I know we said Wednesday at ten, but let's do Thursday at two.", "Thursday", "two"],
    ["We said Wednesday at ten, but could you do Friday at three?", "Friday", "three"],
    ["We have Wednesday at ten, but I only have Thursday at two now.", "Thursday", "two"],
    ["Thursday at two would be better, I know we said Wednesday at ten.", "Thursday", "two"],
    ["Wednesday at ten works, but Thursday would be easier.", "Thursday", "ten"],
    ["Wednesday at ten works, though Friday at one suits me better.", "Friday", "one"],
    ["Wednesday at ten works, but would Thursday at two be better for you?", "Thursday", "two"],
    [
      "Wednesday at ten works, but 2 in the afternoon would work better.",
      "Wednesday",
      "2 in the afternoon",
    ],
  ])("moves the meeting: %s", async (line, day, time) => {
    const { state } = await hears(cafe, set, line);
    expect(state.interview?.slot).toEqual({ day, time });
  });

  it.each([
    "So that's Wednesday at ten. Have fun with the kids on Saturday!",
    "Great, Wednesday at ten. I'll call you Tuesday at nine to remind you.",
    "Wednesday at ten it is. We'll send a reminder on Tuesday at nine.",
    "You're set for Wednesday at ten. My colleague calls on Monday at three.",
    "So Wednesday at ten is better than Thursday at two, right?",
    "I offered Thursday at two, and you picked Wednesday at ten.",
    "Wednesday at ten. Enjoy the game on Friday!",
    "Wednesday at ten still works, or Thursday at two if you prefer.",
    "So Wednesday at ten. Better rest up on Saturday!",
  ])("keeps the meeting: %s", async (line) => {
    const { state } = await hears(cafe, set, line);
    expect(state.interview?.slot).toEqual({ day: "Wednesday", time: "ten" });
  });
});

it("answers as soon as the words are written, without waiting for the rest of the reply", async () => {
  const pitch =
    "We pick up dirty aprons and towels from bakeries, launder them overnight and hang them back on your hooks by dawn.";
  const slow: Interviewer = {
    next: (_input, onSpoken) => {
      onSpoken?.("Overnight,", false);
      onSpoken?.("Overnight, huh.", true);
      return new Promise(() => {});
    },
  };
  expect(await says(cafe, { introduced: true }, pitch, slow)).toBe(
    "Overnight, huh. We wash everything here, in the back.",
  );
});

describe("each thing is said once in a turn", () => {
  const asks =
    "We take the heavy stuff and the oven cloths too, so your machine only sees light work. How many loads a night are you doing right now?";
  const baskets = "Couple of baskets a night, if I had to guess.";
  const times = (line: string, text: string) => text.split(line).length - 1;
  const verdict = (action: InterviewerReply["action"], text: string, pick = "load-size") =>
    model({ action, text, pick }).interviewer;

  it("does not give a prepared answer twice when the AI picked it too", async () => {
    const said = "Huh, I figured you only did aprons, not the oven cloths.";
    for (const action of ["follow_up", "next_question"] as const) {
      const text = await says(cafe, about("own-washer"), asks, verdict(action, said));
      expect(times(baskets, text)).toBe(1);
    }
    const text = await says(cafe, about("own-washer"), asks, verdict("follow_up", said));
    expect(text).toContain(said);
  });

  it.each([
    `${baskets} Oven cloths too, huh.`,
    "Oven cloths too, huh. A couple of baskets a night, I guess.",
  ])("drops the part of the AI's words that gives the answer away: %s", async (said) => {
    const text = await says(cafe, about("own-washer"), asks, verdict("follow_up", said, "none"));
    expect(text.match(/baskets/g)).toHaveLength(1);
    expect(text).toContain("Oven cloths too, huh.");
  });

  it("does not say a concern twice when the AI says it first", async () => {
    const pitch =
      "We pick up dirty aprons and towels from bakeries, launder them overnight and hang them back on your hooks by dawn.";
    const line = "We wash everything here, in the back.";
    const said = model({ text: `Overnight, huh. ${line}` }).interviewer;
    expect(await says(cafe, { introduced: true }, pitch, said)).toBe(`Overnight, huh. ${line}`);
  });
});

describe("a turn the AI is slow on", () => {
  const open = about("own-washer");
  const asks =
    "We take the heavy stuff, so your machine only sees light work. Who does the folding today, and what happens when somebody calls in sick?";
  const answer = "Whoever is closest does the folding. If somebody is sick, I do it myself.";
  const words = (limit: number, startsAt: number, endsAt: number): Interviewer => ({
    next: (_input, onSpoken) =>
      new Promise((resolve) => {
        if (startsAt > limit) return;
        setTimeout(() => onSpoken?.("Whoever is closest", false), startsAt);
        setTimeout(() => resolve({ text: answer, action: "follow_up", pick: "none" }), endsAt);
      }),
  });
  const wait = async (progress: Partial<InterviewProgress>, interviewer: Interviewer) => {
    vi.useFakeTimers();
    const reply = says(cafe, progress, asks, interviewer);
    await vi.advanceTimersByTimeAsync(9000);
    vi.useRealTimers();
    return reply;
  };

  it.each([
    [3900, 4300],
    [5400, 6500],
  ])("keeps an answer it has begun at %i ms and finished at %i ms", async (began, done) => {
    expect(await wait(open, words(9000, began, done))).toContain(answer);
    expect(
      await wait({ ...pitched, ...open, openBankIds: [] }, words(9000, began, done)),
    ).toContain(answer);
  });

  it("says it doesn't know, instead of passing over the questions, when no answer comes", async () => {
    const unsure = /in front of me|top of my head|something I'd know|not sure about that/;
    expect(await wait(open, words(0, 1, 2))).toMatch(unsure);
    expect(await wait({ ...pitched, ...open, openBankIds: [] }, words(0, 1, 2))).toMatch(unsure);
  });

  it("goes on when its concern was answered, instead of saying it doesn't know", async () => {
    const answers = [
      "We only take the greasy loads, so your own washer keeps the small stuff.",
      "How does that sound to you?",
    ].join(" ");
    const slow = words(0, 1, 2);
    vi.useFakeTimers();
    const step = hears(cafe, open, answers, slow);
    await vi.advanceTimersByTimeAsync(9000);
    vi.useRealTimers();
    const { displayText, state } = await step;
    expect(state.interview?.handledBankIds).toContain("own-washer");
    expect(displayText).not.toMatch(/in front of me|top of my head|something I'd know|not sure/);
  });

  it("leaves room to answer every question while it judges an answer", async () => {
    const { interviewer, prompts } = model({ text: "Hard to say.", pick: "none" });
    await says(cafe, open, asks, interviewer);
    expect(prompts[0]).toContain("VERDICT");
    expect(prompts[0]).toContain("answers everything they asked");
    const long =
      "Whoever is closest does the folding, honestly. If somebody calls in sick, I end up doing it myself before we open, and then the bread runs late.";
    expect(await says(cafe, open, asks, model({ text: long }).interviewer)).toContain(long);
  });
});
