# Mock-call pilot

A browser page where a sales candidate runs one mock cold call against a scripted AI prospect.
The prospect's lines appear as text. The candidate speaks. The call is recorded and transcribed,
and the candidate gets a link to keep at the end. In live mode a signed-in admin or
reviewer opens the recording, transcript and scorecard. A review link, made for a client, opens the
recording and transcript of one call and never shows how the call was scored.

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
prospect, so it needs no API keys. `pnpm acceptance` starts that same server, books one call end to
end and checks the recording, the review sign-in and the one-final rule. To use the real ElevenLabs and Claude services on placeholder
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

### Give a reviewer their own sign-in

A reviewer signs in at `/admin` with their own code. They see every call, open any candidate
link, listen, read the transcript and score, and make review links for clients. They can't
change a result, allow a retake, rescore, touch a client's setup or delete recordings. A new
admin route is closed to them unless it uses `staffGate`, and a test tries every admin route.

- **Add someone:** add `Name=code` to `REVIEWER_CODES` on the server and redeploy. Make each
  code with `openssl rand -hex 16`. An entry with a code under 16 characters, or a name or
  code used twice, can't sign in. The admin dashboard lists who can and which entries can't.
- **Remove someone:** delete their entry and redeploy. That ends their session too, and nobody
  else signs in again. Review links they already made work until they run out, at most 30 days.
- A sign-in lasts seven days. The log names the reviewer for each recording opened and each
  link made.

### Add a client end to end

1. Set `ADMIN_CODE` (and `ANTHROPIC_API_KEY`) on the server. Open
   `/admin`, sign in with the admin code and choose "Ingest a new client".
2. Paste the client material: job description, brief, existing questions, candidate
   texts. Give the client slug, name, role, mode, and optionally a candidate access
   code; blank generates one and shows it once. Only its hash is stored.
3. The platform generates a draft definition and stores it in storage under
   `definitions/` (R2 in production). Client data never enters this public repo.
   A draft has no working candidate link. Invalid output is rejected with every problem
   listed and nothing stored, except that a mock call gets one automatic retry, and is then
   kept as a draft without its script when only the script is wrong.
4. Review the draft on its dashboard page: questions, probes, rubric anchors,
   candidate texts. A mock call also shows what the brief left open, problems in its
   script, whether the voice harness is on for it here, and a rehearsal by three
   scripted callers. Activate it explicitly when it is right.
5. Send candidates `/call?code=<candidate code>&definition=<id>`. The code is checked
   against that definition only; the shared `ACCESS_CODE` opens repo definitions and
   the original mock-call link, never a stored client definition.
6. Read results on the dashboard: sessions per definition with candidate, date, mode,
   ScoreCard summary, and a link to the recording and full ScoreCard. Deactivating a
   definition kills its candidate link at once; sessions and scorecards stay readable.

### Mock-call rules for a new client

`/admin/new` writes the `harness` block below from the brief for a mock call. Facts with a number or
an e-mail address that the brief does not contain are left out and listed as questions. A mock-call
definition without the block still runs from its questions alone, but any few words count as an
answer, so its page warns that the prospect will not stay on the script. The shortest block is:

```json
"harness": {
  "maxWords": 30,
  "strictFigures": true,
  "meeting": "a 20 minute call with Gary",
  "objections": [
    {
      "topic": "cost",
      "label": "what it costs",
      "line": "What would this cost us?",
      "keywords": ["price", "fee", "cost"]
    }
  ],
  "onTopicWords": ["bills", "postage"],
  "offTopicWords": ["permits"]
}
```

For a prospect that has to follow a written script, the block takes more. Each objection can say
whether it is `need: "required"` or `"if_easy"`, what it waits for (`after`: intro, pitch or ask),
what a good answer sounds like (`goodAnswer`, which Claude judges by meaning), the words that count
when Claude does not reply in time (`answeredBy`) and other wordings for a second try (`again`). `facts` are
the only things the prospect knows. `drift`, `figures`, `materials` and `pushy` say how the prospect
turns down another product, a made-up number, an email instead of a meeting, and pressure. `close`
holds the agreement line, the times it takes, the invite line and the final line. The server says
these lines word for word; the model only writes short reactions between them.
`src/harness/fixtures/` has two invented examples and the calls that test them.

An `if_easy` objection comes up unasked only when every required one was answered at the first try
and no optional one has come up yet. Then the first in the list that the candidate has not covered
is raised, once.

Client scripts are client data, so they do not go in this repo. Import the JSON at `/admin/new`, or
replace a stored one on its page. The status stays as it is and the old definition is kept in
storage. A candidate code typed there replaces the old one; blank keeps it. To run the calls in a client's own `calls.json` against its scripts:

```sh
CLIENT_SCRIPTS_DIR=/path/to/scripts node scripts/simulate-calls.ts
CLIENT_SCRIPTS_DIR=/path/to/scripts pnpm vitest run src/harness/calls.test.ts
```

Activation runs a lint and refuses a definition with no concerns to raise, a required one missing, an
opening over 120 characters, or a concern whose keywords never appear in its own line.

### Reviewing a call

