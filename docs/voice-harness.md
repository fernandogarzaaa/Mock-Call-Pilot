# Voice harness: enabling, proving, rolling back

`VOICE_HARNESS_DEFINITIONS` is a comma list of definition ids:
`gary-stringham-outreach-and-appointment-setter-sdr` for Gary and
`johan-rahardjo-appointment-setter-sdr` for the link Johan's candidates use. `pilot` is the older
link with no definition. Empty means the earlier flow.

The flag alone is not enough. A definition follows its script only once it holds the script's
`harness` block, which is imported in `/admin` and never committed here.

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
