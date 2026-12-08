# Agency interviewer platform

The mock-call pilot grows into an agency platform. Each client gets its own custom AI
interviewer or mock call, defined as data, run on the same voice loop, recording and
review machinery the pilot already proved. This doc records the architecture, the
decisions (continuing the D-series from docs/designs/mock-call-pilot.md), what phase 1
ships, and what phase 2 holds.

Approved by Inan, 2026-12-09: agency project, not client-specific; ingest client data to
generate definitions; copy from Aural, DeepInterview and AutoView with attribution
(THIRD_PARTY_NOTICES.md).

## Overview

Two modes share one session, recording and review path:

- **Interviewer mode.** The AI asks a fixed set of scripted questions in order, spends a
  hard follow-up budget per question, and after the call scores the transcript against
  an anchored rubric. The reviewer gets the recording, transcript and a ScoreCard with
  evidence quotes.
- **Mock-call mode.** The existing prospect roleplay (John), unchanged. In phase 2 a
  client scenario becomes a definition too, so each client gets its own prospect.

A client workspace in phase 1 is one definition file. Adding a client is adding a file
under `config/definitions/` and sending candidates the link
`/call?code=<access code>&definition=<id>`.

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

## Phase 2

- **Data ingestion and generation.** Ingest a client's JD, brief, existing questions and
  candidate texts; generate the definition (questions, probes, anchored rubric) after
  Aural's generator prompt; human review and approval before candidate-facing, same gate
  as script lines today. Definitions move from repo files to storage with an admin path,
  so client data stays out of the public repo (D17).
- **Mock-call scenarios as definitions.** Each client gets its own prospect persona and
  objection set through the same definition surface.
- **Reviewer dashboard.** Sessions per client, scorecard comparison, one-final-call
  enforcement with per-candidate links (Q5 in the pilot doc), retention enforcement.
- **Live synthetic evaluation harness.** Strong/mid/weak and adversarial personas through
  the real interviewer and scorer, fairness perturbations, separation and stability
  numbers recorded per definition before go-live (D18).
- **Per-client access codes and branding** on the candidate page.

## Risks and limits

- Scoring quality is unproven until the live synthetic harness runs. The stubbed test
  proves arithmetic, not judgement. Do not put a real client's candidates through
  scoring decisions before D18's gate.
- One shared access code still gates every link. Per-client codes are phase 2; until
  then a definition link is only as private as the code.
- Render free tier sleep and the shared Anthropic key budget apply to interviews the
  same as mock calls. Scoring adds one model call per final interview.
- The interviewer is generative when a key exists: follow-up wording varies per
  candidate. Questions, order, budgets and rubric do not. That is the fairness line
  this design holds.
