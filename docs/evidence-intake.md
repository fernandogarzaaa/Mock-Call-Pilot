# Evidence intake

Owner evidence closes external gaps without more code.

1. Copy docs/evidence.example.json to evidence.json.
2. Fill approved revision, rubric version, approver, date, live finals, measured turns, signoffs per scenario. Synthetic or unapproved markers are rejected.
3. Validate: node scripts/evidence-intake.mjs evidence.json
4. Persist: node scripts/evidence-intake.mjs evidence.json --write
5. Gate: node scripts/release-check.mjs must exit 0.

Verdict becomes PASS per scenario only at 20 finals, 200 turns, all signoffs true.
