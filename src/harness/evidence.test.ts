import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { changedSince } from "../../scripts/changed-since.ts";
import { releaseBlockers, unsupported } from "../../scripts/release-lib.ts";
import { FsStorage } from "../storage/fs.ts";
import { collectEvidence } from "./evidence.ts";

const ids = (letter: string, count = 20) =>
  Array.from({ length: count }, (_, i) => `${letter}${String(i).padStart(21, "0")}`);
const COMMIT = "a".repeat(40);
const scenario = (letter: string, patch: object = {}) => ({
  revision: "2026-12-28",
  rubricVersion: "3",
  promptVersion: "prospect-prompt-dynamic-v2",
  approvedBy: "Harold",
  approvedAt: "2026-12-28T00:00:00Z",
  calibration: "2 reviewers, 20 calls, scores within one point on 18",
  commit: COMMIT,
  sessionIds: ids(letter),
  liveFinals: 20,
  measuredTurns: 200,
  signoffs: { conversation: true, audio: true, rubric: true },
  verdict: "PASS",
  ...patch,
});
const report = (johan: object = {}, gary: object = {}) => ({
  build: "b",
  policyVersion: "p",
  providers: {},
  voices: {},
  jointVerdict: "PASS BOTH",
  scenarios: { johan: scenario("j", johan), gary: scenario("g", gary) },
});
const options = { now: Date.parse("2027-01-10"), changedSince: () => [] as string[] };

