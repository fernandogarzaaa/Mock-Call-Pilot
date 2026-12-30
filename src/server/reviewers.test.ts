import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Reviewer } from "../config/reviewers.ts";
import { parseDefinition } from "../interviewer/definition.ts";
import { FakePicker } from "../picker/fake.ts";
import { fixtureScript } from "../script/fixture.ts";
import { FsStorage } from "../storage/fs.ts";
import { FakeTranscriber } from "../stt/fake.ts";
import { FakeSynthesizer } from "../tts/fake.ts";
import type { SessionState } from "../types/index.ts";
import { buildApp } from "./app.ts";

const ADMIN = "made-up-admin-code";
const ADA: Reviewer = { name: "Ada", code: "ada-made-up-code-1" };
const BEN: Reviewer = { name: "Ben", code: "ben-made-up-code-2" };
const CALL = "finished-call-00000001";
const LEFT = "left-early-call-000002";
const DAY = 86_400_000;
const REVIEWER_ROUTES = ["GET /admin", "POST /admin/sessions/:id/grant"];
const SIGN_IN_ROUTES = ["POST /admin/login", "POST /admin/logout"];

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function call(id: string, name: string, finished: boolean): SessionState {
  return {
    id,
    name,
    stage: "d4_schedule",
    usedObjections: [],
    startedAt: "2026-12-01T01:00:00.000Z",
    turns: [
      { index: 0, clientMs: 0, candidateText: "", prospect: { lineId: "open", text: "Hello?" } },
      {
        index: 1,
        clientMs: 1000,
        candidateText: "Hi, this is about your gutters.",
        prospect: { lineId: null, text: "Go on." },
      },
    ],
    ...(finished
      ? {
          endedAt: "2026-12-01T01:04:00.000Z",
          endReason: "booked" as const,
          audio: { key: `sessions/${id}/call.webm`, mime: "audio/webm" },
        }
      : {}),
  };
}

async function files(dir: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile()) found[path] = await readFile(path, "base64");
  }
  return found;
}

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), "reviewers-"));
  dirs.push(dir);
  const clock = { now: Date.parse("2026-12-02T00:00:00Z") };
  const storage = new FsStorage(dir, "test-secret");
  const demo = parseDefinition(
    "demo-va",
    JSON.parse(
      await readFile(new URL("../../config/definitions/demo-va.json", import.meta.url), "utf8"),
    ),
  );
  for (const state of [call(CALL, "Cam Example", true), call(LEFT, "Dee Example", false)]) {
    await storage.putJson(`sessions/${state.id}/state.json`, state, "0");
  }
  await storage.putJson(
    `sessions/${CALL}/transcript.json`,
    { id: CALL, name: "Cam Example", turns: [] },
    "0",
  );
  await storage.put(`sessions/${CALL}/call.webm`, new Uint8Array([1, 2, 3]), "audio/webm");
  const override = {
    recommendation: "hold",
    note: "Private reason.",
    by: "Boss",
    at: "2026-12-01T02:00:00.000Z",
  };
  await storage.putJson(
    `sessions/${CALL}/scorecard.json`,
    {
      status: "scored",
      definitionId: "pilot",
      overallScore: 8,
      recommendation: "advance",
      competencies: [],
      strengths: ["Clear opening"],
      gaps: [],
      coverage: 1,
      summary: "A good call.",
      humanOverride: override,
      overrideHistory: [override],
    },
    "0",
  );
  const serve = (reviewers?: Reviewer[], problems: string[] = []) =>
    buildApp({
      config: {
        mode: "live",
        script: fixtureScript,
        maxCallMinutes: 30,
        maxCallMinutesIsDemo: false,
        noticeText: "NOTICE",
        clientDetails: "CLIENT",
        taskInstructions: "TASK",
        accessCode: "open-sesame",
      },
      storage,
      transcriber: new FakeTranscriber(),
      synthesizer: new FakeSynthesizer(),
      picker: new FakePicker(fixtureScript),
      speechSecret: "test-speech-secret",
      definitions: new Map([[demo.id, demo]]),
      now: () => new Date(clock.now),
      adminCode: ADMIN,
      reviewerSecret: "grant-secret",
      reviewers: reviewers && { reviewers, problems },
    });
  const audit = async () =>
    (
      await storage.getJson<{ entries: { actor: string; action: string; detail?: string }[] }>(
        "reliability/audit.json",
      )
    )?.value.entries ?? [];
  return { dir, clock, serve, audit };
}
type App = ReturnType<Awaited<ReturnType<typeof harness>>["serve"]>;

const post = (
  app: App,
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  });
const open = async (app: App, path: string, cookie = "") => {
  const res = await app.request(path, { headers: { cookie } });
  return { status: res.status, text: await res.text() };
};
async function signIn(app: App, code: string, next = "") {
  const res = await post(app, "/admin/login", { adminCode: code, next });
  expect(res.status).toBe(303);
  const header = res.headers.get("set-cookie") ?? "";
  return { cookie: header.split(";")[0] ?? "", header, to: res.headers.get("location") };
}

