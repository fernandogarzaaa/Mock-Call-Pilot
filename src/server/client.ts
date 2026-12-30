import type { CallTurn, SessionState, Transcript } from "../types/index.ts";
import { callGlance, isSilent } from "./glance.ts";

/** One exchange as a client reads it: what was said, and nothing the app thought of it. */
export interface ClientTurn {
  index: number;
  clientMs: number;
  candidateText: string;
  prospect: { text: string };
}

/**
 * All a client's page is drawn from. It is built field by field, so a score, a verdict or a
 * reason added to a call later stays off the page until somebody puts it here.
 */
export interface ClientCall {
  id: string;
  name: string;
  startedAt: string;
  interviewer: boolean;
  lengthMs: number | null;
  turns: ClientTurn[];
  marks: { turnIndex: number; speaker: "candidate" | "prospect"; startMs: number }[];
}

/** Missing words never say why: the reason can read as a mark against the candidate. */
function candidateWords(turn: CallTurn): string {
  if (turn.candidateText !== "" || isSilent(turn)) return turn.candidateText;
  return turn.index === 0 && turn.fallbackCause === undefined ? "" : "[not transcribed]";
}

const clientTurn = (turn: CallTurn): ClientTurn => ({
  index: turn.index,
  clientMs: turn.clientMs,
  candidateText: candidateWords(turn),
  prospect: { text: turn.prospect.text },
});

export const clientCall = (state: SessionState): ClientCall => ({
  id: state.id,
  name: state.name,
  startedAt: state.startedAt,
  interviewer: state.interview !== undefined && state.interview.mode !== "mock-call",
  lengthMs: callGlance(state).lengthMs,
  turns: state.turns.map(clientTurn),
  marks: (state.manifest ?? []).map(({ turnIndex, speaker, startMs }) => ({
    turnIndex,
    speaker,
    startMs,
  })),
});

export const clientTranscript = ({ id, name, startedAt, endedAt, turns }: Transcript) => ({
  id,
  name,
  startedAt,
  endedAt,
  turns: turns.map(clientTurn),
});
