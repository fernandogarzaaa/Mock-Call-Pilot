# Mock-call pilot

A browser page where a sales candidate runs one mock cold call against a scripted AI prospect.
The prospect's lines appear as text. The candidate speaks. The call is recorded and transcribed,
and the candidate gets a public recording link at the end.

This is a pilot, not a production system. The design and its review are in
[docs/designs/mock-call-pilot.md](docs/designs/mock-call-pilot.md). What still blocks real
candidates is in [PILOT_NOTES.md](PILOT_NOTES.md).

It is also growing into an agency platform: each client gets its own AI interviewer or
mock call, defined as data. See [docs/designs/agency-interviewer.md](docs/designs/agency-interviewer.md)
and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the open-source projects it
adapts.

## Requirements

- Node 26 (type stripping runs the `.ts` files directly; there is no build step).
- pnpm 12.15.0 (`npm install -g pnpm@12.15.0`).

## Run locally

```sh
pnpm install
cp .env.example .env
pnpm dev
```

Open <http://localhost:3000/call?code=demo>. `pnpm dev` uses fake speech-to-text and a fake
prospect, so it needs no API keys. To use the real ElevenLabs and Claude services on placeholder
content, set `ANTHROPIC_API_KEY` and `ELEVENLABS_API_KEY` in `.env` and run `pnpm dev:real`.

## Modes

- `MODE=demo` runs on placeholder content and shows a demo banner on every page.
- `MODE=live` is for real candidates. The server refuses to start, and lists every reason, while
  any value in `config/pilot.json` `gaps` or the script persona is unset, any line is not
  approved, or a fake adapter is selected.

## Agency interviewer

Each client gets its own definition: candidate texts, scripted questions with seeded
probes and a follow-up budget, and an anchored rubric. Two modes share the surface.
Interviewer mode asks the questions in order and probes within budget. Mock-call mode
plays the prospect; the questions are the beats and objections the candidate must handle.
After the call the transcript is scored per competency with evidence quotes; the review
link shows the ScoreCard beside the recording. The shipped `demo-va` definition under
`config/definitions/` is placeholder content. Without `ANTHROPIC_API_KEY` the interview
runs on seeded probes, the scorecard reports itself unavailable, and generation is
unavailable with the reason shown. Everything else works.

### Add a client end to end

1. Set `ADMIN_CODE` (and `ANTHROPIC_API_KEY`) on the server. Open
   `/admin?code=<ADMIN_CODE>` and choose "Ingest a new client".
2. Paste the client material: job description, brief, existing questions, candidate
   texts. Give the client slug, name, role, mode, and optionally a candidate access
   code; blank generates one and shows it once. Only its hash is stored.
3. The platform generates a draft definition and stores it in storage under
   `definitions/` (R2 in production). Client data never enters this public repo.
   Invalid generation output is rejected with every validation problem listed and
   nothing stored. A draft has no working candidate link.
4. Review the draft on its dashboard page: questions, probes, rubric anchors,
   candidate texts. Activate it explicitly when it is right.
5. Send candidates `/call?code=<candidate code>&definition=<id>`. The code is checked
   against that definition only; the shared `ACCESS_CODE` opens repo definitions and
   the original mock-call link, never a stored client definition.
6. Read results on the dashboard: sessions per definition with candidate, date, mode,
   ScoreCard summary, and a link to the recording and full ScoreCard. Deactivating a
   definition kills its candidate link at once; sessions and scorecards stay readable.

### Synthetic separation gate

Before a definition scores real candidates, run the synthetic harness:

```sh
npm run eval:synthetic -- demo-va
```

It runs the scripted strong, mid and weak transcripts in `config/synthetic/<id>.json`
through the scoring pipeline. Pass means the bands separate in order (advance, hold,
pass) with at least 1.5 points between neighbouring personas. With
`ANTHROPIC_API_KEY` set it calls the real scorer; without one it runs a deterministic
stub and says so in the report. A stubbed pass proves the pipeline and transcript
spread, never model judgement. The real run is the go-live gate.

## Checks

```sh
pnpm test        # unit, integration, boot and load tests
pnpm lint        # biome
pnpm typecheck   # tsc
pnpm mutate      # Stryker mutation testing (break threshold 70)
```

## Deploy

The pilot deploys to **Render (free plan) plus a Cloudflare R2 bucket (free tier)** from
`render.yaml`. See D2 and "Deploy" in [the design doc](docs/designs/mock-call-pilot.md).

### Render environment variables

Names only. Values go in the Render dashboard, never in the repo.

| Variable                | Needed for                      | Notes                                                                                                 |
| ----------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `R2_ACCOUNT_ID`         | demo and live                   | Cloudflare account id; the endpoint is `https://<id>.r2.cloudflarestorage.com`                        |
| `R2_BUCKET`             | demo and live                   | private bucket name                                                                                   |
| `R2_ACCESS_KEY_ID`      | demo and live                   | R2 API token with Object Read & Write on that bucket                                                  |
| `R2_SECRET_ACCESS_KEY`  | demo and live                   | from the same R2 API token                                                                            |
| `ACCESS_CODE`           | demo and live                   | shared code for the mock-call link and repo definitions; stored client definitions use their own code |
| `ADMIN_CODE`            | admin dashboard                 | gates ingestion, activation and the dashboard (`/admin?code=...`); unset disables admin routes        |
| `GROQ_API_KEY`          | when `STT=groq` or `TTS=groq`   | Whisper transcription and Orpheus text-to-speech on Groq's free tier (about 8 hours of audio a day)   |
| `ELEVENLABS_API_KEY`    | when `STT` is unset or `scribe` | Scribe transcription (paid)                                                                           |
| `ANTHROPIC_API_KEY`     | live only                       | picker, interviewer, scorer and definition generator (`claude-opus-5-5`, effort `low`)                |
| `MODE`                  | set in render.yaml              | `demo` now; `live` once every gap is filled                                                           |
| `STT`                   | set in render.yaml              | `fake`, `groq` (free) or `scribe`; `fake` is refused in live mode                                     |
| `TTS`                   | set in render.yaml              | `fake` or `groq` (free); `fake` is the default and answers silence, so the page stays text only       |
| `GROQ_TTS_MODEL`        | when `TTS=groq`                 | Orpheus model, default `canopylabs/orpheus-v1-english`                                                |
| `GROQ_TTS_VOICE`        | when `TTS=groq`                 | Orpheus male voice, default `troy`                                                                    |
| `GROQ_TTS_VOICE_FEMALE` | when `TTS=groq`                 | Orpheus female voice, default `autumn` (chosen by Inan 2026-11-26)                                    |
| `PICKER`                | set in render.yaml              | `fake` in demo; delete it for live                                                                    |

No public R2 URL is needed: audio is served through presigned links that need no login.
Demo mode needs only the R2 variables and `ACCESS_CODE`. Recordings need R2 even in demo
mode, because Render's free disk is wiped on every restart and sleep.

`deploy/deploy.sh` (Google Cloud) is the superseded deploy path and is not used.
