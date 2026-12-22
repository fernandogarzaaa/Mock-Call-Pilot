import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/load.ts";
import { readinessProblems } from "../src/config/readiness.ts";

const SECRET = /KEY|SECRET|CODE|TOKEN|PASSWORD/;

const services = readFileSync("render.yaml", "utf8")
  .split(/^ {2}- type: web$/m)
  .slice(1)
  .map((block) => {
    const env: Record<string, string> = {};
    const literal = new Set<string>();
    for (const [, key, kind, value] of block.matchAll(
      /- key: (\w+)\n\s+(value|sync): (.+)/g,
    ) as Iterable<[string, string, string, string]>) {
      env[key] = kind === "value" ? value : "set-in-dashboard";
      if (kind === "value") literal.add(key);
    }
    const field = (name: string) => new RegExp(`^ {4}${name}: (.+)$`, "m").exec(block)?.[1];
    return { name: field("name") ?? "", field, env, literal };
  });

describe("render.yaml", () => {
  it("describes the candidate service and the preview", () => {
    expect(services.map((service) => service.name)).toEqual([
      "mock-call-pilot",
      "mock-call-pilot-preview",
    ]);
  });

  it.each(services)("$name names everything a live server needs to be ready", ({ env }) => {
    expect(() => loadConfig("config", env)).not.toThrow();
    expect(readinessProblems({ ...env, RENDER: "true" })).toEqual([]);
  });

  it.each(services)("$name holds no secret value and never deploys itself", (service) => {
    expect([...service.literal].filter((key) => SECRET.test(key))).toEqual([]);
    expect(service.field("autoDeploy")).toBe("false");
    expect(service.field("healthCheckPath")).toBe("/readyz");
  });

  it("keeps the voice harness off for candidates until the release gate passes", () => {
    const candidate = services.find((service) => service.name === "mock-call-pilot");
    expect(candidate?.env).not.toHaveProperty("VOICE_HARNESS_DEFINITIONS");
  });
});

describe("Dockerfile", () => {
  const dockerfile = readFileSync("Dockerfile", "utf8");
  it("runs as a plain user, from the locked packages and the pinned pnpm", () => {
    const pnpm = /pnpm@([\d.]+)/.exec(
      JSON.parse(readFileSync("package.json", "utf8")).packageManager,
    );
    expect(dockerfile).toContain(`pnpm@${pnpm?.[1]}`);
    expect(dockerfile).toContain("--frozen-lockfile");
    expect(dockerfile.indexOf("USER node")).toBeGreaterThan(dockerfile.indexOf("RUN pnpm"));
    expect(dockerfile.indexOf("USER node")).toBeLessThan(dockerfile.indexOf("CMD"));
  });
});
