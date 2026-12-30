import { harnessEnabled } from "../harness/gate.ts";
import { scenarioFor } from "../harness/scenario.ts";
import type { InterviewDefinition } from "../interviewer/definition.ts";
import { cutInLines, scriptedLines, silenceLines } from "../interviewer/interject.ts";
import type { ScriptConfig, Synthesizer, VoiceChoice } from "../types/index.ts";
import { speechChunks, splitSpeechText } from "./chunk.ts";

export function warmLines(
  script: ScriptConfig,
  definitions: Iterable<InterviewDefinition>,
  harnessDefinitions: string | undefined,
): string[] {
  const lines = new Set<string>();
  const add = (texts: string[], def?: InterviewDefinition) => {
    const lead = harnessEnabled(harnessDefinitions, def?.id);
    for (const text of texts) {
      const parts = lead
        ? speechChunks(text, def ? scriptedLines(def) : [])
        : splitSpeechText(text);
      for (const part of parts) lines.add(part);
    }
  };
  add([
    ...script.lines
      .filter((line) => line.id === "d1.hello" || line.endsCall !== undefined)
      .map((line) => line.text),
    script.fallbackLine.text,
  ]);
  for (const def of definitions) {
    if (def.demo) continue;
    const first = def.mode === "interviewer" ? def.questions[0] : undefined;
    add([first ? `${def.opening} ${first.text}` : def.opening, def.closing], def);
  }
  return [...lines];
}

const MAX_CALL_LINES = 40;

export function callLines(def: InterviewDefinition): string[] {
  const { harness } = def;
  const close = harness?.close;
  const required = scenarioFor(def).objections.filter((objection) => objection.required);
  const likely = [
    harness?.pickup?.casual,
    harness?.pickup?.formal,
    harness?.intro,
    ...required.map((objection) => objection.line),
    ...(close
      ? [
          close.agree,
          close.pick,
          close.invite.confirm,
          close.invite.noted,
          close.final,
          close.goodbye,
        ]
      : [def.closing]),
    ...cutInLines(def),
    ...silenceLines(def),
    ...(harness?.facts?.map((fact) => fact.line) ?? []),
    ...required.flatMap((objection) => objection.again.slice(0, 1)),
  ];
  const scripted = scriptedLines(def);
  const chunks = likely
    .filter((line) => line !== undefined && !line.includes("{"))
    .flatMap((line) => speechChunks(line as string, scripted));
  return [...new Set(chunks)].slice(0, MAX_CALL_LINES);
}

const GIVE_UP_AFTER = 3;

export async function warmVoice(
  synthesizer: Synthesizer,
  lines: string[],
  voices: readonly VoiceChoice[] = ["male", "female"],
): Promise<number> {
  let warmed = 0;
  let failedInARow = 0;
  for (const line of lines) {
    for (const voice of voices) {
      try {
        await synthesizer.synthesize(line, voice);
        warmed++;
        failedInARow = 0;
      } catch {
        if (++failedInARow >= GIVE_UP_AFTER) return warmed;
      }
    }
  }
  return warmed;
}
