import type { Synthesizer, VoiceChoice } from "../types/index.ts";
import { SynthesizeError } from "../types/index.ts";
import { errorDetail, fetchWithOneRetry, isTimeout } from "../vendor/fetch.ts";

const ENDPOINT = "https://api.deepgram.com/v1/speak";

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
    try {
      res = await fetchWithOneRetry(`${ENDPOINT}?model=${encodeURIComponent(model)}&encoding=mp3`, {
        method: "POST",
        headers: { authorization: `Token ${this.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
    } catch (err) {
      throw new SynthesizeError(isTimeout(err) ? "tts_timeout" : "tts_error", errorDetail(err));
    }
    if (!res.ok) {
      const reason = (await res.text().catch(() => "")).slice(0, 300);
      throw new SynthesizeError("tts_error", `Deepgram answered ${res.status}: ${reason}`);
    }
    let audio: Uint8Array;
    try {
      audio = new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      throw new SynthesizeError(isTimeout(err) ? "tts_timeout" : "tts_error", errorDetail(err));
    }
    if (audio.byteLength === 0) throw new SynthesizeError("tts_error", "empty audio");
    return { audio, mime: "audio/mpeg" };
  }
}
