# Agency interviewer platform

The mock-call pilot grows into an agency platform. Each client gets its own custom AI
interviewer or mock call, defined as data, run on the same voice loop, recording and
review machinery the pilot already proved. This doc records the architecture, the
decisions (continuing the D-series from docs/designs/mock-call-pilot.md), what phase 1
ships, and what phase 2 added.

Approved by Inan, 2026-12-09: agency project, not client-specific; ingest client data to
generate definitions; copy from Aural, DeepInterview and AutoView with attribution
(THIRD_PARTY_NOTICES.md).

## Overview

Two modes share one session, recording and review path:

- **Interviewer mode.** The AI asks a fixed set of scripted questions in order, spends a
  hard follow-up budget per question, and after the call scores the transcript against
  an anchored rubric. The reviewer gets the recording, transcript and a ScoreCard with
  evidence quotes.
- **Mock-call mode.** The existing prospect roleplay (John), unchanged, and any client
  scenario as a definition: the AI plays that client's prospect, questions are the
  beats and objections, and the rubric scores the candidate's handling.

A client workspace is one definition. Repo definitions live under
`config/definitions/` (demo only). Client definitions are generated from ingested
material, stored in storage, reviewed as drafts, and activated explicitly. Candidates
open `/call?code=<candidate code>&definition=<id>`.

## Decisions

*   **D12, definitions are versioned JSON files, one per client (2026-12-09).** The repo
    already speaks JSON config with zod validation (config/pilot.json, config/script.json),
    so definitions do too. The shape follows DeepInterview's PlannedQuestion and
    RubricItem: questions carry seeded probes, a follow-up budget and the competencies
    they evidence; competencies carry weights summing to 1 and four anchored levels
    (poor, mixed, good, excellent) written Google re:Work style, each anchor describing
    observable behaviour. Validation is cross-field and total: unknown competency,
    uncovered competency, duplicate ids, probes with zero budget, and weights off 1 all
    stop startup with every problem listed, same as the pilot config. A definition file
    that is present but invalid never silently unpublishes a client.

*   **D13, prep/live/post, with the definition as the precomputed plan (2026-12-09).**
    After DeepInterview. Prep is the definition itself: questions, probes, budgets and
    rubric are fixed before the call, so every candidate for a role faces the same
    interview. Live is a lean engine (src/interviewer/engine.ts) that owns state
    transitions and enforces the follow-up budget in code; the model only proposes the
    next line. Post is scoring against the rubric, stored beside the recording. Heavy
    reasoning never sits inside the live loop.

*   **D14, the interviewer prompt is Aural's design, the budget is code (2026-12-09).**
    Scripted questions in order, one question at a time, acknowledge then probe, hard
    follow-up budget per question. Aural signals transitions with a text marker; here
    the model answers JSON with an explicit action (follow_up, next_question, close),
    and the engine overrules a follow_up past budget by asking the next scripted
    question. Prompt discipline plus code enforcement, so fairness does not depend on
    the model obeying.

*   **D15, levels are the model's, numbers are code's (2026-12-09).** The scorer picks
    one anchored level per competency and quotes evidence. The numeric score is derived
    from the level in code (poor 2, mixed 5, good 8, excellent 10), the overall is the
    weighted mean, and the recommendation band is a code threshold. Evidence quotes are
    kept only when verbatim in the transcript, so a hallucinated quote cannot reach a
    reviewer. Coverage (answered over scripted, capped at 1) rides along so a short
    interview is not read as a weak one.

*   **D16, no key, still an interview (2026-12-09).** Without ANTHROPIC_API_KEY the
    deterministic interviewer spends budgets on the seeded probes in order, and the
    scorecard stores itself as unavailable with the reason. Demo mode needs no key, a
    missing key never breaks a call, and scoring failure never blocks the recording
    link. This mirrors the pilot's fake adapters.

*   **D17, client data never enters this repo (2026-12-09).** The repo is public. It
    holds code, templates and the demo definition only. Real client definitions,
    ingested documents, recordings, transcripts and scorecards are data: definitions
    move to storage in phase 2, sessions already live in R2. The demo definition is
    placeholder content and says so in its candidate texts.

*   **D18, synthetic candidates gate scoring trust (2026-12-09).** After AutoView's
    EVALUATION.md: strong, mid and weak personas, plus adversarial styles (copy-paste
    textbook answers, off-topic, perfunctory), must separate into different bands before
    a client's scoring is trusted on real candidates, and fairness perturbations (name,
    age, school) must not move the score for identical answers. Phase 1 ships the
    separation test with a stubbed model, which proves the pipeline arithmetic. The live
    harness against the real scorer is a phase 2 gate before any client goes live.

*   **D19, stored definitions are drafts until a human activates them (2026-12-09).**
    Ingestion generates a definition from pasted client material after Aural's generator
    design, then stores it in storage under `definitions/<id>.json` with status draft,
    the source material, and a SHA-256 hash of its candidate code (D17: client data
    never enters the repo). Identity fields (id, client, role, mode, version, demo
    false) are set in code, not by the model. The generated body passes the identical
    phase 1 validation; invalid output is rejected whole with every problem shown,
    never silently repaired into a live definition. A draft has no working candidate
    link. Activation is an explicit admin action; deactivation kills the link at once
    and keeps sessions readable. Loading merges repo definitions under activated stored
    ones, stored wins on an id clash, cached 30 seconds and invalidated on admin
    writes. A stored record that fails validation is listed on the dashboard with its
    problems, never hidden and never served.

