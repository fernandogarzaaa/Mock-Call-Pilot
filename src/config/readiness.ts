type Env = Record<string, string | undefined>;

export function readinessProblems(env: Env): string[] {
  if (env.MODE !== "live") return [];
  const problems: string[] = [];
  const aiCalls = Boolean(env.AI_CALLS?.trim());
  const harness = aiCalls || Boolean(env.VOICE_HARNESS_DEFINITIONS?.trim());
  if (env.TTS !== "deepgram" && env.TTS !== "groq" && env.TTS !== "gemini") {
    problems.push("TTS: no real voice is set, so candidates would not hear the prospect");
  }
  if (env.STORAGE !== "r2" && env.STORAGE !== "gcs" && env.RENDER === "true") {
    problems.push("STORAGE: recordings are on the server's own disk, which a deploy wipes");
  }
  if (!env.SPEECH_SECRET) {
    problems.push("SPEECH_SECRET: not set, so a restart breaks calls in progress");
  }
  if (!env.ADMIN_CODE) problems.push("ADMIN_CODE: not set, so nobody can review recordings");
  if (harness && !env.REVIEWER_GRANT_SECRET) {
    problems.push("REVIEWER_GRANT_SECRET: not set, so review links can't be made");
  }
  if (aiCalls && env.AI_PROVIDER !== "gemini" && !env.ANTHROPIC_API_KEY) {
    problems.push("ANTHROPIC_API_KEY: not set, so the AI calls in AI_CALLS can't run");
  }
  return problems;
}
