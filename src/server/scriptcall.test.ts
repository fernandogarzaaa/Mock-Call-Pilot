import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeInterviewer } from "../interviewer/engine.ts";
import { UnavailableScorer } from "../interviewer/score.ts";
import { FakePicker } from "../picker/fake.ts";
import { fixtureScript } from "../script/fixture.ts";
import { ScriptScorer } from "../scriptcall/assess.ts";
import { KILN, KILN_SCRIPT, kilnAnswer, reply, scripted } from "../scriptcall/script.fixture.ts";
import { FsStorage } from "../storage/fs.ts";
import { FakeTranscriber } from "../stt/fake.ts";
import { FakeSynthesizer } from "../tts/fake.ts";
import { buildApp } from "./app.ts";

const ADMIN = "admin-secret";
const CODE = "kiln-code-123";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const review = () => ({ problems: [], concerns: kilnAnswer().concerns, notes: [] });
const caller = () => ({ say: "Hi Ines, it's Ada. Bye.", hang_up: "yes" });

async function harness(aiCalls: string | undefined, setup: () => unknown = kilnAnswer) {
  const dir = await mkdtemp(join(tmpdir(), "script-call-"));
  dirs.push(dir);
  const { ai, jobs } = scripted({
    setup,
    review,
    candidate: caller,
    prospect: () => reply({ say: "Hi Ada. What's this about?" }),
  });
  const generate = vi.fn(async () => ({}));
  const app = buildApp({
    config: {
      mode: "demo",
      script: fixtureScript,
      maxCallMinutes: 30,
      maxCallMinutesIsDemo: false,
      noticeText: "NOTICE",
      clientDetails: "CLIENT",
      taskInstructions: "TASK",
      accessCode: "shared",
    },
    storage: new FsStorage(dir, "test-secret"),
    transcriber: new FakeTranscriber(),
    synthesizer: new FakeSynthesizer(),
    picker: new FakePicker(fixtureScript),
    speechSecret: "test-speech-secret",
    definitions: new Map(),
    interviewer: new FakeInterviewer(),
    scorer: new ScriptScorer(ai, new UnavailableScorer()),
    adminCode: ADMIN,
    generator: { generate },
    ai,
    aiCalls,
  });
  const post = (path: string, fields: Record<string, string> = {}) => {
    const form = new FormData();
    for (const [key, value] of Object.entries({ adminCode: ADMIN, ...fields })) {
      form.append(key, value);
    }
    return app.request(path, { method: "POST", body: form });
  };
  const paste = (material = KILN_SCRIPT) =>
    post("/admin/definitions", {
      clientSlug: KILN.clientSlug,
      clientName: KILN.clientName,
      role: KILN.role,
      mode: "mock-call",
      candidateCode: CODE,
      material,
    });
  const login = await post("/admin/login");
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const page = async () =>
    (await app.request(`/admin/definitions/${KILN.id}`, { headers: { cookie } })).text();
  return { app, jobs, generate, post, paste, page };
}

describe("a call from a pasted script", () => {
  it("goes from the raw script to a call that the AI answers", async () => {
    const { app, jobs, generate, post, paste, page } = await harness(KILN.id);
    const pasted = await paste();
    expect(pasted.status).toBe(201);
    expect(await pasted.text()).toContain("What settles the worry about teaching?");
    expect(generate).not.toHaveBeenCalled();
    await vi.waitFor(async () => expect(await page()).toContain("Passed."));
    expect((await post(`/admin/definitions/${KILN.id}/activate`)).status).toBe(303);

    const created = await app.request("/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: CODE, name: "Ada", definitionId: KILN.id }),
    });
    const session = (await created.json()) as { id: string; openingText: string };
    expect(session.openingText).toBe("Tin Lantern, Ines here.");
    const form = new FormData();
    form.append("audio", new Blob(["Hi, it's Ada"], { type: "audio/webm" }), "turn.webm");
    form.append("mime", "audio/webm");
    form.append("turnIndex", "1");
    form.append("clientMs", "1000");
    const turn = await app.request(`/api/s/${session.id}/turn`, { method: "POST", body: form });
    expect(await turn.json()).toMatchObject({ text: "Hi Ada. What's this about?", ended: false });
    expect(jobs.at(-1)?.message).toContain("Hi, it's Ada");
  });

  it("refuses to open a call while the script leaves out who the prospect is", async () => {
    const { post, paste, page, jobs } = await harness("*", () => ({
      ...kilnAnswer(),
      prospect: { name: "", who: "", quote: "" },
    }));
    expect(await (await paste()).text()).toContain("The script leaves something out");
    expect((await post(`/admin/definitions/${KILN.id}/activate`)).status).toBe(422);
    expect(await page()).toContain("Who is the prospect");
    expect(jobs.map((job) => job.name)).toEqual(["setup"]);
  });

  it("is off unless the setting names it", async () => {
    const { paste, generate, jobs } = await harness(undefined);
    await paste();
    expect(generate).toHaveBeenCalled();
    expect(jobs).toEqual([]);
  });
});
