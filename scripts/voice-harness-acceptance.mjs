// Fake HTTP acceptance proof. Starts no vendor calls. Run against a demo server:
// MODE=demo STORAGE=fs STT=fake PICKER=fake TTS=fake VOICE_HARNESS_DEFINITIONS=pilot PORT=18082 node src/server/main.ts
// node scripts/voice-harness-acceptance.mjs http://127.0.0.1:18082
const base = process.argv[2] ?? "http://127.0.0.1:18082";
const checks = [];
function check(name, ok, detail = "") {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`);
}
async function json(path, body) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function form(path, fields, fileField, fileName, data) {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) fd.append(key, value);
  if (fileField) fd.append(fileField, new Blob([data]), fileName);
  const res = await fetch(base + path, { method: "POST", body: fd });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const health = await fetch(`${base}/healthz`);
check("health", health.status === 200);
const page = await (await fetch(`${base}/call?code=demo`)).text();
check("harness flag on page", page.includes('"voiceHarness":true'));
const practice = await json("/api/practice", { code: "demo" });
check(
  "practice opening greeting only",
  practice.body?.openingText === "Hello?",
  practice.body?.openingText,
);
const session = await json("/api/sessions", { code: "demo", name: "Acceptance Candidate" });
check("final session", session.status === 201 && Boolean(session.body?.id));
const id = session.body.id;
const turn = await form(
  `/api/s/${id}/turn`,
  { turnIndex: "1", clientMs: "5000", mime: "text/plain" },
  "audio",
  "turn.txt",
  "hello candidate line",
);
check(
  "turn sentences pipelined",
  Array.isArray(turn.body?.sentences),
  JSON.stringify(turn.body?.sentences),
);
const manifest = JSON.stringify([
  {
    turnIndex: 1,
    speaker: "candidate",
    text: "Confirmed, invite coming.",
    startMs: 7200,
    endMs: 9000,
  },
  {
    turnIndex: 1,
    speaker: "prospect",
    text: "Final confirmation.",
    startMs: 5200,
    endMs: 7000,
    latency: { speechEndToFirstAudioMs: 650 },
  },
]);
const voice = JSON.stringify([
  { turnIndex: 1, status: "played", chunks: 1, fetchMs: 100, playMs: 900 },
]);
const fd = new FormData();
fd.append(
  "audio",
  new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...new Array(2048).fill(7)])], {
    type: "audio/webm",
  }),
  "call.webm",
);
fd.append(
  "prospectAudio",
  new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...new Array(2048).fill(9)])], {
    type: "audio/webm",
  }),
  "prospect.webm",
);
fd.append("mime", "audio/webm");
fd.append("reason", "candidate_ended");
fd.append("voice", voice);
fd.append("manifest", manifest);
fd.append("candidateConfirmed", "true");
const end = await fetch(`${base}/api/s/${id}/end`, { method: "POST", body: fd });
check("final end with dual track upload", end.status === 200);
const transcript = await (await fetch(`${base}/r/${id}/transcript.json`)).json();
check("completion gate", transcript.harnessComplete === true);
check("manifest stored", Array.isArray(transcript.manifest) && transcript.manifest.length === 2);
check(
  "cost estimated nonzero",
  (transcript.harnessMetrics?.estimatedCostUsd ?? 0) > 0,
  String(transcript.harnessMetrics?.estimatedCostUsd),
);
check("latency measured field", transcript.harnessMetrics?.latencyP50Ms === 650);
const concurrent = await Promise.all(
  Array.from({ length: 5 }, (_, i) =>
    json("/api/sessions", { code: "demo", name: `Concurrent ${i}` }),
  ),
);
check(
  "concurrent sessions",
  concurrent.every((entry) => entry.status === 201),
);
const failed = checks.filter((entry) => !entry.ok);
console.log(failed.length === 0 ? "ACCEPTANCE_OK" : `ACCEPTANCE_FAIL ${failed.length}`);
process.exit(failed.length === 0 ? 0 : 1);
