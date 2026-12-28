import { describe, expect, it } from "vitest";
import { readinessProblems } from "./readiness.ts";

const ready = {
  MODE: "live",
  TTS: "deepgram",
  STORAGE: "r2",
  RENDER: "true",
  SPEECH_SECRET: "x",
  ADMIN_CODE: "x",
  REVIEWER_GRANT_SECRET: "x",
  VOICE_HARNESS_DEFINITIONS: "pilot",
};
const names = (env: Record<string, string | undefined>) =>
  readinessProblems(env).map((problem) => problem.split(":")[0]);

describe("readiness", () => {
  it("passes a full live setup and never judges a demo", () => {
    expect(readinessProblems(ready)).toEqual([]);
    expect(readinessProblems({ MODE: "demo" })).toEqual([]);
  });

  it("refuses a silent prospect, a throwaway disk and missing secrets, by name only", () => {
    expect(names({ ...ready, TTS: "fake" })).toEqual(["TTS"]);
    expect(names({ ...ready, TTS: undefined })).toEqual(["TTS"]);
    expect(names({ ...ready, STORAGE: undefined })).toEqual(["STORAGE"]);
    expect(names({ MODE: "live", TTS: "groq", VOICE_HARNESS_DEFINITIONS: "pilot" })).toEqual([
      "SPEECH_SECRET",
      "ADMIN_CODE",
      "REVIEWER_GRANT_SECRET",
    ]);
  });

  it("holds AI calls to the same setup, and says so when their key is missing", () => {
    const only = { ...ready, VOICE_HARNESS_DEFINITIONS: undefined, AI_CALLS: "acme-setter" };
    expect(names({ ...only, REVIEWER_GRANT_SECRET: undefined })).toEqual([
      "REVIEWER_GRANT_SECRET",
      "ANTHROPIC_API_KEY",
    ]);
    expect(names({ ...only, ANTHROPIC_API_KEY: "x" })).toEqual([]);
  });
});
