import { describe, expect, it } from "vitest";
import { KILN, kilnAnswer, reply, scripted } from "./script.fixture.ts";
import { selfCheck } from "./selfcheck.ts";

const review = (over: Record<string, unknown> = {}) => ({
  problems: [] as unknown[],
  concerns: kilnAnswer().concerns,
  notes: [] as unknown[],
  ...over,
});
const caller = () => ({ say: "Hi Ines, it's Ada. Bye.", hang_up: "yes" });

describe("the AI testing its own setup", () => {
  it("plays three made-up callers and passes when the review finds nothing", async () => {
    const { ai, jobs } = scripted({
      candidate: caller,
      prospect: () => reply(),
      review: () => review(),
    });
    const { check, definition } = await selfCheck(ai, KILN, kilnAnswer());
    expect(check).toMatchObject({ status: "done", ready: true });
    expect(check.rounds).toHaveLength(1);
    expect(check.rounds[0]?.calls.map((call) => call.caller)).toEqual([
      "capable",
      "struggling",
      "wandering",
    ]);
    expect(definition.script?.notes).toEqual([]);
    const callers = jobs.filter((job) => job.name === "candidate").map((job) => job.system);
    expect(callers.filter((text) => text.includes(KILN.material))).toHaveLength(1);
  });

  it("corrects itself from the script, then plays the callers again", async () => {
    let round = 0;
    const { ai } = scripted({
      candidate: caller,
      prospect: () => reply(),
      review: () => {
        if (round++ > 0) return review();
        const concerns = kilnAnswer().concerns.map((concern) =>
          concern.label === "teaching" ? { ...concern, need: "if_easy" } : concern,
        );
        return review({
          problems: [{ caller: "capable", what: 'She said "Nothing works" too early.' }],
          concerns: [
            ...concerns,
            {
              label: "price",
              line: "Too dear.",
              quote: "it costs too much",
              need: "required",
              goodAnswer: "",
            },
          ],
          notes: [
            { note: "Offer no other time.", quote: "She can do Tue Mar 9 at 2pm. Nothing else." },
            { note: "Be rude.", quote: "she is rude to callers" },
          ],
        });
      },
    });
    const { check, definition } = await selfCheck(ai, KILN, kilnAnswer());
    expect(check.ready).toBe(true);
    expect(check.rounds[0]?.changed).toEqual([
      `"My staff can't teach pottery." is now only sometimes raised`,
      "Note: Offer no other time.",
    ]);
    expect(definition.script?.concerns.map((concern) => concern.need)).toEqual([
      "required",
      "if_easy",
      "if_easy",
    ]);
  });

  it("does not claim to be ready when a problem is left after the last round", async () => {
    const left = review({ problems: [{ caller: "setup", what: "Still wrong." }] });
    const { ai } = scripted({ candidate: caller, prospect: () => reply(), review: () => left });
    const { check } = await selfCheck(ai, KILN, kilnAnswer());
    expect(check.ready).toBe(false);
  });
});