describe("the release gate", () => {
  it("passes only complete evidence from one unchanged build, whatever the verdict field says", () => {
    expect(releaseBlockers(report(), options)).toEqual([]);
    const claimed = report({ liveFinals: 3, sessionIds: ids("j", 3) });
    expect(releaseBlockers(claimed, options)).toEqual(["johan: live finals 3/20"]);
  });

  it.each([
    ["repeated call ids", { sessionIds: Array(20).fill(ids("j", 1)[0]) }, /repeat/],
    ["made-up call ids", { sessionIds: ids("j").map((_, i) => `call-${i}`) }, /not a call id/],
    ["the other scenario's calls", { sessionIds: ids("g") }, /both scenarios/],
    ["a missing calibration", { calibration: "" }, /calibration/],
    ["the synthetic fixture", { revision: "synthetic-fixture-unapproved" }, /revision/],
    ["a short commit", { commit: "ee7774a" }, /full commit hash/],
    ["another build", { commit: "b".repeat(40) }, /different builds/],
    ["a future approval", { approvedAt: "2027-06-01" }, /future/],
    ["a missing ear check", { signoffs: { conversation: true, rubric: true } }, /signoff audio/],
  ])("refuses %s", (_name, patch, reason) => {
    expect(releaseBlockers(report(patch), options).join("\n")).toMatch(reason);
  });

  it("refuses a build that changed after it was tested, or that it can't find", () => {
    const changed = { ...options, changedSince: () => ["src/server/routes.ts"] };
    expect(releaseBlockers(report(), changed)).toEqual([
      "1 files changed since the tested commit: src/server/routes.ts",
    ]);
    const unknown = { ...options, changedSince: () => null };
    expect(releaseBlockers(report(), unknown)).toEqual([
      "the tested commit is not in this repository",
    ]);
  });

  it("refuses a report that still says HOLD, and numbers storage can't back", () => {
    expect(releaseBlockers(report({ verdict: "HOLD" }), options)).toEqual([
      "johan: verdict is not PASS",
    ]);
    const claimed = scenario("j");
    const stored = { commit: COMMIT, sessionIds: ids("j"), measuredTurns: 200 };
    expect(unsupported(claimed, stored)).toEqual([]);
    expect(unsupported(claimed, { ...stored, sessionIds: ids("j", 19) })[0]).toMatch(/^1 call ids/);
    expect(unsupported(claimed, { ...stored, measuredTurns: 40 })[0]).toMatch(/storage holds 40/);
    expect(unsupported(claimed, { ...stored, commit: "b".repeat(40) })[0]).toMatch(
      /another commit/,
    );
    expect(unsupported(claimed, undefined)).toHaveLength(1);
  });

  it("sees an edited and an untracked file, from any folder", () => {
    const root = mkdtempSync(join(tmpdir(), "mock-call-gate-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd: root,
        encoding: "utf8",
        stdio: "pipe",
      }).trim();
    git("init", "-q");
    writeFileSync(join(root, "app.ts"), "1");
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs/report.json"), "{}");
    git("add", ".");
    git("commit", "-qm", "a");
    const commit = git("rev-parse", "HEAD");
    expect(changedSince(commit, root)).toEqual([]);
    writeFileSync(join(root, "docs/report.json"), "{ }");
    expect(changedSince(commit, root)).toEqual([]);
    writeFileSync(join(root, "app.ts"), "2");
    writeFileSync(join(root, "extra.ts"), "3");
    expect(changedSince(commit, root)).toEqual(["app.ts", "extra.ts"]);
    expect(changedSince("f".repeat(40), root)).toBeNull();
  });

  it("still holds both scenarios on what is in the repository today", () => {
    const run = spawnSync(process.execPath, ["scripts/release-check.mjs"], { encoding: "utf8" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("HOLD BOTH");
    expect(run.stderr).toContain("gary: live finals 0/20");
    expect(run.stderr).toContain("johan: live finals 0/20");
  });

  it("refuses the example evidence file as it ships", () => {
    const run = spawnSync(
      process.execPath,
      ["scripts/evidence-intake.mjs", "docs/evidence.example.json", "docs/evidence.example.json"],
      { encoding: "utf8" },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("EVIDENCE REJECTED");
  });
});

describe("collecting evidence from storage", () => {
  it("counts finished, verified finals and their measured waits, and lists the rest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mock-call-evidence-"));
    const storage = new FsStorage(dir, "s");
    const save = (id: string, patch: object) =>
      storage.putJson(
        `sessions/${id}/state.json`,
        {
          id,
          name: "Ada",
          startedAt: "2026-12-28T10:00:00Z",
          endedAt: "2026-12-28T10:05:00Z",
          turns: [],
          harnessComplete: true,
          recordingCheck: { decodedBy: "browser" },
          build: { commit: COMMIT, stt: "groq", tts: "deepgram", prospect: "claude" },
          manifest: [1200, 900].map((wait, turnIndex) => ({
            turnIndex,
            speaker: "prospect",
            text: "",
            startMs: 0,
            endMs: 1,
            latency: { speechEndToFirstAudioMs: wait },
          })),
          ...patch,
        },
        "0",
      );
    await save("a", {});
    await save("b", { duplicateFinal: true });
    await save("c", { harnessComplete: false, harnessIncompleteReasons: ["line_not_heard"] });
    await save("f", { recordingCheck: { decodedBy: "none" } });
    await save("h", {
      build: { commit: COMMIT, stt: "fake", tts: "deepgram", prospect: "claude" },
    });
    await save("d", { interview: { definitionId: "g" } });
    for (const id of ["i", "j"]) {
      await save(id, { interview: { definitionId: "johan-rahardjo-appointment-setter-sdr" } });
    }
    await save("e", { startedAt: "2026-12-01T10:00:00Z" });
    const found = await collectEvidence(storage, { johan: null, gary: "g" }, "2026-12-20");
    expect(found.johan).toEqual({
      commit: COMMIT,
      sessionIds: ["a"],
      liveFinals: 1,
      measuredTurns: 2,
      latencyP50Ms: 900,
      latencyP95Ms: 1200,
      incomplete: [{ id: "c", reasons: ["line_not_heard"] }],
      notCounted: [
        { id: "b", why: "a second final under the same name" },
        { id: "f", why: "nobody has decoded the recording" },
        { id: "h", why: "a fake provider was on" },
      ],
    });
    expect(found.gary.sessionIds).toEqual(["d"]);
    const printed = execFileSync(process.execPath, ["scripts/evidence-collect.ts"], {
      encoding: "utf8",
      env: { ...process.env, STORAGE: "fs", STORAGE_DIR: dir },
    });
    expect(JSON.parse(printed).johan.liveFinals).toBe(2);
  });
});

describe("the off-script cases", () => {
  it("points every locally checked case at a test that exists", () => {
    const { scenarios } = JSON.parse(readFileSync("docs/off-script-eval.json", "utf8")) as {
      scenarios: { id: string; test?: { file: string; name: string } }[];
    };
    const linked = scenarios.filter((entry) => entry.test);
    expect(linked.length).toBeGreaterThanOrEqual(11);
    for (const { id, test } of linked) {
      const file = test?.file ?? "";
      expect(existsSync(file), `${id}: ${file}`).toBe(true);
      expect(readFileSync(file, "utf8"), `${id}: ${test?.name}`).toContain(test?.name);
    }
    expect(new Set(scenarios.map((entry) => entry.id)).size).toBe(scenarios.length);
  });
});
