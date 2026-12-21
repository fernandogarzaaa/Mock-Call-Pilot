import type { Synthesizer, VoiceChoice } from "../types/index.ts";

/** A soft tone whose length tracks the line: 8 kHz mono 16-bit PCM. Audible on purpose,
 *  so demo and browser tests can prove playback and recording mix actually happened. */
const SAMPLE_RATE = 8000;
const HEADER_BYTES = 44;

function buildToneWav(line: string): Uint8Array {
  const seconds = Math.min(4, Math.max(0.3, line.length * 0.045));
  const SAMPLES = Math.round(SAMPLE_RATE * seconds);
  const DATA_BYTES = SAMPLES * 2;
  const bytes = new Uint8Array(HEADER_BYTES + DATA_BYTES);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + DATA_BYTES, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, DATA_BYTES, true);
  for (let i = 0; i < SAMPLES; i++) {
    const fade = Math.min(1, i / 400, (SAMPLES - i) / 400);
    const sample = Math.round(0.3 * fade * 32767 * Math.sin((2 * Math.PI * 220 * i) / SAMPLE_RATE));
    view.setInt16(HEADER_BYTES + i * 2, sample, true);
  }
  return bytes;
}

/** Test and demo voice: a tone, so the page exercises real playback with no vendor call. */
export class FakeSynthesizer implements Synthesizer {
  async synthesize(
    text: string,
    _voice?: VoiceChoice,
  ): Promise<{ audio: Uint8Array; mime: string }> {
    return { audio: buildToneWav(text), mime: "audio/wav" };
  }
}