Sign in at `/admin` and open the call. The page plays the full call and the prospect track, says who
decoded the audio, and lists why a recording is incomplete. From there a reviewer can override the
recommendation, score again, allow a retake or make a review link for one call. Each of those is
logged with a name and a reason. Everything a candidate leaves is deleted after
`gaps.retentionDays`; the server checks when it starts and every six hours.

### Hiring rules

`src/interviewer/rules.ts` holds four rules, each switched on or off there:

- `advanceNeedsMeeting`: a mock call with no meeting booked is held, whatever its score. The scorer
  reads whether one was booked from what both people meant and must quote the prospect. Without a
  usable quote the app's own notes of the call decide.
- `droppedLineIsRedone`: a call whose line dropped is saved but not scored, and the candidate can
  take it again. The call page checks in every two seconds. The line counts as dropped when the
  candidate ended the call with an answer that never got through, and the server itself heard
  nothing for five seconds or saw an answer stall or fail. If only the browser says so, nobody
  scores the call or offers a redo until a reviewer has listened. End Call on a working line is
  hanging up. The server can't tell a lost connection from one somebody cut on purpose.
- `oneFinal`: any other finished call with a complete recording is the candidate's one final.
- `madeUpClaimIsHeld`: off. For calls assessed by the AI from a client's script, a price, saving,
  customer or guarantee that the script does not back up holds the call. Until it is on, the review
  page only shows the claim.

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

To check a mock call's scoring against grades people agreed on beforehand, keep the sample
calls, `expected.json` and the clients' definitions outside this repository and run:

```bash
SCORING_CASES_DIR=/path/to/cases CLIENT_SCRIPTS_DIR=/path/to/definitions node scripts/scoring-check.ts
```

That lists the calls and estimates the cost, and sends nothing. Add `--live` to score them with
Claude. It costs money, and it stops at `--max-cost` dollars (2 unless you say otherwise).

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
| `ADMIN_CODE`            | admin dashboard                 | sign-in for `/admin`, eight hours at a time; unset disables admin routes                              |
| `GROQ_API_KEY`          | when `STT=groq` or `TTS=groq`   | Whisper transcription and Orpheus text-to-speech on Groq's free tier (about 8 hours of audio a day)   |
| `ELEVENLABS_API_KEY`    | when `STT` is unset or `scribe` | Scribe transcription (paid)                                                                           |
| `ANTHROPIC_API_KEY`     | live only                       | picker, interviewer, scorer and definition generator (`claude-opus-5-5`, effort `low`)                |
| `MODE`                  | set in render.yaml              | `demo` now; `live` once every gap is filled                                                           |
| `STT`                   | set in render.yaml              | `fake`, `groq` (free) or `scribe`; `fake` is refused in live mode                                     |
| `TTS`                   | set in render.yaml              | `deepgram`, `groq` or `fake`; `/readyz` refuses `fake` in live mode                                   |
| `GROQ_TTS_MODEL`        | when `TTS=groq`                 | Orpheus model, default `canopylabs/orpheus-v1-english`                                                |
| `GROQ_TTS_VOICE`        | when `TTS=groq`                 | Orpheus male voice, default `troy`                                                                    |
| `GROQ_TTS_VOICE_FEMALE` | when `TTS=groq`                 | Orpheus female voice, default `autumn` (chosen by Inan 2026-11-26)                                    |
| `PICKER`                | set in render.yaml              | `fake` in demo; delete it for live                                                                    |

| `DEEPGRAM_API_KEY` | when `TTS=deepgram` | Aura text-to-speech |
| `SPEECH_SECRET` | live | signs spoken lines and practice state; without it a restart breaks calls in progress |
| `REVIEWER_GRANT_SECRET` | live with the voice harness | signs review links |
| `REVIEWER_CODES` | reviewer sign-in, off when empty | `Name=code` pairs, one per line or comma separated; see "Give a reviewer their own sign-in" |
| `VOICE_HARNESS_DEFINITIONS` | voice harness | `pilot` and client ids, comma separated; clear it to roll back new calls |
| `AI_CALLS` | AI calls, off when empty | client ids, comma separated, or `*`; a mock call pasted in `/admin` is then set up, tested, played and assessed by the AI from the script itself. Needs `ANTHROPIC_API_KEY`; the client does not also have to be in `VOICE_HARNESS_DEFINITIONS` |
| `REQUIRE_RECORDING_AUTH` | optional | `0` opens recordings to anyone with the link; on by default in live mode |
| `PRACTICE_TURNS_PER_DAY` | optional | practice turns a day for the whole server, default 5000 |

`/healthz` says the process is up. `/readyz` answers 503 and names what is missing, never its value.

No public R2 URL is needed: a signed-in reviewer is sent to a presigned link that lasts an hour.
Demo mode needs only the R2 variables and `ACCESS_CODE`. Recordings need R2 even in demo
mode, because Render's free disk is wiped on every restart and sleep.

`deploy/deploy.sh` deploys the same app to Google Cloud Run, beside Render. It runs one server
with its CPU always on. `MODE=live` needs `VOICE_HARNESS_DEFINITIONS` set.
