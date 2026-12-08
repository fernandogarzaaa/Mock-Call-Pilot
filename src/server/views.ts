import { html, raw } from "hono/html";
import type { ScoreCard } from "../interviewer/score.ts";
import type { CallTurn, SessionState } from "../types/index.ts";

export const DEMO_BANNER = "DEMO: placeholder content, not client-approved";

/** The only values the call page receives. It never carries a caller reply. */
export interface CallPageConfig {
  mode: "live" | "demo";
  /** Set on interview links. The page sends it back when creating the session. */
  definitionId?: string;
  title?: string;
  clientDetails: string;
  taskInstructions: string;
  noticeText: string;
  maxCallMinutes: number;
  maxCallMinutesIsDemo: boolean;
}

function banner(demo: boolean) {
  if (!demo) return "";
  return html`<div class="demo-banner" role="status">${DEMO_BANNER}</div>`;
}

function page(title: string, demo: boolean, body: unknown) {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="stylesheet" href="/static/call.css">
</head>
<body>
${banner(demo)}
${body}
</body>
</html>`;
}

export async function callShell(cfg: CallPageConfig): Promise<string> {
  // html`` would escape the JSON and break it, so it goes in raw with "<" neutralised.
  const json = JSON.stringify(cfg).replace(/</g, "\\u003c");
  const body = html`<main id="app"></main>
<script type="application/json" id="cfg">${raw(json)}</script>
<script type="module" src="/static/call.js"></script>`;
  return String(await page(cfg.title ?? "Mock call", cfg.mode === "demo", body));
}

export async function messagePage(title: string, text: string, demo: boolean): Promise<string> {
  const body = html`<main><h1>${title}</h1><p>${text}</p></main>`;
  return String(await page(title, demo, body));
}

function causeAttr(cause: string | undefined) {
  if (cause === undefined) return "";
  return html` data-cause="${cause}"`;
}

function replyBox(reply: string | undefined) {
  if (reply === undefined) return "";
  return html`<div class="approved-reply">
<strong>Approved reply (for reviewer)</strong>
<p>${reply}</p>
</div>`;
}

function turnView(turn: CallTurn) {
  let candidate = turn.candidateText;
  if (candidate === "") candidate = `[not understood: ${turn.fallbackCause ?? "empty"}]`;
  return html`<li class="turn" data-index="${String(turn.index)}"${causeAttr(turn.fallbackCause)}>
<p class="candidate"><strong>Candidate:</strong> ${candidate}</p>
<p class="prospect"><strong>Interviewer / prospect:</strong> ${turn.prospect.text}</p>
${replyBox(turn.prospect.callerReply)}
</li>`;
}

function scoreCardView(card: ScoreCard | null) {
  if (card === null) return "";
  if (card.status === "unavailable") {
    return html`<section class="scorecard">
<h2>Scorecard</h2>
<p>Scoring unavailable. ${card.unavailableReason ?? ""}</p>
</section>`;
  }
  const rows = card.competencies.map(
    (c) => html`<li>
<strong>${c.label}: ${c.level} (${String(c.score)}/10)</strong>
<p>${c.rationale}</p>
${c.evidence.map((quote) => html`<blockquote>${quote}</blockquote>`)}
</li>`,
  );
  const list = (items: string[]) =>
    items.length === 0 ? "" : html`<ul>${items.map((item) => html`<li>${item}</li>`)}</ul>`;
  return html`<section class="scorecard">
<h2>Scorecard</h2>
<p>Overall ${card.overallScore === null ? "" : String(card.overallScore)}/10. Recommendation: ${card.recommendation ?? ""}. Coverage ${String(Math.round(card.coverage * 100))}% of questions answered.</p>
<p>${card.summary}</p>
<ol>${rows}</ol>
<h3>Strengths</h3>
${list(card.strengths)}
<h3>Gaps</h3>
${list(card.gaps)}
</section>`;
}

export async function recordingPage(
  state: SessionState,
  demo: boolean,
  scoreCard: ScoreCard | null = null,
): Promise<string> {
  const turns = state.turns.map(turnView);
  // Resets src once so a page left open past the signed URL's lifetime can still play.
  const body = html`<main class="recording">
<h1>${state.interview ? "Interview recording" : "Mock call recording"}</h1>
<dl>
<dt>Candidate</dt><dd>${state.name}</dd>
<dt>Started</dt><dd>${state.startedAt}</dd>
<dt>End reason</dt><dd>${state.endReason ?? ""}</dd>
</dl>
<audio controls src="/r/${state.id}/audio"></audio>
${scoreCardView(scoreCard)}
<ol class="turns">${turns}</ol>
<script>
const audio = document.querySelector("audio");
audio.addEventListener("error", () => {
  if (audio.dataset.retried) return;
  audio.dataset.retried = "1";
  audio.src = audio.getAttribute("src").split("?")[0] + "?t=" + Date.now();
});
</script>
</main>`;
  return String(await page("Mock call recording", demo, body));
}

/** One row of the reviewer dashboard session list. */
export interface SessionSummary {
  id: string;
  name: string;
  startedAt: string;
  endedAt?: string;
  definitionId?: string;
  mode: string;
  overallScore: number | null;
  recommendation: string | null;
  hasAudio: boolean;
}

export interface DefinitionSummary {
  id: string;
  clientName: string;
  role: string;
  mode: string;
  status: string;
  source: "repo" | "storage";
}

function adminPage(title: string, demo: boolean, body: unknown) {
  return page(title, demo, html`<main class="admin">${body}</main>`);
}

function sessionRows(sessions: SessionSummary[]) {
  if (sessions.length === 0) return html`<p>No sessions yet.</p>`;
  return html`<table>
<thead><tr><th>Candidate</th><th>Date</th><th>Definition</th><th>Mode</th><th>Score</th><th>Review</th></tr></thead>
<tbody>
${sessions.map(
  (s) => html`<tr>
<td>${s.name}</td>
<td>${s.startedAt.slice(0, 16).replace("T", " ")}</td>
<td>${s.definitionId ?? "mock-call pilot"}</td>
<td>${s.mode}</td>
<td>${s.overallScore === null ? "unscored" : `${String(s.overallScore)}/10 ${s.recommendation ?? ""}`}</td>
<td>${s.hasAudio ? html`<a href="/r/${s.id}">recording and scorecard</a>` : "in progress"}</td>
</tr>`,
)}
</tbody>
</table>`;
}

export async function adminDashboardPage(
  demo: boolean,
  adminCode: string,
  definitions: DefinitionSummary[],
  broken: { id: string; problems: string[] }[],
  sessions: SessionSummary[],
): Promise<string> {
  const body = html`<h1>Agency dashboard</h1>
<p><a href="/admin/new?code=${adminCode}">Ingest a new client</a></p>
<h2>Definitions</h2>
<table>
<thead><tr><th>Id</th><th>Client</th><th>Role</th><th>Mode</th><th>Status</th><th>Source</th></tr></thead>
<tbody>
${definitions.map(
  (d) => html`<tr>
<td><a href="/admin/definitions/${d.id}?code=${adminCode}">${d.id}</a></td>
<td>${d.clientName}</td><td>${d.role}</td><td>${d.mode}</td><td>${d.status}</td><td>${d.source}</td>
</tr>`,
)}
</tbody>
</table>
${broken.map(
  (b) => html`<div class="problems"><strong>${b.id} is stored but invalid:</strong>
<ul>${b.problems.map((p) => html`<li>${p}</li>`)}</ul></div>`,
)}
<h2>Recent sessions</h2>
${sessionRows(sessions)}`;
  return String(await adminPage("Agency dashboard", demo, body));
}

export async function adminNewPage(
  demo: boolean,
  adminCode: string,
  problems: string[] = [],
): Promise<string> {
  const body = html`<h1>Ingest a client</h1>
<p>Paste the client material. The platform generates a draft definition; nothing is
candidate-facing until you review and activate it.</p>
${problems.length === 0 ? "" : html`<div class="problems"><strong>Generation was rejected. Nothing was stored.</strong><ul>${problems.map((p) => html`<li>${p}</li>`)}</ul></div>`}
<form method="post" action="/admin/definitions">
<input type="hidden" name="adminCode" value="${adminCode}">
<label for="clientSlug">Client slug</label>
<input id="clientSlug" name="clientSlug" required pattern="[a-z0-9]+(-[a-z0-9]+)*" placeholder="acme">
<label for="clientName">Client name</label>
<input id="clientName" name="clientName" required placeholder="Acme Inc">
<label for="role">Role</label>
<input id="role" name="role" required placeholder="Virtual Assistant">
<label for="mode">Mode</label>
<select id="mode" name="mode">
<option value="interviewer">AI interviewer</option>
<option value="mock-call">Mock call (AI prospect)</option>
</select>
<label for="candidateCode">Candidate access code (blank generates one)</label>
<input id="candidateCode" name="candidateCode" autocomplete="off">
<label for="material">Client material: job description, brief, existing questions, candidate texts</label>
<textarea id="material" name="material" rows="16" required></textarea>
<button type="submit">Generate draft definition</button>
</form>`;
  return String(await adminPage("Ingest a client", demo, body));
}

export async function adminDefinitionPage(
  demo: boolean,
  adminCode: string,
  summary: DefinitionSummary,
  definitionJson: string,
  candidateLink: string | null,
  sessions: SessionSummary[],
  notice?: string,
): Promise<string> {
  const toggle =
    summary.source === "storage"
      ? html`<form method="post" action="/admin/definitions/${summary.id}/${summary.status === "active" ? "deactivate" : "activate"}">
<input type="hidden" name="adminCode" value="${adminCode}">
<button type="submit">${summary.status === "active" ? "Deactivate" : "Activate"} definition</button>
</form>`
      : html`<p>Repo definition. It is always active and uses the shared access code.</p>`;
  const body = html`<h1>${summary.id}</h1>
<p><a href="/admin?code=${adminCode}">Back to dashboard</a></p>
${notice ? html`<p role="status">${notice}</p>` : ""}
<dl>
<dt>Client</dt><dd>${summary.clientName}</dd>
<dt>Role</dt><dd>${summary.role}</dd>
<dt>Mode</dt><dd>${summary.mode}</dd>
<dt>Status</dt><dd>${summary.status}</dd>
<dt>Candidate link</dt><dd>${candidateLink ?? "Activate the definition, then send the link with its candidate code."}</dd>
</dl>
${toggle}
<h2>Sessions</h2>
${sessionRows(sessions)}
<h2>Definition</h2>
<pre>${definitionJson}</pre>`;
  return String(await adminPage(summary.id, demo, body));
}

export async function adminIngestedPage(
  demo: boolean,
  adminCode: string,
  id: string,
  candidateCode: string,
): Promise<string> {
  const body = html`<h1>Draft created: ${id}</h1>
<p>The definition is stored as a draft. Review it, then activate it before sending
candidates the link.</p>
<p>Candidate access code, shown once: <strong>${candidateCode}</strong></p>
<p><a href="/admin/definitions/${id}?code=${adminCode}">Review the draft</a></p>`;
  return String(await adminPage("Draft created", demo, body));
}
