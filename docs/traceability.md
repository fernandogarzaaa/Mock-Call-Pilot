# Traceability

| ID | Status | Code/test/evidence | Remaining dependency |
|---|---|---|---|
| C1 | FIXED-LOCAL | server-side yes from the transcript, final line outcome, both tracks, silent-line check; finals.test, call.test | live recording heard by a person; server does not decode WebM/MP4 |
| C2 | FIXED-LOCAL | one state per objection: raised, open, handled; conversation.test | live Claude replies; handled is a wording check, not a judgement |
| C3 | PARTIAL | reply repair, word limit, figures, no premature close; conversation.test | approved fact sheet signoff |
| H1 | FIXED-LOCAL | the confirming yes is a transcribed turn before the goodbye; conversation.test, finals.test | live rehearsal |
| H2 | FIXED-LOCAL | 32 variants, negation, multi-part, parity test | held-out human labels |
| H3 | FIXED-LOCAL | flag, definition and rules pinned per call; finals.test | rollback on the live service |
| H4 | PARTIAL | leased, retried, restart-safe scoring, logged overrides; finals.test | calibration; both rubrics are drafts |
| H5 | PARTIAL | wait measured from the last sound, split by stage; call.test | real audio measurement |
| H6 | PARTIAL | noise floor, pre-roll, short answers, barge-in; call-core.test, call.test | device testing |
| H7 | FIXED-LOCAL | signed-in review, one-call links, audit; finals.test | reviewer secret set on the server |
| H8 | FIXED-LOCAL | resumable pieces bound to a call and assembled at the end; finals.test, call.test | slow mobile network |
| H9 | FIXED-LOCAL | leases, backoff, one final claim, retention for every class; finals.test | R2 lifecycle rule as a backstop |
| H10 | PARTIAL | lint on activation, harness block, general clients; conversation.test | approved revisions |
| M1 | OPEN/PARTIAL | release gate checks call ids, commit and calibration; evidence.test | owner evidence pending |
| M2 | OPEN/PARTIAL | release gate checks call ids, commit and calibration; evidence.test | owner evidence pending |
| M3 | OPEN/PARTIAL | release gate checks call ids, commit and calibration; evidence.test | owner evidence pending |
| M4 | OPEN/PARTIAL | release gate checks call ids, commit and calibration; evidence.test | owner evidence pending |
| M5 | OPEN/PARTIAL | release gate checks call ids, commit and calibration; evidence.test | owner evidence pending |
| L1 | OPEN | lint exit 0 warnings only | CSS specificity cleanup |
| L2 | OPEN | lint exit 0 warnings only | CSS specificity cleanup |
| T01 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T02 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T03 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T04 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T05 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T06 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T07 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T08 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T09 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T10 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T11 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T12 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T13 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T14 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T15 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T16 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T17 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T18 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T19 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T20 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T21 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T22 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T23 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T24 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T25 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T26 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T27 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T28 | LOCAL-COVERED | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T29 | LIVE-ONLY | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T30 | LIVE-ONLY | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T31 | LIVE-ONLY | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T32 | LIVE-ONLY | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T33 | LIVE-ONLY | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T34 | LIVE-ONLY | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |
| T35 | LIVE-ONLY | router/gate/score tests, gold corpus docs/off-script-eval.json | human reviewer labels, live audio |

Joint verdict: HOLD BOTH. See docs/release-report.json and scripts/release-check.mjs (nonzero on HOLD).
