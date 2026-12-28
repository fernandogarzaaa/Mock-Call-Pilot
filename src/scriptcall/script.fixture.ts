import type { IngestInput } from "../interviewer/generate.ts";
import type { AiJob, AskAi } from "./ai.ts";
import type { ProspectReply } from "./reply.ts";

export const KILN_SCRIPT = `Quick notes for the practice calls.
We are Kilnhouse, we rent pottery wheels to cafes by the month.
Prospect is Ines Okafor, she owns the Tin Lantern cafe in Dunmore. Answers with "Tin Lantern, Ines here."
Caller wants a 10 minute call with our founder, Tomas.
She always says "We don't have the floor space for that." A good answer is that a wheel folds away under a counter.
Then "My staff can't teach pottery." No good answer needed from us yet.
Only if it goes really well: "What happens when one breaks?"
She can do Tue Mar 9 at 2pm. Nothing else.`;

export const KILN: IngestInput = {
  id: "kilnhouse-setter",
  clientSlug: "kilnhouse",
  clientName: "Kilnhouse",
  role: "Setter",
  mode: "mock-call",
  material: KILN_SCRIPT,
};

export const kilnAnswer = () => ({
  prospect: {
    name: "Ines Okafor",
    who: "Owner of the Tin Lantern cafe in Dunmore.",
    quote: "she owns the Tin Lantern cafe in Dunmore",
  },
  goal: {
    text: "a 10 minute call with Tomas",
    quote: "Caller wants a 10 minute call with our founder",
  },
  opening: "Tin Lantern, Ines here.",
  concerns: [
    {
      label: "floor space",
      line: "We don't have the floor space for that.",
      quote: "We don't have the floor space for that.",
      need: "required",
      goodAnswer: "A wheel folds away under a counter.",
    },
    {
      label: "teaching",
      line: "My staff can't teach pottery.",
      quote: "My staff can't teach pottery.",
      need: "required",
      goodAnswer: "",
    },
    {
      label: "breakage",
      line: "What happens when one breaks?",
      quote: "What happens when one breaks?",
      need: "if_easy",
      goodAnswer: "",
    },
  ],
  candidate: {
    title: "Practice call for Kilnhouse",
    instructions: "Call Ines Okafor and book a 10 minute call with Tomas.",
    clientDetails: "Kilnhouse rents pottery wheels to cafes.",
  },
  grading: [] as unknown[],
  missing: [
    {
      what: "What settles the worry about teaching?",
      why: "She raises it every time.",
      needed: false,
      about: "pushback",
    },
  ],
});

export const reply = (over: Partial<ProspectReply> = {}): ProspectReply => ({
  meaning: "They greeted her.",
  raised: "none",
  answered: [],
  asked: false,
  agreed: false,
  day: "",
  time: "",
  invite: "none",
  notes: [],
  end: "no",
  say: "Hi there. What's this about?",
  ...over,
});

export function scripted(answers: Partial<Record<AiJob["name"], (job: AiJob) => unknown>>) {
  const jobs: AiJob[] = [];
  const ai: AskAi = async (job) => {
    jobs.push(job);
    const answer = answers[job.name];
    if (!answer) throw new Error(`no answer for ${job.name}`);
    return answer(job);
  };
  return { ai, jobs };
}
