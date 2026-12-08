import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pickerSchema } from "../picker/claude.ts";
import type { GeneratorClient } from "../prospect/claude.ts";
import { prospectSchema } from "../prospect/claude.ts";
import {
  ClaudeDefinitionGenerator,
  generatedDefinitionSchema,
  interviewerReplySchema,
  scoreCardSchema,
} from "./claude.ts";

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

describe("Anthropic structured-output schemas", () => {
  it("closes every object node in the interviewer reply schema", () => {
    expect(expectApiSafeSchema(interviewerReplySchema)).toBe(1);
  });

  it("closes every object node in the scorecard schema", () => {
    expect(expectApiSafeSchema(scoreCardSchema(["communication", "reliability"]))).toBe(2);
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
