# Evidence intake

Owner evidence closes the live gaps without more code.

1. After the live finals, list what storage holds:
   `node scripts/evidence-collect.ts 2026-12-24 > collected.json` with the storage variables set.
   It prints the commit, the ids of finished, verified finals, the measured turns, p50 and p95, every
   incomplete call with its reasons, and every complete call it left out and why: another build, a
   fake provider, or a recording nobody decoded. The date is optional and skips older calls.
2. A person listens to each final. Copy the ids of the reviewed ones into a copy of
   `docs/evidence.example.json`, with the approved revision, rubric version, approver, date,
   the full hash of the commit the calls ran on, and the calibration result.
3. Set a signoff to `true` only after that person has given it.
4. Check: `node scripts/evidence-intake.mjs evidence.json collected.json`
5. Save: `node scripts/evidence-intake.mjs evidence.json collected.json --write`
6. Gate: `node scripts/release-check.mjs` must exit 0.

The intake refuses call ids, turn counts or a commit that `collected.json` does not back. The gate
then checks the report itself and does not trust its verdict fields alone. It needs, for each scenario, 20 different real call ids,
200 measured turns and three signoffs, no call id shared between the scenarios, and one commit for
both. It holds when any file outside `docs/` has changed or been added since that commit. It can't tell
whether a person really listened, so the names on the signoffs matter.
