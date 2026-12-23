import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseDefinition } from "../interviewer/definition.ts";
import { FakeInterviewer } from "../interviewer/engine.ts";
import type { DefinitionGenerator } from "../interviewer/generate.ts";
import { generateDefinition } from "../interviewer/generate.ts";
import { GUTTER_BRIEF, gutterAnswer } from "../interviewer/mockCallDraft.fixture.ts";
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

async function harness(
  generator?: DefinitionGenerator,
  adminCode: string | null = ADMIN,
  voiceHarnessDefinitions?: string,
) {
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
    voiceHarnessDefinitions,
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

  it("stores a generated mock call with its script, and shows what the brief left open", async () => {
    const { app, storage } = await harness({ generate: async () => gutterAnswer() });
    const { clientSlug, clientName, role, mode, material } = GUTTER_BRIEF;
    const created = await app.request("/admin/definitions", {
      method: "POST",
      body: ingestForm({ clientSlug, clientName, role, mode, material }),
    });
    expect(created.status).toBe(201);
    expect(await created.text()).toContain("Which days can Odette do?");
    const page = async () =>
      (await app.request(`/admin/definitions/${GUTTER_BRIEF.id}`, await signIn(app))).text();
    const html = await page();
    expect(html).toContain("Which days can Odette do?");
    expect(html.match(/<strong>Passed:/g)).toHaveLength(3);
    expect(html).not.toContain("will not stay on your script");
    expect((await storage.list("definitions/")).sort()).toEqual([
      `definitions/${GUTTER_BRIEF.id}.json`,
      `definitions/${GUTTER_BRIEF.id}/review.json`,
    ]);
    expect(await (await app.request("/admin", await signIn(app))).text()).not.toContain(
      "is stored but invalid",
    );
  });

  it("keeps a draft whose script was refused, and clears the note once it is replaced", async () => {
    const broken = gutterAnswer();
    broken.harness.close.pick = "x".repeat(301);
    const { app } = await harness({ generate: async () => broken });
    const { clientSlug, clientName, role, mode, material } = GUTTER_BRIEF;
    const created = await app.request("/admin/definitions", {
      method: "POST",
      body: ingestForm({ clientSlug, clientName, role, mode, material }),
    });
    expect(created.status).toBe(201);
    const page = async () =>
      (await app.request(`/admin/definitions/${GUTTER_BRIEF.id}`, await signIn(app))).text();
    const html = await page();
    expect(html).toContain("&quot;close, pick&quot; is longer than 300 characters");
    expect(html).toContain("will not stay on your script");
    expect(html).toContain("The script that was refused");

    const { definition } = await generateDefinition(
      { generate: async () => gutterAnswer() },
      GUTTER_BRIEF,
    );
    const form = new FormData();
    form.append("adminCode", ADMIN);
    form.append("id", GUTTER_BRIEF.id);
    form.append("definition", JSON.stringify(definition));
    await app.request("/admin/definitions/import", { method: "POST", body: form });
    const fixed = await page();
    expect(fixed).not.toContain("refused");
    expect(fixed).not.toContain("will not stay on your script");
    expect(fixed).toContain("Which days can Odette do?");
  });

  it("does not activate a draft with a refused script by accident, or forget why", async () => {
    const broken = gutterAnswer();
    broken.harness.close.pick = "x".repeat(301);
    const { app, storage } = await harness({ generate: async () => broken });
    const { clientSlug, clientName, role, mode, material, id } = GUTTER_BRIEF;
    await app.request("/admin/definitions", {
      method: "POST",
      body: ingestForm({ clientSlug, clientName, role, mode, material }),
    });
    const activate = async (extra: Record<string, string>) => {
      const form = new FormData();
      form.append("adminCode", ADMIN);
      for (const [key, value] of Object.entries(extra)) form.append(key, value);
      return app.request(`/admin/definitions/${id}/activate`, { method: "POST", body: form });
    };
    expect((await activate({})).status).toBe(422);

    const kept = await storage.getJson<{ definition: { id: string } }>(`definitions/${id}.json`);
    const form = new FormData();
    form.append("adminCode", ADMIN);
    form.append("id", id);
    form.append("candidateCode", "another-code");
    form.append("definition", JSON.stringify(kept?.value.definition));
    await app.request("/admin/definitions/import", { method: "POST", body: form });
    const page = await app.request(`/admin/definitions/${id}`, await signIn(app));
    expect(await page.text()).toContain("The script that was refused");

    expect((await activate({ withoutScript: "1" })).status).toBe(303);
  });

  it("lists a figure the brief never gave, wherever the prospect says it", async () => {
    const answer = gutterAnswer();
    const [first] = answer.harness.objections;
    if (first) first.line = `${first.line} We run 9000 buildings.`;
    const { openQuestions } = await generateDefinition(
      { generate: async () => answer },
      GUTTER_BRIEF,
    );
    expect(openQuestions.join(" ")).toContain("9000 buildings");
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

describe("importing a finished definition", () => {
  const CAFE = "test-cafe-sdr";
  const script = async () =>
    JSON.parse(
      await readFile(new URL("../harness/fixtures/test-cafe-sdr.json", import.meta.url), "utf8"),
    ) as Record<string, unknown>;
  const send = (
    app: Awaited<ReturnType<typeof harness>>["app"],
    fields: Record<string, string>,
  ) => {
    const form = new FormData();
    form.append("adminCode", ADMIN);
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    return app.request("/admin/definitions/import", { method: "POST", body: form });
  };
  const stored = async (storage: FsStorage) =>
    (
      await storage.getJson<{ status: string; accessCodeHash: string; definition: object }>(
        `definitions/${CAFE}.json`,
      )
    )?.value;

  it("adds a new one as a draft, then replaces it without touching its code or status", async () => {
    const { app, storage } = await harness();
    const body = await script();
    const added = await send(app, {
      id: CAFE,
      candidateCode: "cafe-code-1",
      definition: JSON.stringify(body),
    });
    expect(added.status).toBe(201);
    const activate = new FormData();
    activate.append("adminCode", ADMIN);
    await app.request(`/admin/definitions/${CAFE}/activate`, { method: "POST", body: activate });
    const before = await stored(storage);

    const next = await send(app, {
      id: CAFE,
      definition: JSON.stringify({ ...body, id: CAFE, maxCallMinutes: 11 }),
    });
    expect(next.status).toBe(303);
    const after = await stored(storage);
    expect(after).toMatchObject({ status: "active", definition: { maxCallMinutes: 11 } });
    expect(after?.accessCodeHash).toBe(before?.accessCodeHash);
    const kept = (await storage.list("definitions/")).filter((key) => key.includes("/before-"));
    expect(kept).toHaveLength(1);
    const call = await app.request(`/call?code=cafe-code-1&definition=${CAFE}`);
    expect(call.status).toBe(200);
  });

  it("replaces the candidate code when one is typed, and lets a call under way finish", async () => {
    const { app } = await harness();
    const definition = JSON.stringify(await script());
    await send(app, { id: CAFE, candidateCode: "old-code", definition });
    const activate = new FormData();
    activate.append("adminCode", ADMIN);
    await app.request(`/admin/definitions/${CAFE}/activate`, { method: "POST", body: activate });
    const start = (code: string) =>
      app.request("/api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, name: "Ada", definitionId: CAFE }),
      });
    const call = (await (await start("old-code")).json()) as { id: string; openingText: string };

    const saved = await send(app, { id: CAFE, candidateCode: "new-code", definition });
    expect(saved.status).toBe(303);
    const page = await app.request(saved.headers.get("location") ?? "", await signIn(app));
    expect(await page.text()).toContain("The old code no longer opens this call");

    expect((await start("old-code")).status).toBe(403);
    expect((await app.request(`/call?code=old-code&definition=${CAFE}`)).status).toBe(403);
    expect((await app.request(`/call?code=new-code&definition=${CAFE}`)).status).toBe(200);

    const speech = (code: string) => {
      const form = new FormData();
      form.append("session", call.id);
      form.append("code", code);
      form.append("text", call.openingText);
      return app.request("/api/speech", { method: "POST", body: form });
    };
    expect((await speech("old-code")).status).toBe(200);
    expect((await speech("wrong-code")).status).toBe(403);
  });

  it("refuses a save from a page that is older than the stored definition", async () => {
    const { app, storage } = await harness();
    const body = await script();
    await send(app, { id: CAFE, candidateCode: "c", definition: JSON.stringify(body) });
    const open = async () =>
      (await app.request(`/admin/definitions/${CAFE}?saved=constructor`, await signIn(app))).text();
    const html = await open();
    expect(html).not.toContain("function");
    const shown = /name="shown" value="([^"]+)"/.exec(html)?.[1] ?? "";
    const save = (minutes: number) =>
      send(app, {
        id: CAFE,
        shown,
        definition: JSON.stringify({ ...body, maxCallMinutes: minutes }),
      });
    expect((await save(11)).status).toBe(303);
    const late = await save(12);
    expect(late.status).toBe(409);
    expect(await late.text()).toContain("Someone changed this definition");
    expect(await stored(storage)).toMatchObject({ definition: { maxCallMinutes: 11 } });
  });

  it("shows the rehearsal, the harness switch and, without a script, what that means", async () => {
    const body = await script();
    const page = async (definition: Record<string, unknown>, harnessFor?: string) => {
      const { app } = await harness(undefined, ADMIN, harnessFor);
      await send(app, { id: CAFE, candidateCode: "c", definition: JSON.stringify(definition) });
      return (await app.request(`/admin/definitions/${CAFE}`, await signIn(app))).text();
    };
    const off = await page(body);
    expect(off.match(/<strong>Passed:/g)).toHaveLength(3);
    expect(off).toContain("Voice harness is off for this client on this server");
    expect(off).not.toContain("will not stay on your script");

    const { harness: _, ...bare } = body;
    const unscripted = await page(bare, CAFE);
    expect(unscripted).toContain("This prospect will not stay on your script");
    expect(unscripted).not.toContain("Voice harness is off");
    expect(unscripted).toContain("Activate definition");
  });

  it("refuses to activate a stored script with errors, in words, and offers no button", async () => {
    const { app, storage } = await harness();
    await send(app, { id: CAFE, candidateCode: "c", definition: JSON.stringify(await script()) });
    const loaded = await storage.getJson<{ definition: { opening: string } }>(
      `definitions/${CAFE}.json`,
    );
    if (!loaded) throw new Error("not stored");
    loaded.value.definition.opening = "Hello there. ".repeat(12);
    await storage.putJson(`definitions/${CAFE}.json`, loaded.value, loaded.generation);
    const { headers } = await signIn(app);
    const press = (accept: string) =>
      app.request(`/admin/definitions/${CAFE}/activate`, {
        method: "POST",
        headers: { ...headers, accept },
      });
    const refused = await press("text/html");
    expect(refused.status).toBe(422);
    const html = await refused.text();
    expect(html).toContain("120 characters at most");
    expect(html).not.toContain("Activate definition");
    expect((await press("application/json")).status).toBe(422);
    expect((await stored(storage))?.status).toBe("draft");
  });

  it("refuses broken JSON, a script that fails the lint, a repo id and a caller without the code", async () => {
    const { app, storage } = await harness();
    const body = await script();
    expect((await send(app, { id: CAFE, definition: "{" })).status).toBe(422);
    const coached = structuredClone(body) as { harness: { close: { agree: string } } };
    coached.harness.close.agree = "Good answer, let's do it.";
    const lint = await send(app, { id: CAFE, definition: JSON.stringify(coached) });
    expect(lint.status).toBe(422);
    expect(await lint.text()).toContain("coaches the candidate");
    expect((await send(app, { id: "demo-va", definition: JSON.stringify(body) })).status).toBe(409);
    const stranger = new FormData();
    stranger.append("id", CAFE);
    stranger.append("definition", JSON.stringify(body));
    const denied = await app.request("/admin/definitions/import", {
      method: "POST",
      body: stranger,
    });
    expect(denied.ok).toBe(false);
    expect(await storage.list("definitions/")).toEqual([]);
  });
});
