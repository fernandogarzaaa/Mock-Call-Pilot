import { describe, expect, it } from "vitest";
import type { InterviewDefinition } from "../interviewer/definition.ts";
import { loadCalls, SYNTHETIC_CALLS } from "./calls.fixture.ts";
import { rehearse } from "./rehearse.ts";
import { townDefinition } from "./town.fixture.ts";

const { definitions } = loadCalls(SYNTHETIC_CALLS);
const cafe = (): InterviewDefinition => structuredClone(definitions.get("test-cafe-sdr") as never);
const verdicts = async (def: InterviewDefinition) =>
  (await rehearse(def)).map((call) => call.passed);

describe("the rehearsal an admin sees", () => {
  it.each([...definitions.values(), townDefinition()].map((def) => [def.id, def] as const))(
    "passes %s: a good call books, chatter and a bare ask do not",
    async (_id, def) => {
      const calls = await rehearse(def);
      expect(calls.map((call) => call.passed)).toEqual([true, true, true]);
      expect(calls[0]?.lines[0]).toEqual({ who: "Prospect", text: def.opening });
    },
  );

  it("names the concern whose own answer words the prospect turns down", async () => {
    const def = cafe();
    const first = def.harness?.objections[0];
    if (!first) throw new Error("no concern");
    first.answeredBy = ["sidewalk permit"];
    first.goodAnswer = "a permit";
    const [good] = await rehearse(def);
    expect(good?.passed).toBe(false);
    expect(good?.outcome).toContain(first.line);
  });

  it("fails a script that says yes to anyone who asks", async () => {
    const def = cafe();
    for (const concern of def.harness?.objections ?? []) concern.askAnswers = true;
    expect(await verdicts(def)).toEqual([true, false, false]);
  });

  it("has nothing to rehearse without a script block", async () => {
    const { harness: _, ...def } = cafe();
    expect(await rehearse(def)).toEqual([]);
  });
});
