# Traceability

| ID | Status | Code/test/evidence | Remaining dependency |
|---|---|---|---|
| C1 | FIXED-LOCAL | completionGate final outcome, audible confirmation, dual-track; gold test | WAV decoded, WebM/MP4/Ogg container seam decoded=false labelled |
| C2 | FIXED-LOCAL | empty repair, candidate mention no credit, multi-topic delivered-clause marking, think/IT fix; stress tests | live Claude proposals |
| C3 | PARTIAL | whole-reply word limit, fact preservation, gate; router.test | approved fact sheet signoff |
| H1 | PARTIAL | confirmation after final line, audible gate | final turn transcription wiring live |
| H2 | FIXED-LOCAL | 32 variants, negation, multi-part, parity test | held-out human labels |
| H3 | FIXED-LOCAL | flag rollback opening+engine+state test | active-session rollback live |
| H4 | PARTIAL | zero-coverage unavailable, coverage cap, negated evidence reject, override endpoint | pilot scoring, calibration |
| H5 | PARTIAL | manifest latency p50/p95, cost estimate labelled | real audio measurement |
| H6 | PARTIAL | echo guard sustained barge, adaptive endpoint | device testing |
| H7 | FIXED-LOCAL | admin override gated; recording link unchanged | signed reviewer grant + audit log in reliability.ts, wired on /r/:id reviewer grant, legacy preserved |
| H8 | FIXED-LOCAL | concurrent sessions proof, retry upload existing | ChunkedUpload integrity/resume tested, wired /api/uploads chunk routes, client uploadRecordingChunks in call.js |
| H9 | FIXED-LOCAL | conditional writes existing, completion gate | ScoringQueue idempotent/recovery tested, wired in /end scoring path, durable in storage reliability/scoring, restart tested |
| H10 | PARTIAL | lintDefinition, simulateDefinition, canonical topics | admin activation wiring, approved revisions |
| M1 | OPEN/PARTIAL | documented in release report blockers | evidence intake scripts/evidence-intake.mjs, owner evidence pending |
| M2 | OPEN/PARTIAL | documented in release report blockers | evidence intake scripts/evidence-intake.mjs, owner evidence pending |
| M3 | OPEN/PARTIAL | documented in release report blockers | evidence intake scripts/evidence-intake.mjs, owner evidence pending |
| M4 | OPEN/PARTIAL | documented in release report blockers | evidence intake scripts/evidence-intake.mjs, owner evidence pending |
| M5 | OPEN/PARTIAL | documented in release report blockers | evidence intake scripts/evidence-intake.mjs, owner evidence pending |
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
