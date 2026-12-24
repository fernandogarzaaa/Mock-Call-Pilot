import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pickerSchema } from "../picker/claude.ts";
import type { GeneratorClient } from "../prospect/claude.ts";
import { prospectSchema } from "../prospect/claude.ts";
import {
  ClaudeDefinitionGenerator,
  generatedDefinitionSchema,
  generatedMockCallSchema,
  interviewerReplySchema,
  scoreCardSchema,
} from "./claude.ts";
import { GUTTER_BRIEF, gutterAnswer } from "./mockCallDraft.fixture.ts";

/**
 * Regression guard for the live ingestion failure on 2026-12-09: the Anthropic API
 * rejects a structured-output schema when any object node lacks an explicit
 * additionalProperties: false, and stubbed clients in tests never showed it. Every
 * schema this app sends is walked here, at every depth.
 */
function objectNodes(
  schema: unknown,
  path = "$",
): { path: string; node: Record<string, unknown> }[] {
  if (Array.isArray(schema)) {
    return schema.flatMap((item, index) => objectNodes(item, `${path}[${index}]`));
  }
  if (typeof schema !== "object" || schema === null) return [];
  const node = schema as Record<string, unknown>;
  const found = node.type === "object" ? [{ path, node }] : [];
  for (const [key, value] of Object.entries(node)) {
    found.push(...objectNodes(value, `${path}.${key}`));
  }
  return found;
}

/** Keywords the Anthropic structured-output subset rejects with a 400. */
const UNSUPPORTED = ["minimum", "maximum", "multipleOf", "minLength", "maxLength", "maxItems"];

function expectApiSafeSchema(schema: unknown): number {
  const nodes = objectNodes(schema);
  expect(nodes.length).toBeGreaterThan(0);
  for (const { path, node } of nodes) {
    expect(node.additionalProperties, `${path} must close its object`).toBe(false);
    const properties = node.properties as Record<string, unknown> | undefined;
    expect(properties, `${path} must declare properties`).toBeTypeOf("object");
    const required = (node.required as string[] | undefined) ?? [];
    for (const field of required) {
      expect(properties, `${path} requires undeclared field ${field}`).toHaveProperty(field);
    }
  }
  const serialized = JSON.stringify(schema);
  for (const keyword of UNSUPPORTED) {
    expect(serialized, `schema must not use unsupported keyword ${keyword}`).not.toContain(
      `"${keyword}"`,
    );
  }
  return nodes.length;
}

function expectFits(schema: unknown, value: unknown, path = "$"): void {
  const node = schema as Record<string, unknown>;
  if (node.type === "object") {
    const properties = node.properties as Record<string, unknown>;
    expect(Object.keys(value as object).sort(), path).toEqual(Object.keys(properties).sort());
    for (const [key, inner] of Object.entries(properties)) {
      expectFits(inner, (value as Record<string, unknown>)[key], `${path}.${key}`);
    }
  } else if (node.type === "array") {
    expect(Array.isArray(value), path).toBe(true);
    for (const item of value as unknown[]) expectFits(node.items, item, `${path}[]`);
  } else {
    expect(typeof value, path).toBe(node.type === "integer" ? "number" : node.type);
    if (Array.isArray(node.enum)) expect(node.enum, path).toContain(value);
  }
}

describe("Anthropic structured-output schemas", () => {
  it("closes every object in the mock-call schema and leaves no field optional", () => {
    expect(expectApiSafeSchema(generatedMockCallSchema)).toBe(14);
    for (const { path, node } of objectNodes(generatedMockCallSchema)) {
      expect(node.required, path).toEqual(Object.keys(node.properties as object));
    }
    expect(JSON.stringify(generatedMockCallSchema)).not.toContain("anyOf");
  });

  it("asks for the script block in mock-call mode, and sends the problems on a retry", async () => {
    const sent: {
      output_config: { format: { schema: unknown } };
      system: unknown;
      messages: unknown;
    }[] = [];
    const client = {
      beta: {
        messages: {
          create: async (params: (typeof sent)[number]) => {
            sent.push(params);
            return {
              stop_reason: "end_turn",
              content: [{ type: "text", text: JSON.stringify(gutterAnswer()) }],
            };
          },
        },
      },
    } as unknown as GeneratorClient;
    const generator = new ClaudeDefinitionGenerator(client, "claude-test", "low");
    const answer = await generator.generate(GUTTER_BRIEF);
    expect(sent[0]?.output_config.format.schema).toBe(generatedMockCallSchema);
    expect(JSON.stringify(sent[0]?.system)).toContain("practice sales call");
    expectFits(generatedMockCallSchema, answer);
    await generator.generate(GUTTER_BRIEF, { answer, problems: ["the pickup line is too long"] });
    expect(JSON.stringify(sent[1]?.messages)).toContain("the pickup line is too long");
  });

  it("closes every object node in the interviewer reply schema", () => {
    expect(expectApiSafeSchema(interviewerReplySchema)).toBe(1);
  });

  it("closes every object node in the scorecard schema", () => {
    expect(expectApiSafeSchema(scoreCardSchema(["communication", "reliability"]))).toBe(2);
    expect(expectApiSafeSchema(scoreCardSchema(["communication"], true))).toBe(3);
  });

  it("closes every object node in the generated definition schema", () => {
    // Root, interviewer, candidate, question, competency, anchors.
    expect(expectApiSafeSchema(generatedDefinitionSchema)).toBe(6);
  });

  it("closes every object node in the picker and prospect schemas", () => {
    expect(expectApiSafeSchema(pickerSchema(["line-1", "line-2"]))).toBe(1);
    expect(expectApiSafeSchema(prospectSchema(["d2_lawsuit", "d3_pitch"]))).toBe(1);
  });

  it("asks the model only for fields code does not set itself", () => {
    const properties = generatedDefinitionSchema.properties as Record<string, unknown>;
    expect(Object.keys(properties).sort()).toEqual([
      "candidate",
      "closing",
      "competencies",
      "interviewer",
      "maxCallMinutes",
      "opening",
      "questions",
    ]);
    expect([...(generatedDefinitionSchema.required as string[])].sort()).toEqual(
      Object.keys(properties).sort(),
    );
  });

  it("mirrors the shipped demo definition minus identity fields", () => {
    const demo = JSON.parse(
      readFileSync(new URL("../../config/definitions/demo-va.json", import.meta.url), "utf8"),
    ) as Record<string, unknown>;
    const identity = ["version", "client", "role", "mode", "demo"];
    const modelFields = Object.keys(demo)
      .filter((key) => !identity.includes(key))
      .sort();
    const properties = generatedDefinitionSchema.properties as Record<string, unknown>;
    expect(Object.keys(properties).sort()).toEqual(modelFields);
  });

  it("sends the generated definition schema on the wire", async () => {
    let sentSchema: unknown;
    const client = {
      beta: {
        messages: {
          create: async (params: { output_config?: { format?: { schema?: unknown } } }) => {
            sentSchema = params.output_config?.format?.schema;
            return { stop_reason: "end_turn", content: [{ type: "text", text: "{}" }] };
          },
        },
      },
    } as unknown as GeneratorClient;
    const generator = new ClaudeDefinitionGenerator(client, "claude-test", "low");
    await generator.generate({
      id: "acme-va-screen",
      clientSlug: "acme",
      clientName: "Acme",
      role: "Virtual Assistant",
      mode: "interviewer",
      material: "Client material.",
    });
    expect(sentSchema).toBe(generatedDefinitionSchema);
    expectApiSafeSchema(sentSchema);
  });
});
