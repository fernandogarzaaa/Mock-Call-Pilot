import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError } from "../types/index.ts";
import { definitionLines, loadDefinitions, parseDefinition } from "./definition.ts";

const demoRaw = JSON.parse(
  readFileSync(new URL("../../config/definitions/demo-va.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("interview definitions", () => {
  it("parses the shipped demo definition", () => {
    const def = parseDefinition("demo-va", demoRaw);
    expect(def.id).toBe("demo-va");
    expect(def.demo).toBe(true);
    expect(def.questions.length).toBeGreaterThan(0);
    expect(def.competencies.reduce((sum, c) => sum + c.weight, 0)).toBeCloseTo(1);
  });

  it("loads every definition in a directory and tolerates a missing one", () => {
    const dir = mkdtempSync(join(tmpdir(), "definitions-"));
    dirs.push(dir);
    writeFileSync(join(dir, "demo-va.json"), JSON.stringify(demoRaw));
    writeFileSync(join(dir, "notes.txt"), "not a definition");
    expect([...loadDefinitions(dir).keys()]).toEqual(["demo-va"]);
    expect(loadDefinitions(join(dir, "absent")).size).toBe(0);
  });

  it("refuses weights that do not sum to 1", () => {
    const raw = structuredClone(demoRaw) as { competencies: { weight: number }[] };
    const first = raw.competencies[0];
    if (first) first.weight = 0.9;
    expect(() => parseDefinition("demo-va", raw)).toThrow(ConfigError);
    expect(() => parseDefinition("demo-va", raw)).toThrow(/weights sum/);
  });

  it("refuses a question naming an unknown competency and a competency with no question", () => {
    const raw = structuredClone(demoRaw) as {
      questions: { competencies: string[] }[];
    };
    for (const question of raw.questions) question.competencies = ["nope"];
    try {
      parseDefinition("demo-va", raw);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const problems = (error as ConfigError).problems.join("\n");
      expect(problems).toMatch(/unknown competency "nope"/);
      expect(problems).toMatch(/has no question giving it evidence/);
    }
  });

  it("refuses probes with a zero follow-up budget and duplicate ids", () => {
    const raw = structuredClone(demoRaw) as {
      questions: { id: string; followUpBudget: number }[];
    };
    const [first, second] = raw.questions;
    if (first) first.followUpBudget = 0;
    if (first && second) second.id = first.id;
    expect(() => parseDefinition("demo-va", raw)).toThrow(/follow-up budget of 0/);
    expect(() => parseDefinition("demo-va", raw)).toThrow(/duplicate question/);
  });

  it("lists every line the definition can speak", () => {
    const def = parseDefinition("demo-va", demoRaw);
    const lines = definitionLines(def);
    expect(lines).toContain(def.opening);
    expect(lines).toContain(def.closing);
    for (const question of def.questions) {
      expect(lines).toContain(question.text);
      for (const probe of question.probes) expect(lines).toContain(probe);
    }
  });
});

describe("spoken-line validation", () => {
  it("refuses placeholder and over-cap spoken lines at activation", () => {
    const placeholder = structuredClone(demoRaw) as { opening: string };
    placeholder.opening = "PLACEHOLDER opening: not client-approved";
    expect(() => parseDefinition("demo-va", placeholder)).toThrow(/placeholder/);
    const long = structuredClone(demoRaw) as { closing: string };
    long.closing = "Thanks. ".repeat(200);
    expect(() => parseDefinition("demo-va", long)).toThrow(/spoken-line cap/);
  });
});

describe("the README's mock-call example", () => {
  it("is accepted as written", () => {
    const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
    const block = /```json\n("harness": \{[\s\S]*?\n\})\n```/.exec(readme)?.[1];
    const example = { ...demoRaw, mode: "mock-call", ...JSON.parse(`{${block}}`) };
    expect(parseDefinition("demo-va", example).harness?.objections).toHaveLength(1);
  });
});
