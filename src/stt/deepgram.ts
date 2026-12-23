import type { Transcriber } from "../types/index.ts";
import { TranscribeError } from "../types/index.ts";
import { errorDetail, fetchWithOneRetry, isTimeout } from "../vendor/fetch.ts";

const ENDPOINT = "https://api.deepgram.com/v1/listen";

/** Deepgram Nova STT, pre-recorded REST. No daily request cap like Groq free tier. */
export class DeepgramTranscriber implements Transcriber {
  private readonly apiKey: string;
  private readonly model: string;

  constructor(apiKey: string, model = "nova-3") {
    this.apiKey = apiKey;
    this.model = model;
  }

  async transcribe(audio: Uint8Array, mime: string): Promise<string> {
    const params = new URLSearchParams({
      model: this.model,
      language: "en",
      smart_format: "true",
      punctuate: "true",
    });
    let res: Response;
    try {
      res = await fetchWithOneRetry(`${ENDPOINT}?${params}`, {
        method: "POST",
        headers: {
          authorization: `Token ${this.apiKey}`,
          "content-type": mime.split(";")[0]?.trim() || "audio/webm",
        },
        body: new Uint8Array(audio),
      });
    } catch (err) {
      throw new TranscribeError(isTimeout(err) ? "stt_timeout" : "stt_error", errorDetail(err));
    }
    if (!res.ok) {
      const reason = (await res.text().catch(() => "")).slice(0, 300);
      throw new TranscribeError("stt_error", `Deepgram answered ${res.status}: ${reason}`);
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch (err) {
      throw new TranscribeError(isTimeout(err) ? "stt_timeout" : "stt_error");
    }
    const text = (
      body as {
        results?: { channels?: { alternatives?: { transcript?: unknown }[] }[] };
      } | null
    )?.results?.channels?.[0]?.alternatives?.[0]?.transcript;
    if (typeof text !== "string") throw new TranscribeError("stt_error");
    return text.trim();
  }
}

/** Primary transcriber with a fallback on vendor error. Empty text is not an error:
 *  silence stays silence and never burns the fallback quota. */
export class FallbackTranscriber implements Transcriber {
  private readonly primary: Transcriber;
  private readonly fallback: Transcriber;
  private readonly primaryName: string;
  private readonly fallbackName: string;

  constructor(
    primary: Transcriber,
    fallback: Transcriber,
    primaryName = "primary",
    fallbackName = "fallback",
  ) {
    this.primary = primary;
    this.fallback = fallback;
    this.primaryName = primaryName;
    this.fallbackName = fallbackName;
  }

  async transcribe(audio: Uint8Array, mime: string): Promise<string> {
    try {
      return await this.primary.transcribe(audio, mime);
    } catch (err) {
      console.info(
        JSON.stringify({
          event: "stt_fallback",
          from: this.primaryName,
          to: this.fallbackName,
          detail: err instanceof TranscribeError ? (err.detail ?? err.kind) : "stt_error",
        }),
      );
      return this.fallback.transcribe(audio, mime);
    }
  }
}
