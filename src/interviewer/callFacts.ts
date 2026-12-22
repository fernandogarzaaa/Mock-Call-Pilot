import { scenarioFor } from "../harness/scenario.ts";
import { slotText } from "../harness/utterance.ts";
import type { InterviewProgress } from "../types/index.ts";
import type { CallStage, InterviewDefinition } from "./definition.ts";

export type StageStatus = "done" | "missed" | "not_reached";

export interface CallFacts {
  stages: Record<CallStage, StageStatus>;
  lines: string[];
}

const status = (reached: boolean, done: boolean): StageStatus => {
  if (done) return "done";
  return reached ? "missed" : "not_reached";
};

export function callFacts(
  def: InterviewDefinition,
  progress: InterviewProgress | undefined,
): CallFacts | null {
  if (!def.harness?.close || progress?.raisedBankIds === undefined) return null;
  const { objections } = scenarioFor(def);
  const { raisedBankIds: raised, handledBankIds: handled = [], slot } = progress;
  const agreed = progress.agreed === true;
  const settled = Boolean(slot?.day && slot.time);
  const confirmed = progress.confirmedTurnIndex !== undefined;
  const answered = raised.filter((topic) => handled.includes(topic));
  const required = objections.filter((objection) => objection.required);
  const lines = objections.flatMap((objection) => {
    const was = raised.includes(objection.topic);
    if (!was && !objection.required) {
      return [`Optional concern "${objection.line}": not raised by the prospect. Never count it.`];
    }
    if (!was) {
      return [`Concern "${objection.line}": the call never got to it. Do not count it.`];
    }
    const again = progress.reaskedBankIds?.includes(objection.topic)
      ? ", and had to repeat it"
      : "";
    const kind = handled.includes(objection.topic) ? "answered by the candidate" : "never answered";
    return [`Concern "${objection.line}": raised${again}; ${kind}.`];
  });
  lines.push(
    `Asked for the meeting: ${progress.asked ? "yes" : "no"}.`,
    `Prospect agreed: ${agreed ? "yes" : "no"}.`,
    `Day and time settled: ${settled ? slotText(slot ?? {}) : "no"}.`,
    `Calendar invite: ${confirmed ? "confirmed by the prospect" : progress.inviteSent ? "mentioned, never confirmed" : "never mentioned"}.`,
  );
  const wandered = [
    [progress.driftTurns, "pitched or talked about something the client does not offer"],
    [progress.figureTurns, "quoted a price or saving that is not approved"],
    [progress.materialTurns, "offered to send material instead of asking for the meeting"],
    [progress.pushyTurns, "pushed the prospect"],
  ] as const;
  for (const [count, what] of wandered) {
    if (count) lines.push(`Turns where the candidate ${what}: ${count}.`);
  }
  return {
    lines,
    stages: {
      opening: status(true, false),
      discovery: status(progress.asked === true || agreed, false),
      objections: status(raised.length > 0, answered.length === raised.length && raised.length > 0),
      ask: status(
        required.some((objection) => raised.includes(objection.topic)),
        progress.asked === true,
      ),
      time: status(agreed, settled),
      confirmation: status(settled, confirmed),
    },
  };
}
