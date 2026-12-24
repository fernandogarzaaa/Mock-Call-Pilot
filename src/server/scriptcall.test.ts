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

async function harness(
  aiCalls: string | undefined,
  setup: () => unknown = kilnAnswer,
  prospect: () => unknown = () => reply({ say: "Hi Ada. What's this about?" }),
) {
  const dir = await mkdtemp(join(tmpdir(), "script-call-"));
  dirs.push(dir);
  const { ai, jobs } = scripted({
    setup,
    review,
    candidate: caller,
    prospect,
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

type App = ReturnType<typeof buildApp>;

async function open(app: App) {
  const created = await app.request("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: CODE, name: "Ada", definitionId: KILN.id }),
  });
  return (await created.json()) as { id: string; openingText: string };
}

async function turn(app: App, id: string, index: number, fields: Record<string, string | Blob>) {
  const form = new FormData();
  const all = { turnIndex: String(index), clientMs: "1000", ...fields };
  for (const [key, value] of Object.entries(all)) form.append(key, value);
  const res = await app.request(`/api/s/${id}/turn`, { method: "POST", body: form });
  return (await res.json()) as Record<string, unknown>;
}
const silent = (app: App, id: string, index: number) => turn(app, id, index, { silent: "1" });
const speak = (app: App, id: string, index: number, text: string) =>
  turn(app, id, index, { mime: "audio/webm", audio: new Blob([text], { type: "audio/webm" }) });

describe("a call from a pasted script", () => {
  it("goes from the raw script to a call that the AI answers", async () => {
    const { app, jobs, generate, post, paste, page } = await harness(KILN.id);
    const pasted = await paste();
    expect(pasted.status).toBe(201);
    expect(await pasted.text()).toContain("What settles the worry about teaching?");
    expect(generate).not.toHaveBeenCalled();
    await vi.waitFor(async () => expect(await page()).toContain("Passed."));
    expect((await post(`/admin/definitions/${KILN.id}/activate`)).status).toBe(303);

    const session = await open(app);
    expect(session.openingText).toBe("Tin Lantern, Ines here.");
    expect(await speak(app, session.id, 1, "Hi, it's Ada")).toMatchObject({
      text: "Hi Ada. What's this about?",
      ended: false,
    });
    expect(jobs.at(-1)?.message).toContain("Hi, it's Ada");
  });

  it("has the page record both voices with AI_CALLS alone, and gives a silent line its voice", async () => {
    const { app, post, paste, page } = await harness(KILN.id);
    await paste();
    await vi.waitFor(async () => expect(await page()).toContain("Passed."));
    await post(`/admin/definitions/${KILN.id}/activate`);
    const shell = await app.request(`/call?code=${CODE}&definition=${KILN.id}`);
    expect(await shell.text()).toMatch(/"voiceHarness":\s*true/);

    const { id } = await open(app);
    const quiet = await silent(app, id, 1);
    expect(quiet).toMatchObject({ text: "What's this about?", ended: false });
    const speech = new FormData();
    for (const [key, value] of Object.entries({
      session: id,
      code: CODE,
      text: String(quiet.text),
      token: String(quiet.speechToken),
    })) {
      speech.append(key, value);
    }
    expect((await app.request("/api/speech", { method: "POST", body: speech })).status).toBe(200);
  });

  it("ends the call as our fault when the AI stays away through silence", async () => {
    let up = true;
    const { app, post, paste, page } = await harness(KILN.id, kilnAnswer, () => {
      if (!up) throw new Error("model timeout");
      return reply();
    });
    await paste();
    await vi.waitFor(async () => expect(await page()).toContain("Passed."));
    await post(`/admin/definitions/${KILN.id}/activate`);
    const { id } = await open(app);
    up = false;
    await speak(app, id, 1, "Hi, it's Ada");
    expect(await silent(app, id, 2)).toMatchObject({ ended: false });
    expect(await silent(app, id, 3)).toMatchObject({
      ended: true,
      endReason: "prospect_ended",
      stopped: "prospect_unavailable",
    });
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
