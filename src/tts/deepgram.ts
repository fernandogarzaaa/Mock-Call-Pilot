import type { Synthesizer, VoiceChoice } from "../types/index.ts";
import { SynthesizeError } from "../types/index.ts";

const ENDPOINT = "https://api.deepgram.com/v1/speak";
const TIMEOUT_MS = 10_000;

/** Deepgram Aura TTS. REST speak endpoint, mp3 out. */
export class DeepgramSynthesizer implements Synthesizer {
  private readonly apiKey: string;
  private readonly maleModel: string;
  private readonly femaleModel: string;

  constructor(apiKey: string, maleModel = "aura-2-orpheus-en", femaleModel = "aura-2-thalia-en") {
    this.apiKey = apiKey;
    this.maleModel = maleModel;
    this.femaleModel = femaleModel;
  }

  async synthesize(
    text: string,
    voice: VoiceChoice = "male",
  ): Promise<{ audio: Uint8Array; mime: string }> {
    if (text.trim() === "") throw new SynthesizeError("tts_error", "empty text");
    const model = voice === "female" ? this.femaleModel : this.maleModel;
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await fetch(`${ENDPOINT}?model=${encodeURIComponent(model)}&encoding=mp3`, {
          method: "POST",
          headers: {
            authorization: `Token ${this.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ text }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (err) {
        const detail = err instanceof Error ? `${err.name}: ${err.message}` : "request failed";
        throw new SynthesizeError("tts_error", detail);
      }
      if ((res.status === 429 || res.status >= 500) && attempt === 0) {
        const wait = Math.min(Number(res.headers.get("retry-after") ?? 1) * 1000 || 1000, 2000);
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      break;
    }
    if (!res.ok) {
      const reason = (await res.text().catch(() => "")).slice(0, 300);
      throw new SynthesizeError("tts_error", `Deepgram answered ${res.status}: ${reason}`);
    }
    const audio = new Uint8Array(await res.arrayBuffer());
    if (audio.byteLength === 0) throw new SynthesizeError("tts_error", "empty audio");
    return { audio, mime: "audio/mpeg" };
  }
}
