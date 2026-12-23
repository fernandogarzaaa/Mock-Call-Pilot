import type { InterviewDefinition } from "../interviewer/definition.ts";

const objection = (topic: string, label: string, line: string, keywords: string[]) => ({
  topic,
  label,
  line,
  keywords,
});

export function townDefinition(): InterviewDefinition {
  return {
    id: "test-town-notice-sdr",
    version: 1,
    client: { slug: "test-town", name: "Test Town" },
    role: "SDR",
    mode: "mock-call",
    demo: false,
    interviewer: { name: "Pat", tone: "busy polite", objective: "resist" },
    candidate: { title: "t", instructions: "i", recordingNotice: "n", clientDetails: "c" },
    maxCallMinutes: 10,
    opening: "Hello, this is the city office. Who's calling?",
    closing: "Alright, 20 minutes works. Send the invite.",
    questions: [
      {
        id: "current-portal",
        text: "We already use PayPort for that.",
        competencies: ["pitch"],
        probes: [],
        followUpBudget: 1,
      },
    ],
    competencies: [
      {
        id: "pitch",
        label: "Pitch",
        weight: 1,
        anchors: { poor: "p", mixed: "m", good: "g", excellent: "e" },
      },
    ],
    harness: {
      maxWords: 35,
      strictFigures: true,
      meeting: "20 minutes with Morgan",
      objections: [
        objection(
          "current-portal",
          "the PayPort setup we already have",
          "We already use PayPort for that.",
          ["payport", "current system", "current vendor", "payment portal"],
        ),
        objection("cannot-approve", "who has to approve it", "I can't approve that alone.", [
          "approv",
          "sign off",
          "authorize",
          "decides",
          "council",
        ]),
        objection(
          "it-budget",
          "our IT time and budget",
          "We don't have IT or budget for a change.",
          ["IT", "budget", "technical", "integration"],
        ),
        objection(
          "security",
          "keeping resident data safe",
          "How would resident data security work?",
          ["secur", "privacy", "breach", "encrypt", "resident data", "resident record"],
        ),
        objection(
          "older-residents",
          "the older residents who want paper",
          "Our older residents prefer paper.",
          ["older", "elderly", "senior", "prefer paper"],
        ),
        objection(
          "too-small",
          "us being too small for this",
          "We're probably too small for that.",
          ["small", "population"],
        ),
        objection("cost", "what this costs", "What would this cost us?", [
          "cost",
          "price",
          "pricing",
          "fee",
          "charge",
        ]),
      ],
      facts: [
        {
          id: "bill-volume",
          line: "I'm not sure. Maybe a couple thousand?",
          again: [
            "Still a guess: a couple thousand.",
            "Call it a couple thousand, nobody gave me the count.",
          ],
          keywords: ["how many + bill", "how many + statement", "bill volume", "number of + bill"],
        },
      ],
      onTopicWords: ["harbor", "notice", "bill", "mail", "postage", "city", "resident", "town"],
      offTopicWords: ["permit", "parking", "restaurant", "lunch"],
    },
  };
}
