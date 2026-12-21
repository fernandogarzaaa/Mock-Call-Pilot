# Voice harness acceptance and enablement

Flag: VOICE_HARNESS_DEFINITIONS, comma list of definition ids. Use pilot for the script Johan call and gary-stringham-outreach-and-appointment-setter-sdr for Gary. Empty means Track 1 flow. Rollback is clearing the env var and redeploying or restarting. No new keys. Anthropic and Groq stay in Render env only.

Enablement plan:
1. Preview deploy with flag set for Johan and Gary only.
2. Scripted internal practice and recorded final rehearsal for both. Chrome and Safari, headphones and speakers, Philippine network.
3. Measure speech end to first prospect audio p50 and p95 from manifest, false endpoints, barge-in stop, gate violations, recording completeness, final confirmation, estimated cost.
4. Both pass or neither touches candidate traffic. Slack update only after proof.

Known partials, not claimed as done:
- Claude reply is structured full response server-side. Sentence to Groq TTS pipelining, chunk prefetch, and cache are real. Token streaming to page is not yet SSE.
- Groq Whisper is batch and Orpheus is one-shot. No true partial transcripts. VAD endpointing is the latency win available.
- Natural voice and live latency cannot be proven from mocks. Live rehearsal decides.
- Cost is estimated from unit rates in src/harness/metrics.ts. Provider invoices are source of truth.

Proof:
- npx vitest run
- npx tsc --noEmit
- biome check on changed files
- Demo server plus node scripts/voice-harness-acceptance.mjs
