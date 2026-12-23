import type { CallTurn } from "../types/index.ts";
import { quoteFinder } from "./quotes.ts";

export interface Meeting {
  booked: boolean;
  when: string | null;
  /** What the prospect said that settles it, word for word. */
  prospectWords: string[];
  candidateWords: string[];
  reason: string;
  /** "call": read from what both people meant. "record": the app's own notes, used when that reading is missing or can't be backed by a quote. */
  from: "call" | "record";
  recordDiffers?: boolean;
}

export const MEETING_PROMPT = [
  "THE MEETING",
  "Say separately whether a meeting was booked. It was booked if, when the call ended, the prospect had accepted a meeting and both of them had the same day and time in mind. Decide from what the two of them meant, in whatever words they used. A time that was only offered, a maybe, a promise to think about it or to be called back, or a meeting that was later called off is not a booking. A calendar invite is not needed.",
  "Judge this from the transcript alone, even where the server's record says something else, and never take the candidate's word for it. In prospectWords copy, verbatim, what the prospect said that settles it either way. In candidateWords copy what the candidate said that set the day and time. In when write the day and time, or leave it empty if none was settled.",
];

const texts = { type: "array", items: { type: "string" } };

export const meetingSchema = {
  type: "object",
  properties: {
    booked: { type: "boolean" },
    when: { type: "string", description: "The day and time both agreed to, or empty." },
    prospectWords: texts,
    candidateWords: texts,
    reason: { type: "string", description: "One sentence a reviewer can check." },
  },
  required: ["booked", "when", "prospectWords", "candidateWords", "reason"],
  additionalProperties: false,
};

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

export function readMeeting(
  turns: CallTurn[],
  raw: unknown,
  record: { booked: boolean; when: string | null } | null | undefined,
): Meeting | null {
  const fallback: Meeting | null = record
    ? { ...record, prospectWords: [], candidateWords: [], reason: "", from: "record" }
    : null;
  if (typeof raw !== "object" || raw === null) return fallback;
  const said = raw as Record<string, unknown>;
  if (typeof said.booked !== "boolean") return fallback;
  const spoken = turns.filter((turn) => !turn.echo);
  const quotes = (value: unknown, lines: string[]) =>
    Array.isArray(value) ? value.flatMap(quoteFinder(lines.join("\n"))) : [];
  const prospectWords = quotes(
    said.prospectWords,
    spoken.map((turn) => turn.prospect.text),
  );
  const when = text(said.when) || null;
  if (said.booked && (when === null || prospectWords.length === 0)) return fallback;
  return {
    booked: said.booked,
    when: said.booked ? when : null,
    prospectWords,
    candidateWords: quotes(
      said.candidateWords,
      spoken.map((turn) => turn.candidateText),
    ),
    reason: text(said.reason),
    from: "call",
    ...(record && record.booked !== said.booked ? { recordDiffers: true } : {}),
  };
}
