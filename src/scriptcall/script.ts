import { z } from "zod";

export interface ScriptConcern {
  id: string;
  label: string;
  line: string;
  need: "required" | "if_easy";
  goodAnswer: string;
}

export interface ScriptGap {
  what: string;
  why: string;
  needed: boolean;
}

export interface ScriptCall {
  text: string;
  concerns: ScriptConcern[];
  missing: ScriptGap[];
  notes: string[];
}

const slug = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "lowercase slug");
const text = z.string().min(1);

export const scriptCallSchema: z.ZodType<ScriptCall> = z.strictObject({
  text: text.max(100_000),
  concerns: z.array(
    z.strictObject({
      id: slug,
      label: text.max(120),
      line: text.max(300),
      need: z.enum(["required", "if_easy"]),
      goodAnswer: z.string().max(500),
    }),
  ),
  missing: z.array(z.strictObject({ what: text, why: z.string(), needed: z.boolean() })),
  notes: z.array(text.max(300)),
});

const plain = (value: string): string =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export const wordsOf = (value: string): string[] => plain(value).split(" ").filter(Boolean);

export function isInScript(quote: string, script: string): boolean {
  const wanted = plain(quote);
  return wanted !== "" && ` ${plain(script)} `.includes(` ${wanted} `);
}

export const stillNeeded = (script: ScriptCall): ScriptGap[] =>
  script.missing.filter((gap) => gap.needed);
