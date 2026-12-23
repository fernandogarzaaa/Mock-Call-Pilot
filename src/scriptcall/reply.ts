import { z } from "zod";
import { closed, flag, listOf, oneOf, text } from "./ai.ts";
import { NOTES } from "./prompt.ts";

const replySchema = z.object({
  meaning: z.string(),
  raised: z.string(),
  answered: z.array(z.string()),
  asked: z.boolean(),
  agreed: z.boolean(),
  day: z.string().max(60),
  time: z.string().max(40),
  invite: z.enum(["none", "mentioned", "confirmed"]),
  notes: z.array(z.enum(NOTES)),
  end: z.enum(["no", "booked", "no_meeting"]),
  say: z.string().trim().min(1),
});

export type ProspectReply = z.infer<typeof replySchema>;

export const parseReply = (raw: unknown): ProspectReply | null =>
  replySchema.safeParse(raw).data ?? null;

export const prospectReplyFormat = closed({
  meaning: { ...text, description: "At most 12 words." },
  raised: { ...text, description: "A concern id, or none." },
  answered: listOf(text),
  asked: flag,
  agreed: flag,
  day: text,
  time: text,
  invite: oneOf(["none", "mentioned", "confirmed"]),
  notes: listOf(oneOf(NOTES)),
  end: oneOf(["no", "booked", "no_meeting"]),
  say: { ...text, description: "What the prospect says out loud." },
});
