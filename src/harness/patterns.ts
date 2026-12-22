// Patterns adapted from FoloUp/FoloUp (MIT, commit e97eac3 inspected by
// coordinator). Reimplemented in this stack. No code copied. Rejected:
// Retell/OpenAI/Clerk/Supabase/Next, single-pass unvalidated scoring,
// confidence/attitude/accent proxies, webhook handling, provider recordings.

export interface TenantScope {
  organizationId: string;
  userId: string;
  interviewId: string;
  responseId: string;
}

export type InterviewState = "active" | "archived" | "anonymous";

export interface PersonaParams {
  empathy: number;
  exploration: number;
  rapport: number;
  speed: number;
}

/** Persona params are definition metadata only. They map to bounded prompt
 *  guidance and never override gate, facts, or word limits. */
export function personaGuidance(params: PersonaParams): string {
  const clamp = (value: number) => Math.max(0, Math.min(10, Math.round(value)));
  return [
    `empathy ${clamp(params.empathy)}/10`,
    `exploration ${clamp(params.exploration)}/10`,
    `rapport ${clamp(params.rapport)}/10`,
    `speed ${clamp(params.speed)}/10`,
    "Persona guidance never overrides required topics, facts, or reply limits.",
  ].join("; ");
}

export type OpportunityState = "answered" | "not_answered" | "not_asked";

export function opportunitySummary(
  requiredTopics: string[],
  raisedTopics: string[],
  answeredTopics: string[],
): { topic: string; state: OpportunityState }[] {
  return requiredTopics.map((topic) => ({
    topic,
    state: answeredTopics.includes(topic)
      ? "answered"
      : raisedTopics.includes(topic)
        ? "not_answered"
        : "not_asked",
  }));
}

/** Tab-switch integrity signal. Disclosed, proportionate, never a competence
 *  proxy and never sufficient alone to fail a candidate. */
export function integritySignal(tabSwitches: number): {
  tabSwitches: number;
  flagForReview: boolean;
  note: string;
} {
  return {
    tabSwitches,
    flagForReview: tabSwitches >= 3,
    note: "Integrity signal only. Never sole basis for a hiring decision.",
  };
}

export interface CandidateFeedback {
  sessionId: string;
  satisfaction: number;
  comment: string;
}

export function validateFeedback(input: unknown): CandidateFeedback | null {
  if (typeof input !== "object" || input === null) return null;
  const body = input as Record<string, unknown>;
  if (typeof body.sessionId !== "string" || body.sessionId === "") return null;
  if (typeof body.satisfaction !== "number" || body.satisfaction < 1 || body.satisfaction > 5) {
    return null;
  }
  return {
    sessionId: body.sessionId,
    satisfaction: Math.round(body.satisfaction),
    comment: typeof body.comment === "string" ? body.comment.slice(0, 500) : "",
  };
}
