# Voice harness: enabling, proving, rolling back

`VOICE_HARNESS_DEFINITIONS` is a comma list of definition ids:
`gary-stringham-outreach-and-appointment-setter-sdr` for Gary and
`johan-rahardjo-appointment-setter-sdr` for the link Johan's candidates use. `pilot` is the older
link with no definition. Empty means the earlier flow.

The flag alone is not enough. A definition follows its script only once it holds the script's
`harness` block, which is imported in `/admin` and never committed here.

## AI calls from a client's own script

`AI_CALLS` is a comma list of definition ids, or `*`. Empty means off, and nothing below happens.
Naming a client there is enough: its calls are recorded and scored like the harness calls. In live mode
`/readyz` refuses the setting without `ANTHROPIC_API_KEY`.

1. Paste the client's script at `/admin/new` as a mock call. The AI reads it, lists what the
   prospect pushes back on, and says what the script leaves out. Every claim has to quote the
   script. If the script does not say who the prospect is, what the caller wants or what the
   prospect pushes back on, the call can't be activated until someone adds it.
2. The AI then plays three made-up callers against its own setup, corrects itself from the script
   and plays them once more. The definition page shows the calls, what it found and what it changed.
3. During a call one AI answer per turn covers what the candidate meant, what happens next and what
   the prospect says. No keyword list takes part.
4. Silence, unclear words and our own speech-to-text failures go to the AI too. They never move the
   call or end it, except that three failures of ours in a row end it as our fault.
5. The assessment judges the whole call and each goal from the meaning, with quotes checked against
   the transcript, and says what a person should listen to.

What stays fixed in code: a figure, day, name or address that is in neither the script nor the call
is not spoken; the candidate's words are only data; no yes before every required concern was
raised and, by the AI's own reading, answered; "booked" needs a day and a time; the time limit; plain spoken lines when the AI fails, and a
stop after three failures in a row.

A definition imported as JSON keeps the earlier flow.

## Status

HOLD BOTH. Neither scenario may take candidates until `node scripts/release-check.mjs` exits 0.

## Preview

1. Set every name that `render.yaml` lists for `mock-call-pilot-preview`. Use a bucket that only
   the preview uses.
2. Deploy, then open `/readyz`. It must say `"ready": true`. If not, it names what is missing.
3. Sign in at `/admin`, open Gary's definition and replace it with the approved JSON. Do the same
   for Johan. If one does not exist on this server yet, import it at `/admin/new` and activate it.
4. Rehearse Gary, then Johan: one practice and one final each, in Chrome and Safari, on headphones
   and on speakers, from a Philippine network.
5. Run `node scripts/evidence-collect.ts` and read the waits and the incomplete reasons.

## Roll back

- New calls: clear `VOICE_HARNESS_DEFINITIONS` and restart. A call keeps the rules it started with.
- Script: replace the definition with the copy kept in storage under
  `definitions/<id>/before-<time>.json`.
- Preview build: redeploy `f99f526c7efb077bbfb7fda6faef6f6d5a126324`.
- Candidate service: redeploy `c403917`, the last merge to `main` before this work. It does not
  read the new cookies, claims or upload pieces, and it leaves them alone.

## What is measured

Each prospect line stores the wait from the candidate's last sound to the first audio, split into
`endpointMs` (deciding the candidate has finished), `sttMs`, `replyMs`, `turnMs` (round trip) and
`voiceMs` (asking for speech until it plays). Costs in `src/harness/metrics.ts` are unit-rate
estimates; the provider invoice is the record.

## Limits

- Speech-to-text is a batch call after the candidate stops. There are no partial transcripts, so
  the pause that ends a turn (0.7 to 1.15 s) is part of every wait.
- Words said while the prospect is thinking are on the recording but are not transcribed.
- The server does not decode WebM or MP4. The candidate's browser does, and the page says so.
- A voice that sounds natural, and the waits on a real network, can only be judged live.
