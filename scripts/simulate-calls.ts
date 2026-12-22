import {
  CLIENT_CALLS,
  hasCalls,
  loadCalls,
  runCall,
  SYNTHETIC_CALLS,
} from "../src/harness/calls.fixture.ts";

const only = process.argv.slice(2);
const dir = hasCalls(CLIENT_CALLS) ? CLIENT_CALLS : SYNTHETIC_CALLS;
const set = loadCalls(dir);

console.log("# Simulated calls\n");
console.log(
  "Typed lines through the real conversation engine. No microphone, no speech-to-text, no voice and no live Claude. Where a call names a drifting model, that model always answers with the one agreeable line shown.",
);
for (const call of set.calls.filter((entry) => only.length === 0 || only.includes(entry.id))) {
  const { state, prospect, time, invite } = await runCall(set, call);
  console.log(`\n## ${call.title} (${call.id})\n`);
  if (call.drifting) console.log(`Drifting model: "${call.drifting}"\n`);
  console.log(`- **Prospect:** ${prospect[0]}`);
  for (const [i, line] of call.lines.entries()) {
    const reply = prospect[i + 1];
    console.log(`- **Candidate:** ${line || "(silence)"}`);
    console.log(reply ? `- **Prospect:** ${reply}` : "- _(the call was already over)_");
  }
  console.log(
    `\nEnd: ${state.endReason ?? "still open"}. Objections raised: ${state.interview?.raisedBankIds?.join(", ") || "none"}. Time: ${time || "none"}. Invite: ${invite}.`,
  );
}
