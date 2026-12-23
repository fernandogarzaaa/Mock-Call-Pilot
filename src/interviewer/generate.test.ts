import { describe, expect, it, vi } from "vitest";
import { rehearse } from "../harness/rehearse.ts";
import { lintDefinition } from "../harness/router.ts";
import { ConfigError } from "../types/index.ts";
import {
  GenerationUnavailable,
  generateDefinition,
  generatorSystemPrompt,
  generatorUserMessage,
} from "./generate.ts";
import { GUTTER_BRIEF, gutterAnswer } from "./mockCallDraft.fixture.ts";
import { mockCallSystemPrompt } from "./mockCallDraft.ts";

const answering = (...answers: unknown[]) => {
  const generate = vi.fn(async (..._given: unknown[]): Promise<unknown> => undefined);
  for (const answer of answers) generate.mockResolvedValueOnce(answer);
  return { generate };
};

describe("generating a mock call", () => {
  it("turns the answer into a script the prospect can hold, with no retry", async () => {
    const generator = answering(gutterAnswer());
    const draft = await generateDefinition(generator, GUTTER_BRIEF);
    expect(generator.generate).toHaveBeenCalledTimes(1);
    expect(draft.problems).toEqual([]);
    expect(lintDefinition(draft.definition)).toEqual({ errors: [], warnings: [] });
    expect(draft.definition.questions.map((question) => question.id)).toEqual([
      "handyman-does-it",
      "tenants-ladders",
    ]);
    expect(draft.definition.harness?.close).not.toHaveProperty("times");
    const calls = await rehearse(draft.definition);
    expect(calls.map((call) => [call.passed, call.outcome])).toEqual([
      [true, expect.any(String)],
      [true, expect.any(String)],
      [true, expect.any(String)],
    ]);
  });

  it("drops an answer word the concern itself says", async () => {
    const { definition } = await generateDefinition(answering(gutterAnswer()), GUTTER_BRIEF);
    expect(definition.harness?.objections[0]?.answeredBy).not.toContain("handyman");
  });

  it("leaves out a number or address the brief never gave, and asks about it", async () => {
    const { definition, openQuestions } = await generateDefinition(
      answering(gutterAnswer()),
      GUTTER_BRIEF,
    );
    expect(definition.harness?.facts?.map((fact) => fact.id)).toEqual(["buildings"]);
    expect(definition.harness?.persona).toEqual(["You look after 6 small apartment buildings."]);
    expect(openQuestions.join("\n")).toContain("Forty tenants, give or take.");
    expect(openQuestions.join("\n")).toContain("ruben@larkspur-buildings.example");
    expect(openQuestions[0]).toBe("What e-mail should the invite go to?");
  });

  it("replaces a spoken line that names a time the brief never gave", async () => {
    const answer = gutterAnswer();
    answer.harness.close.final = "See you at 4 PM, {day}.";
    answer.harness.close.pick = "{when} Pacific is fine.";
    const { definition, openQuestions } = await generateDefinition(answering(answer), GUTTER_BRIEF);
    expect(definition.harness?.close?.final).not.toContain("4 PM");
    expect(definition.harness?.close?.pick).not.toContain("Pacific");
    expect(openQuestions.join("\n")).toContain("See you at 4 PM");
  });

  it("puts a line that still does its job where an invented time was", async () => {
    const answer = gutterAnswer();
    answer.harness.close.final = "See you at 4 PM, {day}.";
    answer.harness.close.pick = "4 PM is good.";
    answer.harness.close.invite.confirm = "Got it, 4 PM.";
    const { definition } = await generateDefinition(answering(answer), GUTTER_BRIEF);
    expect(definition.harness?.close?.final).toContain("{day}");
    expect(definition.harness?.close?.pick).toContain("{when}");
    expect(definition.harness?.close?.invite.confirm).toBe("Yep, I got the invite.");
  });

  it("asks once more with the problems listed, and keeps the repaired answer", async () => {
    const wordy = { ...gutterAnswer(), opening: "Welcome to this practice call. ".repeat(8) };
    const generator = answering(wordy, gutterAnswer());
    const draft = await generateDefinition(generator, GUTTER_BRIEF);
    expect(generator.generate).toHaveBeenCalledTimes(2);
    const retry = generator.generate.mock.calls[1]?.[1] as Parameters<
      typeof generatorUserMessage
    >[1];
    expect(retry?.problems).toEqual(["opening too long, greeting only"]);
    const message = generatorUserMessage(GUTTER_BRIEF, retry);
    expect(message).toContain("- opening too long, greeting only");
    expect(message).toContain("Welcome to this practice call.");
    expect(draft.problems).toEqual([]);
    expect(draft.definition.opening).toBe("Yeah, Ruben here.");
  });

  it("keeps a draft without its script when the block fails twice, with the block to hand", async () => {
    const broken = gutterAnswer();
    broken.harness.close.pick = "x".repeat(301);
    const draft = await generateDefinition(answering(broken, broken), GUTTER_BRIEF);
    expect(draft.definition.harness).toBeUndefined();
    expect(draft.problems.join()).toContain("harness.close.pick");
    expect(draft.refusedScript).toMatchObject({ meeting: "the roof check with Odette" });
  });

  it("keeps the first draft when the second request fails, and refuses an empty answer", async () => {
    const wordy = { ...gutterAnswer(), opening: "Welcome to this practice call. ".repeat(8) };
    const generator = answering(wordy);
    generator.generate.mockRejectedValueOnce(new GenerationUnavailable("busy"));
    const draft = await generateDefinition(generator, GUTTER_BRIEF);
    expect(draft.definition.harness).toBeDefined();
    expect(draft.problems).toEqual(["opening too long, greeting only"]);
    await expect(generateDefinition(answering({}, []), GUTTER_BRIEF)).rejects.toThrow(ConfigError);
  });

  it("asks for a pickup line in the mock-call prompt only", () => {
    expect(mockCallSystemPrompt()).toContain("120 characters at most");
    expect(mockCallSystemPrompt()).not.toMatch(/two or three spoken sentences/);
    expect(generatorSystemPrompt()).toContain("two or three spoken sentences");
  });
});
