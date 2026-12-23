import { scenarioFor } from "../harness/scenario.ts";
import { slotText } from "../harness/utterance.ts";
import type { InterviewProgress } from "../types/index.ts";
import type { CallStage, InterviewDefinition } from "./definition.ts";

export type StageStatus = "done" | "missed" | "not_reached";

export interface CallFacts {
  stages: Record<CallStage, StageStatus>;
  lines: string[];
  meeting?: { booked: boolean; when: string | null };
}

export interface CallOutcome {
  asked: boolean;
  agreed: boolean;
  time: string | null;
  invite: "confirmed" | "mentioned" | "none" | null;
}

export function callOutcome(progress: InterviewProgress | undefined): CallOutcome | null {
  if (progress?.raisedBankIds === undefined) return null;
  const { slot, agreed } = progress;
  const confirmed = progress.confirmedTurnIndex !== undefined;
  const invite = confirmed ? "confirmed" : progress.inviteSent ? "mentioned" : "none";
  return {
    asked: progress.asked === true,
    agreed: agreed ?? (confirmed || progress.confirmPending === true),
    time: slot?.day && slot.time ? slotText(slot) : null,
    invite: agreed === undefined && confirmed ? null : invite,
  };
}

const status = (reached: boolean, done: boolean): StageStatus => {
  if (done) return "done";
  return reached ? "missed" : "not_reached";
};

const concernsOf = (
  def: InterviewDefinition,
): { topic: string; line: string; required: boolean }[] =>
  def.script
    ? def.script.concerns.map(({ id, line, need }) => ({
        topic: id,
        line,
        required: need === "required",
      }))
    : scenarioFor(def).objections;

export function callFacts(
  def: InterviewDefinition,
  progress: InterviewProgress | undefined,
): CallFacts | null {
  const outcome = callOutcome(progress);
  if (!(def.harness?.close || def.script) || progress?.raisedBankIds === undefined || !outcome) {
    return null;
  }
  const objections = concernsOf(def);
  const { raisedBankIds: raised, handledBankIds: handled = [] } = progress;
  const { asked, agreed, time, invite } = outcome;
  const settled = time !== null;
  const confirmed = progress.confirmedTurnIndex !== undefined;
  const open = raised.filter((topic) => !handled.includes(topic));
  const onlyAsked = open.filter((topic) => progress.askedBankIds?.includes(topic));
  const voiced = raised.filter((topic) => !onlyAsked.includes(topic));
  const required = objections.filter((objection) => objection.required);
  const lines = objections.flatMap((objection) => {
    const was = raised.includes(objection.topic);
    if (!was && !objection.required) {
      return [`Optional concern "${objection.line}": not raised by the prospect. Never count it.`];
    }
    if (!was) {
      return [`Concern "${objection.line}": the call never got to it. Do not count it.`];
    }
    if (onlyAsked.includes(objection.topic)) {
      return [
        `Optional concern "${objection.line}": came up only because the candidate asked about it. This record does not say whether they answered it, so read the transcript. Asking is not a fault.`,
      ];
    }
    const again = progress.reaskedBankIds?.includes(objection.topic)
      ? ", and had to repeat it"
      : "";
    const kind = handled.includes(objection.topic) ? "answered by the candidate" : "never answered";
    return [`Concern "${objection.line}": raised${again}; ${kind}.`];
  });
  lines.push(
    `Asked for the meeting: ${asked ? "yes" : "no"}.`,
    `Prospect agreed: ${agreed ? "yes" : "no"}.`,
    `Day and time settled: ${time ?? "no"}.`,
    `Calendar invite: ${confirmed ? "confirmed by the prospect" : invite === "mentioned" ? "mentioned, never confirmed" : "never mentioned"}.`,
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
    meeting: { booked: agreed && settled, when: agreed ? time : null },
    stages: {
      opening: status(true, false),
      discovery: status(asked || agreed, false),
      objections: status(voiced.length > 0, voiced.length > 0 && open.length === onlyAsked.length),
      ask: status(
        required.some((objection) => raised.includes(objection.topic)),
        asked,
      ),
      time: status(agreed, settled),
      confirmation: status(settled, confirmed),
    },
  };
}
