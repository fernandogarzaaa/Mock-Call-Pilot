import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CODE = "acceptance-code";
const ADMIN = "acceptance-admin";
const LINES = [
  "Hi, my name is Ada from Can-Am telematics, is this John?",
  "I'm calling about the lawsuit risk for your drivers",
  "It protects you when a crash is blamed on your trucks",
  "How many trucks do you have",
  "GPS only shows location, ours records the road so you can prove what happened",
  "Can we schedule a twenty minute assessment meeting",
  "Sure, I can send it by email, and the meeting shows you what it covers for you",
  "I understand, twenty minutes lets you think it over with the facts. Can we book a meeting",
  "Can we book Thursday December 3 at 10am",
];

const checks = [];
function check(name, ok, detail = "") {
  checks.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
}

const dir = mkdtempSync(join(tmpdir(), "mock-call-acceptance-"));
const server = spawn(process.execPath, ["src/server/main.ts"], {
  cwd: ROOT,
  env: {
    PATH: process.env.PATH,
    MODE: "demo",
    STORAGE: "fs",
    STORAGE_DIR: dir,
    STT: "fake",
    PICKER: "fake",
    TTS: "fake",
    PORT: "0",
    ACCESS_CODE: CODE,
    ADMIN_CODE: ADMIN,
    REVIEWER_GRANT_SECRET: "acceptance-only",
    REQUIRE_RECORDING_AUTH: "1",
    VOICE_HARNESS_DEFINITIONS: "pilot",
  },
  stdio: ["ignore", "pipe", "inherit"],
});
const port = await new Promise((resolve, reject) => {
  server.stdout.on("data", (chunk) => {
    const match = /listening on (\d+)/.exec(String(chunk));
    if (match) resolve(match[1]);
  });
  server.once("exit", (code) => reject(new Error(`server exited with ${code}`)));
});
const base = `http://127.0.0.1:${port}`;
const read = async (response) => ({
  status: response.status,
  body: await response.json().catch(() => null),
});
const post = (path, body) =>
  fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then(read);
const recording = (size, fill) => {
  const bytes = new Uint8Array(size).fill(fill);
  bytes.set([0x1a, 0x45, 0xdf, 0xa3]);
  return bytes;
};
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function run() {
  check("health", (await fetch(`${base}/healthz`)).status === 200);
  check("ready", (await fetch(`${base}/readyz`)).status === 200);
  const page = await (await fetch(`${base}/call?code=${CODE}`)).text();
  check("call page has the voice harness on", page.includes('"voiceHarness":true'));

  const session = await post("/api/sessions", { code: CODE, name: "Acceptance Candidate" });
  check("final call starts", session.status === 201);
  const id = session.body.id;
  const manifest = [
    {
      turnIndex: 0,
      speaker: "prospect",
      text: session.body.openingText,
      startMs: 0,
      endMs: 900,
    },
  ];
  let turn = null;
  for (const [i, line] of LINES.entries()) {
    const index = i + 1;
    const form = new FormData();
    form.append("audio", new Blob([line], { type: "audio/webm" }), "turn.webm");
    form.append("mime", "audio/webm");
    form.append("turnIndex", String(index));
    form.append("clientMs", String(index * 5000));
    turn = await fetch(`${base}/api/s/${id}/turn`, { method: "POST", body: form }).then(read);
    const at = index * 5000;
    manifest.push(
      { turnIndex: index, speaker: "candidate", text: "", startMs: at, endMs: at + 2000 },
      {
        turnIndex: index,
        speaker: "prospect",
        text: turn.body?.text ?? "",
        startMs: at + 2650,
        endMs: at + 4500,
        latency: { speechEndToFirstAudioMs: 650 },
      },
    );
    if (turn.body?.ended) break;
  }
  check("the call books on the last line", turn.body?.endReason === "booked", turn.body?.text);

  const tracks = { [id]: recording(600_000, 7), [`${id}.prospect`]: recording(20_000, 9) };
  for (const [uploadId, bytes] of Object.entries(tracks)) {
    const size = 256 * 1024;
    const total = Math.ceil(bytes.length / size);
    for (let i = 0; i < total; i++) {
      const part = bytes.slice(i * size, (i + 1) * size);
      await fetch(`${base}/api/uploads/${uploadId}/chunks/${i}`, {
        method: "POST",
        headers: {
          "x-access-code": CODE,
          "x-total-chunks": String(total),
          "x-chunk-sha256": sha(part),
        },
        body: part,
      });
    }
  }
  const spoken = manifest.filter((entry) => entry.speaker === "prospect");
  const form = new FormData();
  form.append("mime", "audio/webm");
  form.append("chunked", "true");
  form.append("reason", "candidate_ended");
  form.append("manifest", JSON.stringify(manifest));
  const voice = spoken.map(({ turnIndex }) => ({
    turnIndex,
    status: "played",
    chunks: 1,
    fetchMs: 100,
    playMs: 1850,
  }));
  form.append("voice", JSON.stringify(voice));
  const end = await fetch(`${base}/api/s/${id}/end`, { method: "POST", body: form }).then(read);
  check(
    "recording receipt",
    end.body?.receipt === "verified",
    (end.body?.incompleteReasons ?? []).join(", ") || end.body?.receipt,
  );

  check(
    "one final per name",
    (await post("/api/sessions", { code: CODE, name: "acceptance  candidate" })).status === 409,
  );
  check("audio is closed to strangers", (await fetch(`${base}/r/${id}/audio`)).status === 403);
  const login = await fetch(`${base}/admin/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ adminCode: ADMIN }),
  });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  const headers = { cookie };
  const audio = await fetch(`${base}/r/${id}/audio`, { headers });
  const heard = new Uint8Array(await audio.arrayBuffer());
  check("a signed-in reviewer gets the exact recording", sha(heard) === sha(tracks[id]));
  const transcript = await (await fetch(`${base}/r/${id}/transcript.json`, { headers })).json();
  check("final counted as complete", transcript.harnessComplete === true);
  check("confirmed by a transcribed line", transcript.confirmedTurnIndex === LINES.length);
  check("wait measured per line", transcript.harnessMetrics?.latencyP50Ms === 650);

  const names = Array.from({ length: 5 }, (_, i) => ({ code: CODE, name: `Concurrent ${i}` }));
  const together = await Promise.all(names.map((body) => post("/api/sessions", body)));
  check(
    "five calls at once",
    new Set(together.map((entry) => entry.body?.id)).size === 5 &&
      together.every((entry) => entry.status === 201),
  );
}

try {
  await run();
} finally {
  server.removeAllListeners("exit");
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
const failed = checks.filter((ok) => !ok).length;
console.log(failed === 0 ? `ACCEPTANCE_OK ${checks.length} checks` : `ACCEPTANCE_FAIL ${failed}`);
process.exit(failed === 0 ? 0 : 1);
