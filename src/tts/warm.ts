import { harnessEnabled } from "../harness/gate.ts";
import type { InterviewDefinition } from "../interviewer/definition.ts";
import type { ScriptConfig, Synthesizer } from "../types/index.ts";
import { splitSpeechText } from "./chunk.ts";

export function warmLines(
  script: ScriptConfig,
  definitions: Iterable<InterviewDefinition>,
  harnessDefinitions: string | undefined,
): string[] {
  const lines = new Set<string>();
  const add = (texts: string[], id?: string) => {
    const lead = harnessEnabled(harnessDefinitions, id);
    for (const text of texts) {
      for (const part of splitSpeechText(text, undefined, lead)) lines.add(part);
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
    add([first ? `${def.opening} ${first.text}` : def.opening, def.closing], def.id);
  }
  return [...lines];
}

const GIVE_UP_AFTER = 3;

export async function warmVoice(synthesizer: Synthesizer, lines: string[]): Promise<number> {
  let warmed = 0;
  let failedInARow = 0;
  for (const line of lines) {
    for (const voice of ["male", "female"] as const) {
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
