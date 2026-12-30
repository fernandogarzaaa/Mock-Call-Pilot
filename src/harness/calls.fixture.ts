import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type InterviewDefinition, parseDefinition } from "../interviewer/definition.ts";
import {
  FakeInterviewer,
  freshInterviewState,
  type Interviewer,
  interviewTurnStep,
} from "../interviewer/engine.ts";
import type { SessionState } from "../types/index.ts";
import { slotText } from "./utterance.ts";

export const SYNTHETIC_CALLS = new URL("./fixtures/", import.meta.url).pathname;
export const CLIENT_CALLS = process.env.CLIENT_SCRIPTS_DIR ?? "client-scripts";

export interface SimulatedCall {
  id: string;
  definition: string;
  title: string;
  drifting?: string;
  lines: string[];
  expect: {
    end: SessionState["endReason"] | null;
    raised: string[];
    handled?: string[];
    time?: string;
    invite?: "confirmed" | "mentioned" | "none";
    prospect?: string[];
    says?: string[];
    never?: string[];
  };
}

export interface CallSet {
  definitions: Map<string, InterviewDefinition>;
  calls: SimulatedCall[];
}

export const hasCalls = (dir: string): boolean => existsSync(join(dir, "calls.json"));

export function loadCalls(dir: string): CallSet {
  const read = (name: string) => JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8"));
  const { calls } = read("calls") as { calls: SimulatedCall[] };
  const ids = [...new Set(calls.map((call) => call.definition))];
  return { calls, definitions: new Map(ids.map((id) => [id, parseDefinition(id, read(id))])) };
}

export interface CallResult {
  state: SessionState;
  prospect: string[];
  time: string;
  invite: "confirmed" | "mentioned" | "none";
}

const PITCHED_AFTER = 2;

export async function runCall({ definitions }: CallSet, call: SimulatedCall): Promise<CallResult> {
  const def = definitions.get(call.definition);
  if (!def) throw new Error(`no definition ${call.definition}`);
  const { drifting } = call;
  const model: Interviewer = drifting
    ? {
        next: async ({ grounding = "", recentTurns }) => ({
          text: recentTurns.length > PITCHED_AFTER ? drifting : "none",
          action: grounding.startsWith("VERDICT") ? "next_question" : "follow_up",
        }),
      }
    : new FakeInterviewer();
  let state = freshInterviewState(def, call.id, "Ada", new Date("2026-12-01T15:30:00Z"));
  const prospect = [state.turns[0]?.prospect.text ?? ""];
  for (const text of call.lines) {
    if (state.endReason) break;
    const step = await interviewTurnStep(def, state, { text }, 1000, model);
    state = step.state;
    prospect.push(step.displayText);
  }
  const { slot, inviteSent, confirmedTurnIndex } = state.interview ?? {};
  return {
    state,
    prospect,
    time: slot?.day && slot.time ? slotText(slot) : "",
    invite: confirmedTurnIndex !== undefined ? "confirmed" : inviteSent ? "mentioned" : "none",
  };
}