*   **D20, per-definition candidate codes, one admin code (2026-12-09).** A stored
    definition answers only to its own candidate code, compared in constant time
    against the stored hash. The shared ACCESS_CODE keeps opening the original
    mock-call link and repo definitions, and never opens a stored client definition.
    Speech accepts the shared code or any active stored definition's code, because the
    page only knows the code in its link. ADMIN_CODE (sync false in render.yaml) gates
    ingestion, activation and the dashboard; unset means admin routes answer 503 and
    the candidate surface runs alone. Codes travel in links and form fields, matching
    the pilot's existing access model; this is link secrecy, not account auth.

*   **D21, the dashboard is server-rendered pages, no new framework (2026-12-09).**
    `/admin` lists definitions with draft/active state and recent sessions;
    `/admin/new` is the ingestion form; `/admin/definitions/<id>` shows the definition,
    its sessions with ScoreCard summary, and the activate/deactivate action. Sessions
    are listed from storage keys, newest first, capped at 200 state reads. That is
    honest at pilot scale on the free tier and names its ceiling: past a few hundred
    sessions the list wants an index, which is a later decision, not a silent slowdown.

*   **D22, the synthetic harness is a runnable gate, stubbed runs say so (2026-12-09).**
    `npm run eval:synthetic -- <definitionId>` runs the strong, mid and weak transcripts
    in `config/synthetic/<id>.json` through the scoring pipeline. Pass means bands
    separate in order (advance, hold, pass) with at least 1.5 points between
    neighbouring personas, exit code 0 only on pass. With ANTHROPIC_API_KEY it calls
    the real scorer; without one a deterministic stub scorer grades answer substance
    and the report labels itself stubbed. A stubbed pass proves pipeline arithmetic and
    transcript spread, never model judgement. The real run remains the go-live gate per
    definition (D18), and adversarial personas plus fairness perturbations beyond the
    shipped name-invariance test are still owed before scoring decisions on real
    candidates.

*   **D23, practice follows the definition (2026-12-09).** Practice on a definition link
    runs that definition's interview or mock call, validated against its code, storing
    nothing. Practice state carries the interview progress and is revalidated on every
    turn; the server resolves the definition by id each time, so a deactivated
    definition stops practice too. The demo banner shows only when MODE=demo; a
    definition no longer forces demo presentation in live mode.

*   **D24, mock-call definitions score the selling (2026-12-09).** In mock-call mode the
    model plays the prospect: scripted questions are beats it must reach, probes are
    objections it raises, and the same code-enforced budget discipline applies. The
    rubric scores the candidate's handling, with the same evidence-quote rule (D15).
    Generation prompts state this, so an ingested mock-call scenario arrives with
    prospect beats and a selling rubric, not interview questions.

## Definition format

One JSON file per client under `config/definitions/`, file name is the definition id.
Fields: `version` (1), `client` (slug, name), `role`, `mode` (interviewer or mock-call),
`demo`, `interviewer` (name, tone, objective), `candidate` (title, instructions,
recordingNotice, clientDetails), `maxCallMinutes`, `opening`, `closing`, `questions`
(id, text, competencies, probes, followUpBudget), `competencies` (id, label, weight,
anchors poor/mixed/good/excellent). The shipped example is
`config/definitions/demo-va.json`, a generic virtual assistant screen with a placeholder
client, clearly marked demo.

## Live loop

`POST /api/sessions` with `definitionId` creates an interview session: opening greeting
plus first scripted question as turn 0. Turns reuse the existing audio upload,
transcription, speech and idempotency path; the only branch is the step function.
Transcription failure or interviewer failure moves to the next scripted question with
the cause kept on the turn, so a vendor outage shortens the interview instead of
killing it. The minute limit is the definition's. Ending stores audio, transcript (with
definitionId) and `sessions/<id>/scorecard.json`; the review page shows the ScoreCard
above the transcript, and `/r/<id>/scorecard.json` serves it raw.

Speech authorization is unchanged in shape: definition lines (opening, closing,
questions, probes) are approved text the voice may speak without a token; generated
follow-ups carry the same speech token as generated prospect lines.

## Phase 2 (done, 2026-12-09)

- **Data ingestion and generation.** Done (D19). Admin pastes client material, the
  model generates, validation rejects invalid output whole, drafts wait for explicit
  activation. Definitions live in storage; client data stays out of the repo (D17).
- **Mock-call scenarios as definitions.** Done (D24). Same definition surface, prospect
  beats and objections, rubric scores the selling.
- **Reviewer dashboard.** Done (D20, D21). Definitions with draft/active state,
  sessions per definition with ScoreCard summary and review links. One-final-call
  enforcement with per-candidate links (Q5 in the pilot doc) and retention enforcement
  remain open; they were not in the phase 2 brief and the pilot decision stands:
  retakes allowed until real candidates, then revisit.
- **Live synthetic evaluation harness.** Done as a runnable gate (D22), demo transcripts
  shipped. The real-API run per definition is still owed before go-live, with
  adversarial personas and wider fairness perturbations (D18).
- **Per-client access codes.** Done (D20). Branding beyond the definition's candidate
  texts is not done; the call page shows title, instructions and recording notice from
  the definition, in the app's existing style.

## Risks and limits

- Scoring quality is unproven until the live synthetic harness runs. The stubbed test
  proves arithmetic, not judgement. Do not put a real client's candidates through
  scoring decisions before D18's gate.
- A candidate link is only as private as its code (D20). Per-definition codes contain
  a leak to one client, but there is no per-candidate link or one-final-call
  enforcement yet, so a forwarded link still works for whoever holds it.
- Render free tier sleep and the shared Anthropic key budget apply to interviews the
  same as mock calls. Scoring adds one model call per final interview.
- The interviewer is generative when a key exists: follow-up wording varies per
  candidate. Questions, order, budgets and rubric do not. That is the fairness line
  this design holds.
