import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseDefinition } from "../interviewer/definition.ts";
import { FakeInterviewer } from "../interviewer/engine.ts";
import type { DefinitionGenerator } from "../interviewer/generate.ts";
import { FakePicker } from "../picker/fake.ts";
import { fixtureScript } from "../script/fixture.ts";
import { FsStorage } from "../storage/fs.ts";
import { FakeTranscriber } from "../stt/fake.ts";
import { FakeSynthesizer } from "../tts/fake.ts";
import type { ResolvedConfig } from "../types/index.ts";
import { buildApp } from "./app.ts";

const CODE = "open-sesame";
const ADMIN = "admin-secret";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A valid generated definition body, as the model would return it. */
async function generatedBody(): Promise<Record<string, unknown>> {
  const raw = JSON.parse(
    await readFile(new URL("../../config/definitions/demo-va.json", import.meta.url), "utf8"),
  ) as Record<string, unknown>;
  return { ...raw, demo: false };
}

async function harness(generator?: DefinitionGenerator, adminCode: string | null = ADMIN) {
  const dir = await mkdtemp(join(tmpdir(), "agency-admin-"));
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
  const storage = new FsStorage(dir, "test-secret");
  const app = buildApp({
    config,
    storage,
    transcriber: new FakeTranscriber(),
    synthesizer: new FakeSynthesizer(),
    picker: new FakePicker(fixtureScript),
    speechSecret: "test-speech-secret",
    definitions: new Map([[def.id, def]]),
    interviewer: new FakeInterviewer(),
    adminCode: adminCode ?? undefined,
    generator,
  });
  return { app, storage };
}

async function signIn(app: { request: ReturnType<typeof buildApp>["request"] }) {
  const form = new FormData();
  form.append("adminCode", ADMIN);
  const res = await app.request("/admin/login", { method: "POST", body: form });
  expect(res.status).toBe(303);
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  return { headers: { cookie } };
}

function ingestForm(overrides: Record<string, string> = {}): FormData {
  const form = new FormData();
  const fields: Record<string, string> = {
    adminCode: ADMIN,
    clientSlug: "acme",
    clientName: "Acme Inc",
    role: "Virtual Assistant",
    mode: "interviewer",
    candidateCode: "acme-code-123",
    material: "Acme needs a VA for inbox and calendar. Candidates should warn early.",
    ...overrides,
  };
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  return form;
}

