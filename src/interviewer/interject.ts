import type { CallTurn, SessionState } from "../types/index.ts";
import { definitionLines, type InterviewDefinition } from "./definition.ts";

const CUT_IN_LINES = [
  "Sorry, let me stop you there. I've only got a minute.",
  "Hang on, hang on. That's a lot at once.",
];
const MAX_CUT_INS = 2;

export function cutInLines(def: InterviewDefinition): readonly string[] {
  return def.harness ? (def.harness.interrupt?.lines ?? CUT_IN_LINES) : [];
}

export function scriptedLines(def: InterviewDefinition): string[] {
  return [...definitionLines(def), ...cutInLines(def)];
}

export function nextCutIn(def: InterviewDefinition, state: SessionState): string | null {
  const { agreed, awaitingSlot, confirmPending } = state.interview ?? {};
  if (state.endReason !== undefined || agreed || awaitingSlot || confirmPending) return null;
  const used = state.turns.filter((turn) => turn.cutIn).length;
  const lines = cutInLines(def);
  return used < MAX_CUT_INS ? (lines[used % lines.length] ?? null) : null;
}

export function recordCutIn(state: SessionState, index: number, line: string): SessionState {
  return {
    ...state,
    turns: state.turns.map((turn) => {
      if (turn.index !== index) return turn;
      const text = `${line} ${turn.prospect.text}`.trim();
      return { ...turn, cutIn: true, prospect: { ...turn.prospect, text } };
    }),
  };
}

export function replyText(def: InterviewDefinition | null | undefined, turn: CallTurn): string {
  const { text } = turn.prospect;
  if (!def || !turn.cutIn) return text;
  const line = cutInLines(def).find((entry) => text.startsWith(entry));
  return line ? text.slice(line.length).trim() : text;
}

export function repliesOnly(def: InterviewDefinition, turns: CallTurn[]): CallTurn[] {
  return turns.map((turn) => ({
    ...turn,
    prospect: { ...turn.prospect, text: replyText(def, turn) },
  }));
}
