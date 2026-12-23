import type { IngestInput } from "./generate.ts";

export const GUTTER_BRIEF: IngestInput = {
  id: "larkspur-gutters-setter",
  clientSlug: "larkspur-gutters",
  clientName: "Larkspur Gutters",
  role: "Setter",
  mode: "mock-call",
  material:
    "Larkspur Gutters cleans and checks gutters for people who manage small apartment buildings. Callers book a 15 minute roof check with Odette. Walkways stay clear and tenants are told beforehand. Call Ruben, who looks after 6 buildings. He will say his handyman already does it, and that tenants hate ladders outside the windows. If the call goes well he may ask what happens when it rains. We photograph every gutter before and after. We rebook rain days within 48 hours.",
};

export function gutterAnswer() {
  return {
    interviewer: {
      name: "Ruben",
      tone: "Tired, practical, short sentences.",
      objective:
        "Ruben looks after a few small apartment buildings. The caller wants a roof check.",
    },
    candidate: {
      title: "Practice call for Larkspur Gutters",
      instructions: "You are calling a building manager. Earn a 15 minute roof check with Odette.",
      recordingNotice:
        "This call is recorded and transcribed and shared with the hiring team at Larkspur Gutters.",
      clientDetails: "Larkspur Gutters cleans and checks gutters on small apartment buildings.",
    },
    maxCallMinutes: 12,
    opening: "Yeah, Ruben here.",
    competencies: (
      [
        ["opening", "Says who is calling and why", 0.25, "opening"],
        ["concerns", "Deals with each concern", 0.5, "objections"],
        ["meeting", "Gets the roof check in the calendar", 0.25, "time"],
      ] as const
    ).map(([id, label, weight, stage]) => ({
      id,
      label,
      weight,
      stage,
      anchors: {
        poor: "Does not do it.",
        mixed: "Does part of it.",
        good: "Does it clearly.",
        excellent: "Does it and ties it to what Ruben said.",
      },
    })),
    harness: {
      company: ["Larkspur Gutters", "Larkspur"],
      product: ["gutter", "downspout", "clogged", "roof check"],
      meeting: "the roof check with Odette",
      onTopicWords: ["gutter", "roof", "ladder", "tenant", "building", "rain", "leaves", "leak"],
      persona: ["You look after 6 small apartment buildings.", "You have 40 tenants."],
      pickup: { casual: "That's me. Who's this?", formal: "You've got Ruben. What is it?" },
      intro: "I'm on a stairwell. What's this about?",
      objections: [
        {
          topic: "Handyman does it",
          label: "my handyman doing it already",
          need: "required",
          after: "pitch",
          line: "My handyman already does that.",
          again: [
            "I've got a guy, and he's fine.",
            "He goes up there every fall.",
            "Why would I pay somebody else for it?",
          ],
          keywords: ["handyman", "who does", "already have"],
          goodAnswer:
            "the handyman can stay, and every gutter is photographed before and after so Ruben sees what was done.",
          answeredBy: ["photo", "before and after", "keep him", "handyman", "alongside", "proof"],
          askAnswers: false,
        },
        {
          topic: "tenants-ladders",
          label: "tenants and ladders",
          need: "required",
          after: "ask",
          line: "My tenants hate ladders outside their windows.",
          again: [
            "Last time I got complaints all week.",
            "Nobody wants a stranger at the bedroom window.",
            "I'm the one who gets those calls.",
          ],
          keywords: ["tenant", "ladder", "complain"],
          goodAnswer: "tenants are told beforehand and the walkways stay clear.",
          answeredBy: ["beforehand", "notice", "walkway", "told", "warn"],
          askAnswers: false,
        },
        {
          topic: "rain-days",
          label: "rain on the day",
          need: "if_easy",
          after: "ask",
          line: "And what happens when it rains?",
          again: [
            "It rains half the year here.",
            "I can't have it dragging on.",
            "So a wet week, then what?",
          ],
          keywords: ["rain", "weather"],
          goodAnswer: "rain days are rebooked within 48 hours.",
          answeredBy: ["rebook", "within", "48 hours", "next dry day"],
          askAnswers: false,
        },
      ],
      facts: [
        {
          id: "buildings",
          keywords: ["how many + building"],
          line: "Six buildings.",
          again: ["Six, like I said."],
        },
        {
          id: "tenants",
          keywords: ["how many + tenant"],
          line: "Forty tenants, give or take.",
          again: [],
        },
        {
          id: "email",
          keywords: ["email"],
          line: "ruben@larkspur-buildings.example",
          again: [],
        },
      ],
      offProduct: [
        "I don't see where my buildings come into it.",
        "You lost me.",
        "I don't follow.",
        "Say that in plain English.",
      ],
      backToTopic: ["You said something about gutters.", "Gutters, right?", "Back to the roof."],
      materials: {
        lines: [
          "Sure, send it. I won't read it.",
          "My inbox is a graveyard.",
          "Another flyer, great.",
          "You can send it.",
        ],
      },
      figures: {
        approved: ["15", "48"],
        lines: ["Where's that number from?", "Says who?", "Everybody's got a number."],
      },
      silence: ["Hello?", "You still there?", "I can't hear anything."],
      noQuestions: "No, that's it.",
      close: {
        agree: "Alright, she can come take a look.",
        askTimes: ["When were you thinking?", "Give me a day."],
        times: [],
        zone: "",
        pick: "{when}, okay.",
        otherTime: ["Can't do that one.", "No, I'm out that day.", "Something else?"],
        invite: { confirm: "Yep, it just came in.", needsAsk: false, noted: "Okay." },
        final: "See you {day}, then.",
        goodbye: "Okay. Bye.",
      },
    },
    openQuestions: ["What e-mail should the invite go to?", "Which days can Odette do?"],
  };
}
