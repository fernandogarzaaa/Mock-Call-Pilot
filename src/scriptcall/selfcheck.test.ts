import { describe, expect, it } from "vitest";
import { KILN, kilnAnswer, reply, scripted } from "./script.fixture.ts";
import { practiceCall, selfCheck } from "./selfcheck.ts";
import { definitionFromScript } from "./setup.ts";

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

  it("lets the caller's goodbye be the end, with no answer after it", async () => {
    let said = 0;
    const { ai, jobs } = scripted({
      candidate: () =>
        said++ === 0
          ? { say: "Hi Ines, it's Ada.", hang_up: "no" }
          : { say: "Okay, bye then.", hang_up: "yes" },
      prospect: () => reply(),
    });
    const call = await practiceCall(ai, definitionFromScript(KILN, kilnAnswer()), "struggling");
    expect(call.lines.at(-1)).toEqual({ who: "caller", text: "Okay, bye then." });
    expect(call.outcome).toBe("ended_without");
    expect(jobs.filter((job) => job.name === "prospect")).toHaveLength(1);
  });

  it("counts hanging up without a word as hanging up", async () => {
    const { ai } = scripted({ candidate: () => ({ say: " ", hang_up: "yes" }) });
    const call = await practiceCall(ai, definitionFromScript(KILN, kilnAnswer()), "struggling");
    expect(call.outcome).toBe("ended_without");
    expect(call.lines).toHaveLength(1);
  });

  it("still calls it booked when the day and time were settled before the goodbye", async () => {
    let said = 0;
    const { ai } = scripted({
      candidate: () => ({ say: "Tuesday at 2 it is.", hang_up: said++ === 0 ? "no" : "yes" }),
      prospect: () => reply({ agreed: true, day: "Tue Mar 9", time: "2pm" }),
    });
    const def = definitionFromScript(KILN, { ...kilnAnswer(), concerns: [] });
    expect((await practiceCall(ai, def, "capable")).outcome).toBe("booked");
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
