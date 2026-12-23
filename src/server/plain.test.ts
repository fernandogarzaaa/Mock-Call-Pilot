import { describe, expect, it } from "vitest";
import { lintDefinition } from "../harness/router.ts";
import { townDefinition } from "../harness/town.fixture.ts";
import { parseDefinition } from "../interviewer/definition.ts";
import type { ConfigError } from "../types/index.ts";
import { NO_SCRIPT, plainProblem } from "./plain.ts";

function broken(change: (def: ReturnType<typeof townDefinition>) => void): string[] {
  const { id, ...def } = townDefinition();
  change(def as never);
  try {
    const { errors, warnings } = lintDefinition(parseDefinition(id, def));
    return [...errors, ...warnings].map(plainProblem);
  } catch (error) {
    return (error as ConfigError).problems.map(plainProblem);
  }
}

describe("problems in plain words", () => {
  it("explains every lint finding", () => {
    const said = broken((def) => {
      def.opening = `Hello? ${"Who is this? ".repeat(12)}`;
      const first = def.harness?.objections[0];
      if (first)
        Object.assign(first, { line: "That works, let's book it.", answeredBy: ["that works"] });
      const second = def.harness?.objections[1];
      if (second) second.keywords = ["zebra"];
      def.harness?.facts?.push({ id: "f", keywords: ["f"], line: "You should ask me that." });
    }).join("\n");
    expect(said).toContain("120 characters at most");
    expect(said).toContain("more than one question");
    expect(said).toContain('The concern "current portal" contains one of its own answer words');
    expect(said).toContain("it sounds like a yes to the meeting");
    expect(said).toContain('The concern "cannot approve" has no keyword');
    expect(said).toContain('coaches the candidate, which a prospect would not do: "You should ask');
    expect(said).not.toMatch(/objection \S+|early_agreement/);
  });

  it("says what a missing script means", () => {
    expect(
      broken((def) => {
        delete def.harness;
      }),
    ).toContain(NO_SCRIPT);
  });

  it("names the place and the fault of a field that does not fit", () => {
    const said = broken((def) => {
      const first = def.harness?.objections[0];
      if (first) Object.assign(first, { line: "x".repeat(301), topic: "Not A Slug", label: "" });
      Object.assign(def.harness ?? {}, { colour: "red" });
    });
    expect(said).toEqual(
      expect.arrayContaining([
        'In the definition, "concern 1, line" is longer than 300 characters.',
        'In the definition, "concern 1, topic" has to be lowercase words joined with hyphens.',
        'In the definition, "concern 1, label" is empty.',
        'The definition has a field the platform does not know: "colour".',
      ]),
    );
  });
});
