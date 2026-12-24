export interface AiJob {
  name: "setup" | "prospect" | "candidate" | "review" | "assess";
  system: string;
  message: string;
  format: Record<string, unknown>;
  effort: "low" | "medium" | "high";
  timeoutMs: number;
  maxTokens: number;
}

export type AskAi = (job: AiJob) => Promise<unknown>;

export const text = { type: "string" } as const;
export const flag = { type: "boolean" } as const;
export const listOf = (items: unknown) => ({ type: "array", items });
export const oneOf = (values: readonly string[]) => ({ type: "string", enum: [...values] });
export const closed = (properties: Record<string, unknown>): Record<string, unknown> => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

type Fields = Record<string, unknown>;
export const fields = (value: unknown): Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : {};
export const words = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
export const entries = (value: unknown): Fields[] =>
  Array.isArray(value) ? value.map(fields) : [];
export const phrases = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(words).filter(Boolean) : [];
