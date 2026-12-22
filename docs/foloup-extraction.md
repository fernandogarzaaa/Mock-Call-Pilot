# FoloUp extraction decision

Source inspected by coordinator: github.com/FoloUp/FoloUp commit e97eac3, MIT.
Patterns reimplemented in this stack in src/harness/patterns.ts. No code copied.

Adopted: tenant scope shape, persona params as bounded metadata, interview
states, opportunity summary with not_asked/not_answered, tab-switch integrity
signal, candidate feedback validation and route.

Rejected: Retell, OpenAI, Clerk, Supabase, Next migration, single-pass
unvalidated scoring, confidence/attitude/accent proxies, webhook signature
and body handling, provider recording reliance. Provider lock unchanged:
Anthropic Claude, Groq Whisper, Groq Orpheus, current voices.