describe("admin ingestion and activation", () => {
  it("gates admin routes on the admin code, and disables them without one", async () => {
    const { app } = await harness();
    expect((await app.request("/admin")).status).toBe(403);
    expect((await app.request("/admin?code=wrong")).status).toBe(403);
    expect((await app.request(`/admin?code=${ADMIN}`)).status).toBe(403);
    const ok = await app.request("/admin", await signIn(app));
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("demo-va");

    const { app: noAdmin } = await harness(undefined, null);
    expect((await noAdmin.request(`/admin?code=${ADMIN}`)).status).toBe(503);
  });

  it("ingests a draft, keeps the link dead until activation, then per-client code only", async () => {
    const body = await generatedBody();
    const { app, storage } = await harness({ generate: async () => body });

    const created = await app.request("/admin/definitions", {
      method: "POST",
      body: ingestForm(),
    });
    expect(created.status).toBe(201);
    expect(await created.text()).toContain("acme-virtual-assistant");
    const stored = await storage.getJson<{ status: string; accessCodeHash: string }>(
      "definitions/acme-virtual-assistant.json",
    );
    expect(stored?.value.status).toBe("draft");
    expect(stored?.value.accessCodeHash).not.toContain("acme-code-123");
    expect(stored?.value.accessCodeHash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);

    // Draft: candidate link does not work yet.
    const draft = await app.request("/call?code=acme-code-123&definition=acme-virtual-assistant");
    expect(draft.status).toBe(404);

    const activate = new FormData();
    activate.append("adminCode", ADMIN);
    const activated = await app.request("/admin/definitions/acme-virtual-assistant/activate", {
      method: "POST",
      body: activate,
    });
    expect(activated.status).toBe(303);

    // Active: its own code opens it, the shared code does not.
    const page = await app.request("/call?code=acme-code-123&definition=acme-virtual-assistant");
    expect(page.status).toBe(200);
    const shared = await app.request(`/call?code=${CODE}&definition=acme-virtual-assistant`);
    expect(shared.status).toBe(403);
    const session = await app.request("/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: CODE,
        name: "Ada",
        definitionId: "acme-virtual-assistant",
      }),
    });
    expect(session.status).toBe(403);

    // The repo demo definition still answers to the shared code.
    const demo = await app.request(`/call?code=${CODE}&definition=demo-va`);
    expect(demo.status).toBe(200);

    // Dashboard lists it active.
    const dashboard = await app.request("/admin", await signIn(app));
    const html = await dashboard.text();
    expect(html).toContain("acme-virtual-assistant");
    expect(html).toContain("active");
  });

  it("rejects invalid generation output with problems and stores nothing", async () => {
    const body = await generatedBody();
    body.questions = [];
    const { app, storage } = await harness({ generate: async () => body });
    const res = await app.request("/admin/definitions", { method: "POST", body: ingestForm() });
    expect(res.status).toBe(422);
    expect(await res.text()).toContain("Generation was rejected");
    expect(await storage.list("definitions/")).toEqual([]);
  });

  it("reports generation unavailable without a key and stores nothing", async () => {
    const { app, storage } = await harness();
    const res = await app.request("/admin/definitions", { method: "POST", body: ingestForm() });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("Anthropic API key");
    expect(await storage.list("definitions/")).toEqual([]);
  });

  it("refuses a duplicate definition id", async () => {
    const body = await generatedBody();
    const { app } = await harness({ generate: async () => body });
    const first = await app.request("/admin/definitions", { method: "POST", body: ingestForm() });
    expect(first.status).toBe(201);
    const second = await app.request("/admin/definitions", { method: "POST", body: ingestForm() });
    expect(second.status).toBe(409);
  });

  it("dashboard lists sessions with scorecard summary", async () => {
    const { app } = await harness();
    const created = await app.request("/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: CODE, name: "Ada Candidate", definitionId: "demo-va" }),
    });
    expect(created.status).toBe(201);
    const dashboard = await app.request("/admin", await signIn(app));
    const html = await dashboard.text();
    expect(html).toContain("Ada Candidate");
    expect(html).toContain("demo-va");
    expect(html).toContain("in progress");
  });

  it("dashboard renders pills, chips and human dates; call page carries definition identity", async () => {
    const { app } = await harness();
    const dashboard = await app.request("/admin", await signIn(app));
    const html = await dashboard.text();
    expect(html).toContain('class="pill pill-active"');
    expect(html).toContain("AI interviewer");
    expect(html).toContain("Demo Client (placeholder)");

    const call = await app.request(`/call?code=${CODE}&definition=demo-va`);
    const page = await call.text();
    expect(page).toContain('"kind":"interviewer"');
    expect(page).toContain('"clientName":"Demo Client (placeholder)"');
    expect(page).toContain('"interviewerName":"Alex"');
    expect(page).toContain('"questionCount":');
  });

  it("session and practice responses carry interview question progress", async () => {
    const { app } = await harness();
    const created = await app.request("/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: CODE, name: "Ada Candidate", definitionId: "demo-va" }),
    });
    const session = (await created.json()) as { progress?: { question: number; total: number } };
    expect(session.progress?.question).toBe(1);
    expect(session.progress?.total).toBeGreaterThan(1);

    const practice = await app.request("/api/practice", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: CODE, definitionId: "demo-va" }),
    });
    const body = (await practice.json()) as { progress?: { question: number; total: number } };
    expect(body.progress).toEqual(session.progress);
  });
});
