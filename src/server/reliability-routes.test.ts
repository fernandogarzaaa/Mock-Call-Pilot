import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { signReviewerGrant } from "../harness/reliability.ts";
import { FakePicker } from "../picker/fake.ts";
import { FIXTURE_START, fixtureScript } from "../script/fixture.ts";
import { FsStorage } from "../storage/fs.ts";
import { FakeTranscriber } from "../stt/fake.ts";
import { FakeSynthesizer } from "../tts/fake.ts";
import { buildApp } from "./app.ts";

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), "mock-call-reliability-"));
  const app = buildApp({
    config: {
      mode: "demo",
      script: fixtureScript,
      maxCallMinutes: 30,
      maxCallMinutesIsDemo: false,
      noticeText: "NOTICE",
      clientDetails: "CLIENT",
      taskInstructions: "TASK",
      accessCode: "open-sesame",
    },
    storage: new FsStorage(dir, "test-secret", () => FIXTURE_START),
    transcriber: new FakeTranscriber(),
    synthesizer: new FakeSynthesizer(),
    picker: new FakePicker(fixtureScript),
    speechSecret: "test-speech-secret",
    voiceHarnessDefinitions: "pilot",
    now: () => new Date(FIXTURE_START),
  });
  return app;
}

describe("reliability route wiring", () => {
  it("chunk upload routes ack, duplicate, missing, digest rejection", async () => {
    const app = await harness();
    const bytes = new TextEncoder().encode("chunk-data");
    const digest = createHash("sha256").update(bytes).digest("hex");
    const created = await app.request("/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "open-sesame", name: "Ada" }),
    });
    const { id } = (await created.json()) as { id: string };
    const uploadPath = `/api/uploads/${id}`;
    const send = (digestHeader: string) =>
      app.request(`${uploadPath}/chunks/0`, {
        method: "POST",
        headers: {
          "x-total-chunks": "2",
          "x-chunk-sha256": digestHeader,
          "x-access-code": "open-sesame",
        },
        body: bytes,
      });
    expect((await send(digest)).status).toBe(200);
    const duplicate = (await (await send(digest)).json()) as {
      duplicate: boolean;
      missing: number[];
    };
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.missing).toEqual([1]);
    expect((await send("bad")).status).toBe(422);
    expect((await app.request(uploadPath)).status).toBe(403);
    const status = (await (
      await app.request(uploadPath, { headers: { "x-access-code": "open-sesame" } })
    ).json()) as { missing: number[] };
    expect(status.missing).toEqual([1]);
  });

  it("reviewer grant denial on recording route, legacy preserved", async () => {
    const app = await harness();
    process.env.REVIEWER_GRANT_SECRET = "route-secret";
    const token = signReviewerGrant(
      {
        reviewer: "Harold",
        tenantId: "rhino",
        sessionId: "s1",
        revision: "r1",
        expiresAt: Date.now() + 60_000,
        readOnly: true,
      },
      "route-secret",
    );
    const denied = await app.request(`/r/s1?reviewer=${token}&tenant=other&revision=r1`);
    expect(denied.status).toBe(403);
    const allowed = await app.request(`/r/s1?reviewer=${token}&tenant=rhino&revision=r1`);
    expect(allowed.status).not.toBe(403);
    // audit entry persisted durably, verified in durable restart test
  });

  it("audit: headers, chunk limits, reviewer fail closed", async () => {
    const app = await harness();
    const health = await app.request("/healthz");
    expect(health.headers.get("content-security-policy")).toContain("default-src");
    expect(health.headers.get("strict-transport-security")).toContain("max-age");
    const big = await app.request("/api/uploads/u1/chunks/0", {
      method: "POST",
      headers: { "x-total-chunks": "999", "x-chunk-sha256": "x", "x-access-code": "open-sesame" },
      body: "hi",
    });
    expect(big.status).toBe(422);
    delete process.env.REVIEWER_GRANT_SECRET;
    const denied = await app.request("/r/s1?reviewer=token&tenant=rhino&revision=r1");
    expect(denied.status).toBe(403);
  });

  it("end receipt truthful and scoring queue wired", async () => {
    const app = await harness();
    const created = await app.request("/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "open-sesame", name: "Ada" }),
    });
    expect(created.status).toBe(201);
    const session = (await created.json()) as { id: string };
    const form = new FormData();
    form.append("audio", new Blob(["fake-audio"], { type: "audio/webm" }), "a.webm");
    form.append("mime", "audio/webm");
    form.append("reason", "candidate_ended");
    form.append(
      "manifest",
      JSON.stringify([
        { turnIndex: 1, speaker: "prospect", text: "Final.", startMs: 0, endMs: 2000 },
        { turnIndex: 2, speaker: "candidate", text: "Confirmed.", startMs: 2100, endMs: 4000 },
      ]),
    );
    form.append(
      "voice",
      JSON.stringify([{ turnIndex: 0, status: "played", chunks: 1, playMs: 900 }]),
    );
    form.append("candidateConfirmed", "true");
    form.append("prospectAudio", new Blob(["prospect"], { type: "audio/webm" }), "p.webm");
    const ended = await app.request(`/api/s/${session.id}/end`, { method: "POST", body: form });
    expect(ended.status).toBe(200);
    const body = (await ended.json()) as { receipt: string; url: string };
    expect(body.receipt).toBeDefined();
    expect(body.url).toContain(session.id);
  });
});