describe("the reviewer sign-in", () => {
  it("changes nothing until somebody is on the list", async () => {
    const { serve } = await harness();
    const app = serve();
    expect((await post(app, "/admin/login", { adminCode: ADA.code })).status).toBe(403);
    expect((await open(app, "/admin")).text).toContain("Admin code");
    const plain = await open(app, `/r/${CALL}`);
    expect(plain.text).toContain("Recording received");
    expect(plain.text).not.toContain("/admin");
  });

  it("opens a candidate's plain link, asking for the code only the first time", async () => {
    const { serve } = await harness();
    const app = serve([ADA, BEN]);
    const first = await open(app, `/r/${CALL}`);
    expect(first.text).toContain("Recording received");
    expect(first.text).not.toContain("Cam Example");
    expect(first.text).toContain(`href="/admin?next=/r/${CALL}"`);
    const form = await open(app, `/admin?next=/r/${CALL}`);
    expect(form.text).toContain(`name="next" value="/r/${CALL}"`);

    const { cookie, to, header } = await signIn(app, ADA.code, `/r/${CALL}`);
    expect(to).toBe(`/r/${CALL}`);
    expect(header).toMatch(/HttpOnly; SameSite=Lax/);
    expect(header).not.toContain(ADA.code);
    for (const path of [`/r/${CALL}`, `/r/${CALL}?reviewer=stale.link`]) {
      const page = await open(app, path, cookie);
      expect(page.status).toBe(200);
      expect(page.text).toContain("Cam Example");
      expect(page.text).toContain("A good call.");
      expect(page.text).toContain("Hi, this is about your gutters.");
    }
    expect((await open(app, `/r/${CALL}/transcript.json`, cookie)).status).toBe(200);
    expect((await open(app, `/r/${CALL}/audio`, cookie)).status).toBe(302);
  });

  it("never sends anyone off the site after signing in", async () => {
    const { serve } = await harness();
    const app = serve([ADA]);
    for (const next of [
      "https://evil.example",
      "//evil.example",
      "/r/../admin/new",
      "/admin/new",
    ]) {
      expect((await signIn(app, ADA.code, next)).to).toBe("/admin");
      expect((await open(app, `/admin?next=${encodeURIComponent(next)}`)).text).not.toContain(
        'name="next"',
      );
    }
  });

  it("lists every call and leaves out the clients and the admin buttons", async () => {
    const { serve } = await harness();
    const app = serve([ADA]);
    const { cookie } = await signIn(app, ADA.code);
    const list = await open(app, "/admin", cookie);
    expect(list.status).toBe(200);
    expect(list.text).toContain("Signed in as Ada");
    expect(list.text).toContain(`href="/r/${CALL}"`);
    expect(list.text).toContain(`href="/r/${LEFT}"`);
    expect(list.text).not.toMatch(/admin\/new|admin\/definitions|demo-va|Boss/);

    const page = await open(app, `/r/${CALL}`, cookie);
    expect(page.text).toContain(`/admin/sessions/${CALL}/grant`);
    expect(page.text).not.toMatch(/\/(override|retake|score)"/);
    expect(page.text).not.toContain("Private reason.");
    expect((await open(app, `/r/${CALL}/scorecard.json`, cookie)).text).not.toContain(
      "Private reason.",
    );
    const left = await open(app, `/r/${LEFT}`, cookie);
    expect(left.text).toContain("Unfinished call");
    expect(left.text).not.toContain("/grant");
  });

  it("refuses every other admin address, sent directly, and changes nothing", async () => {
    const { serve, dir } = await harness();
    const app = serve([ADA]);
    const { cookie } = await signIn(app, ADA.code);
    const routes = [
      ...new Set(
        app.routes
          .filter(({ method, path }) => method !== "ALL" && path.startsWith("/admin"))
          .map(({ method, path }) => `${method} ${path}`),
      ),
    ];
    expect(routes).toEqual(expect.arrayContaining([...REVIEWER_ROUTES, ...SIGN_IN_ROUTES]));
    const closed = routes.filter(
      (route) => !REVIEWER_ROUTES.includes(route) && !SIGN_IN_ROUTES.includes(route),
    );
    expect(closed.length).toBeGreaterThanOrEqual(12);
    const before = await files(dir);
    const fields = {
      by: "Ada",
      note: "x",
      recommendation: "advance",
      id: "demo-new",
      definition: "{}",
      clientSlug: "x",
      clientName: "x",
      role: "x",
      mode: "mock-call",
      material: "x",
    };
    for (const route of closed) {
      const [method = "", path = ""] = route.split(" ");
      const url = path.replace(":id", path.includes("definitions") ? "demo-va" : CALL);
      const tries =
        method === "GET"
          ? [app.request(url, { headers: { cookie } })]
          : [
              post(app, url, fields, { cookie }),
              post(app, url, { ...fields, adminCode: ADA.code }),
              post(app, url, { ...fields, adminCode: ADA.code }, { cookie }),
            ];
      for (const res of await Promise.all(tries)) {
        expect(res.status, route).toBe(403);
        expect(await res.text(), route).toContain("Ask an admin for anything else");
      }
    }
    expect(await files(dir)).toEqual(before);
  });

  it("makes a client link that shows one call and nothing else", async () => {
    const { serve, audit } = await harness();
    const app = serve([ADA]);
    const { cookie } = await signIn(app, ADA.code);
    const made = await post(
      app,
      `/admin/sessions/${CALL}/grant`,
      { by: "admin", days: "90" },
      { cookie },
    );
    const { url, days } = (await made.json()) as { url: string; days: number };
    expect(days).toBe(30);
    const link = new URL(url);
    const landed = await app.request(link.pathname + link.search);
    const guest = (landed.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const seen = await open(app, link.pathname, guest);
    expect(seen.text).toContain("Cam Example");
    expect(seen.text).not.toMatch(/<form|Private reason|A good call|8\/10|advance|hold/);
    expect((await open(app, "/admin", guest)).status).toBe(403);
    expect(await audit()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actor: "Ada (reviewer sign-in)",
          action: "grant",
          detail: "admin, 30 days",
        }),
        expect.objectContaining({ actor: "admin (review link)", action: "read" }),
      ]),
    );
  });

  it("removes one person at once and leaves the other signed in", async () => {
    const { serve } = await harness();
    const both = serve([ADA, BEN]);
    const ada = await signIn(both, ADA.code);
    const ben = await signIn(both, BEN.code);
    const without = serve([BEN]);
    expect((await open(without, "/admin", ada.cookie)).status).toBe(403);
    expect((await open(without, `/r/${CALL}`, ada.cookie)).text).toContain("Recording received");
    expect((await open(without, `/r/${CALL}/audio`, ada.cookie)).status).toBe(403);
    expect((await post(without, "/admin/login", { adminCode: ADA.code })).status).toBe(403);
    expect((await open(without, `/r/${CALL}`, ben.cookie)).text).toContain("Cam Example");

    const recoded = serve([{ ...ADA, code: "ada-second-code-33" }, BEN]);
    expect((await open(recoded, "/admin", ada.cookie)).status).toBe(403);
    expect((await open(recoded, "/admin", ben.cookie)).status).toBe(200);
  });

  it("refuses a cookie with somebody else's name, a later date or an expired one", async () => {
    const { serve, clock } = await harness();
    const app = serve([ADA, BEN]);
    const { cookie } = await signIn(app, ADA.code);
    const [expires = "", , signature = ""] = (cookie.split("=")[1] ?? "").split(".");
    const forged = (value: string) => open(app, "/admin", `admin_session=${value}`);
    const named = (name: string) => Buffer.from(name).toString("base64url");
    expect((await forged(`${expires}.${named("Ben")}.${signature}`)).status).toBe(403);
    expect((await forged(`${Number(expires) + 60}.${named("Ada")}.${signature}`)).status).toBe(403);
    expect((await forged(`${expires}.${signature}`)).status).toBe(403);
    clock.now += 6 * DAY;
    expect((await open(app, "/admin", cookie)).status).toBe(200);
    clock.now += DAY;
    expect((await open(app, "/admin", cookie)).status).toBe(403);
  });

  it("keeps the lockout and refuses a request from another site", async () => {
    const { serve } = await harness();
    const app = serve([ADA]);
    const { cookie } = await signIn(app, ADA.code);
    const elsewhere = { cookie, origin: "https://evil.example" };
    const crossed = await post(app, `/admin/sessions/${CALL}/grant`, { by: "X" }, elsewhere);
    expect(crossed.status).toBe(403);

    const from = { "x-forwarded-for": "203.0.113.9" };
    for (let i = 0; i < 15; i++) {
      expect((await post(app, "/admin/login", { adminCode: `guess-${i}` }, from)).status).toBe(403);
    }
    expect((await post(app, "/admin/login", { adminCode: ADA.code }, from)).status).toBe(429);
    const signedIn = await app.request("/admin", { headers: { cookie, ...from } });
    expect(signedIn.status).toBe(200);
  });

  it("signs out, and an admin code still opens the full dashboard", async () => {
    const { serve } = await harness();
    const app = serve([ADA], ["Reviewer 2 on the list needs a longer code."]);
    const { cookie } = await signIn(app, ADA.code);
    const out = await post(app, "/admin/logout", {}, { cookie });
    expect(out.headers.get("set-cookie")).toMatch(/^admin_session=; .*Max-Age=0/);
    const admin = await signIn(app, ADMIN);
    const dashboard = await open(app, "/admin", admin.cookie);
    expect(dashboard.text).toContain("demo-va");
    expect(dashboard.text).toContain("make review links: Ada.");
    expect(dashboard.text).toContain("Reviewer 2 on the list needs a longer code.");
    expect(dashboard.text).not.toContain(ADA.code);
    expect((await open(app, `/r/${CALL}`, admin.cookie)).text).toContain("Private reason.");
  });
});
