import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseDefinition } from "../interviewer/definition.ts";
import { FakeInterviewer } from "../interviewer/engine.ts";
import type { ScoreCard, Scorer } from "../interviewer/score.ts";
import { FakePicker } from "../picker/fake.ts";
import { fixtureScript } from "../script/fixture.ts";
import { FsStorage } from "../storage/fs.ts";
import { FakeTranscriber } from "../stt/fake.ts";
import { FakeSynthesizer } from "../tts/fake.ts";
import type { ResolvedConfig } from "../types/index.ts";
import { buildApp } from "./app.ts";

const CODE = "open-sesame";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const ANSWER =
  "I supported three US clients for two years, mostly inbox, calendar and invoicing, and I warn clients early when a deadline slips.";

async function harness(scorer?: Scorer) {
  const dir = await mkdtemp(join(tmpdir(), "agency-interviewer-"));
  dirs.push(dir);
  const def = parseDefinition(
    "demo-va",
    JSON.parse(
      await readFile(new URL("../../config/definitions/demo-va.json", import.meta.url), "utf8"),
    ),
  );
  const config: ResolvedConfig = {
    mode: "demo",
    script: fixtureScript,
    maxCallMinutes: 30,
    maxCallMinutesIsDemo: false,
    noticeText: "NOTICE",
    clientDetails: "CLIENT",
    taskInstructions: "TASK",
    accessCode: CODE,
  };
  const app = buildApp({
    config,
    storage: new FsStorage(dir, "test-secret"),
    transcriber: new FakeTranscriber(),
    synthesizer: new FakeSynthesizer(),
    picker: new FakePicker(fixtureScript),
    speechSecret: "test-speech-secret",
    definitions: new Map([[def.id, def]]),
    interviewer: new FakeInterviewer(),
    scorer,
    adminCode: "admin-secret",
  });
  return { app, def };
}

function turnForm(text: string, index: number): FormData {
  const form = new FormData();
  form.append("audio", new Blob([text], { type: "audio/webm" }), "turn.webm");
  form.append("mime", "audio/webm");
  form.append("turnIndex", String(index));
  form.append("clientMs", "1000");
  return form;
}

describe("interview mode routes", () => {
  it("serves the definition texts on the call page and 404s an unknown definition", async () => {
    const { app, def } = await harness();
    const page = await app.request(`/call?code=${CODE}&definition=demo-va`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(def.candidate.title);
    expect(html).toContain("demo-va");
    const missing = await app.request(`/call?code=${CODE}&definition=nope`);
    expect(missing.status).toBe(404);
  });

  it("runs a full interview, stores transcript and scorecard, shows both on review", async () => {
    const scored: ScoreCard = {
      status: "scored",
      definitionId: "demo-va",
      overallScore: 8,
      recommendation: "advance",
      competencies: [
        {
          competencyId: "communication",
          label: "Communication",
          level: "good",
          score: 8,
          evidence: [ANSWER],
          rationale: "Clear and specific.",
        },
      ],
      strengths: ["Early warnings"],
      gaps: [],
      coverage: 1,
      summary: "Strong screening interview.",
    };
    const { app, def } = await harness({ score: async () => scored });

    const created = await app.request("/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: CODE, name: "Ada Candidate", definitionId: "demo-va" }),
    });
    expect(created.status).toBe(201);
    const session = (await created.json()) as { id: string; openingText: string };
    expect(session.openingText).toContain(def.questions[0]?.text);

    let index = 1;
    let ended = false;
    for (let guard = 0; guard < 30 && !ended; guard++) {
      const res = await app.request(`/api/s/${session.id}/turn`, {
        method: "POST",
        body: turnForm(ANSWER, index),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ended: boolean; endReason?: string };
      ended = body.ended;
      if (ended) expect(body.endReason).toBe("interview_complete");
      index++;
    }
    expect(ended).toBe(true);

    const endForm = new FormData();
    endForm.append("audio", new Blob(["audio-bytes"], { type: "audio/webm" }), "call.webm");
    endForm.append("mime", "audio/webm");
    endForm.append("reason", "interview_complete");
    const end = await app.request(`/api/s/${session.id}/end`, { method: "POST", body: endForm });
    expect(end.status).toBe(200);

    const transcript = await app.request(`/r/${session.id}/transcript.json`);
    expect(transcript.status).toBe(200);
    const transcriptBody = (await transcript.json()) as { definitionId?: string };
    expect(transcriptBody.definitionId).toBe("demo-va");

    const login = await app.request("/admin/login", {
      method: "POST",
      body: new URLSearchParams({ adminCode: "admin-secret" }),
    });
    const headers = { cookie: (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "" };
    expect((await app.request(`/r/${session.id}/scorecard.json`)).status).toBe(404);
    const card = await app.request(`/r/${session.id}/scorecard.json`, { headers });
    expect(card.status).toBe(200);
    expect(((await card.json()) as ScoreCard).overallScore).toBe(8);

    const review = await app.request(`/r/${session.id}`, { headers });
    const reviewHtml = await review.text();
    expect(reviewHtml).toContain("Interview recording");
    expect(reviewHtml).toContain("Scorecard");
    expect(reviewHtml).toContain("advance");
  });

  it("rejects an unknown definition at session creation", async () => {
    const { app } = await harness();
    const res = await app.request("/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: CODE, name: "Ada", definitionId: "nope" }),
    });
    expect(res.status).toBe(422);
  });

  it("mock-call sessions still run without a definition", async () => {
    const { app } = await harness();
    const created = await app.request("/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: CODE, name: "Ada Candidate" }),
    });
    expect(created.status).toBe(201);
  });
});
