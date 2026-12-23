import { describe, expect, it } from "vitest";
import { KILN, kilnAnswer, scripted } from "./script.fixture.ts";
import { stillNeeded } from "./script.ts";
import { definitionFromScript, readScript } from "./setup.ts";

describe("setting up a call from a pasted script", () => {
  it("takes the prospect, the opening and the pushback from the script as written", async () => {
    const { ai, jobs } = scripted({ setup: () => kilnAnswer() });
    const def = definitionFromScript(KILN, await readScript(ai, KILN));
    expect(jobs[0]?.message).toContain("rent pottery wheels");
    expect(def.opening).toBe("Tin Lantern, Ines here.");
    expect(def.script?.text).toBe(KILN.material);
    expect(def.script?.concerns.map(({ id, need }) => [id, need])).toEqual([
      ["floor-space", "required"],
      ["teaching", "required"],
      ["breakage", "if_easy"],
    ]);
    expect(def.harness).toBeUndefined();
    expect(def.competencies).toHaveLength(4);
    expect(stillNeeded(def.script as never)).toEqual([]);
  });

  it("drops a pushback, a name and a greeting that the script does not contain", () => {
    const answer = kilnAnswer();
    answer.concerns[1] = {
      label: "price",
      line: "That's too expensive.",
      quote: "she thinks it is too expensive",
      need: "required",
      goodAnswer: "",
    };
    answer.prospect.name = "Marta";
    answer.opening = "Good morning, Marta speaking.";
    const def = definitionFromScript(KILN, answer);
    expect(def.script?.concerns.map((concern) => concern.id)).toEqual(["floor-space", "breakage"]);
    expect(def.interviewer.name).toBe("Prospect");
    expect(def.opening).toBe("Hello?");
  });

  it("asks for what no fair call can do without, once each", () => {
    const answer = kilnAnswer();
    answer.prospect = { name: "", who: "", quote: "" };
    answer.concerns = answer.concerns.filter((concern) => concern.need !== "required");
    answer.missing.push({
      what: "Who picks up, and where do they work?",
      why: "Nobody to play.",
      needed: true,
      about: "prospect",
    });
    const def = definitionFromScript(KILN, answer);
    expect(stillNeeded(def.script as never).map((gap) => gap.what)).toEqual([
      "What does the prospect push back on, on every call?",
      "Who picks up, and where do they work?",
    ]);
  });

  it("uses the script's own grading only when it is really there", () => {
    const level = { poor: "p", mixed: "m", good: "g", excellent: "e" };
    const answer = kilnAnswer();
    answer.grading = [
      { label: "Warmth", quote: "graded on warmth and charm", stage: "opening", ...level },
    ];
    expect(definitionFromScript(KILN, answer).competencies.map((entry) => entry.id)).toEqual([
      "opening",
      "concerns",
      "asking",
      "arranging",
    ]);
  });
});
