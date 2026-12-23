export const NO_SCRIPT =
  "This prospect will not stay on your script. The definition has no script block, so the prospect has no facts, no idea of a good answer, and no way to tell your product from anything else. A candidate who only chats can still get the meeting. Add a script block before you use it to judge people.";

const REPLY_RULES: Record<string, string> = {
  reply_too_long: "it is too long to say on the phone",
  early_agreement: "it sounds like a yes to the meeting",
  invented_figure: "it states an amount",
  coaching: "it coaches the candidate",
};

const concern = (topic: string): string => `The concern "${topic.replaceAll("-", " ")}"`;

const SENTENCES: [RegExp, (...parts: string[]) => string][] = [
  [
    /^opening too long, greeting only$/,
    () =>
      "The line the prospect picks up with is too long. Keep it to a greeting, 120 characters at most.",
  ],
  [
    /^opening asks multiple questions$/,
    () => "The line the prospect picks up with asks more than one question.",
  ],
  [
    /^no required objections$/,
    () => "No concern is marked as required, so the prospect would agree to the first request.",
  ],
  [
    /^objection (\S+) has no keyword that appears in its own line$/,
    (topic) => `${concern(topic)} has no keyword that appears in its own line.`,
  ],
  [
    /^objection (\S+) is answered by its own line$/,
    (topic) =>
      `${concern(topic)} contains one of its own answer words, so repeating it back would count as an answer.`,
  ],
  [
    /^objection (\S+) has fewer than 3 other wordings$/,
    (topic) =>
      `${concern(topic)} has fewer than 3 other wordings, so the prospect may repeat itself.`,
  ],
  [
    /^objection (\S+) breaks its own reply rules: (.+)$/,
    (topic, rules) => {
      const broken = [...new Set(rules.split(", "))].map((rule) => REPLY_RULES[rule] ?? rule);
      return `${concern(topic)} has a line the prospect can't say: ${broken.join(", and ")}.`;
    },
  ],
  [
    /^a line coaches the candidate: ([\s\S]+)$/,
    (line) => `This line coaches the candidate, which a prospect would not do: "${line}"`,
  ],
  [
    /^close\.pick does not say the time/,
    () => "The line that accepts a time never says the time. It needs {when} in it.",
  ],
  [
    /^close\.final does not say the day/,
    () => "The prospect's last line never says the day. It needs {day} in it.",
  ],
  [
    /^materials\.ends names an objection that does not exist: (.+)$/,
    (topic) => `The "send me something" ending points at a concern that isn't there: ${topic}.`,
  ],
  [/^no harness block/, () => NO_SCRIPT],
];

const LIST_NAMES: Record<string, string> = {
  objections: "concern",
  facts: "fact",
  questions: "question",
  competencies: "competency",
};

function place(path: string): string {
  return path
    .replace(/^harness\./, "")
    .replace(/(\w+)\.(\d+)/g, (_, list: string, at: string) => {
      return `${LIST_NAMES[list] ?? list} ${Number(at) + 1}`;
    })
    .replaceAll(".", ", ");
}

function fault(message: string): string {
  const longest = /expected string to have <=(\d+)/.exec(message)?.[1];
  if (longest) return `is longer than ${longest} characters`;
  if (/expected (?:string|array) to have >=1/.test(message)) return "is empty";
  if (/received undefined/.test(message)) return "is missing";
  if (/lowercase slug/.test(message)) return "has to be lowercase words joined with hyphens";
  return `is not right (${message})`;
}

export function plainProblem(problem: string): string {
  for (const [pattern, sentence] of SENTENCES) {
    const found = pattern.exec(problem);
    if (found) return sentence(...found.slice(1));
  }
  const field = /^[a-z0-9-]+: ([\w.()]+) ((?:Too|Invalid|Unrecognized|lowercase)[\s\S]*)$/.exec(
    problem,
  );
  if (field?.[1] && field[2]) {
    const unused = /^Unrecognized keys?: (.+)$/.exec(field[2])?.[1];
    if (unused) return `The definition has a field the platform does not know: ${unused}.`;
    return `In the definition, "${place(field[1])}" ${fault(field[2])}.`;
  }
  return problem.replace(/^[a-z0-9]+(?:-[a-z0-9]+)*: /, "");
}
