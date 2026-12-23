import { createHash } from "node:crypto";
import type { Synthesizer, VoiceChoice } from "../types/index.ts";

/**
 * Bounded in-memory cache over a synthesizer. Finite lines (script, objections,
 * opening, closing, final confirmation) repeat across candidates, so caching by
 * voice plus text removes their synthesis latency and vendor rate-limit exposure
 * after the first use. The model is fixed per synthesizer instance, so it is part
 * of the instance identity; the key still hashes voice and text. Failures are
 * never cached. Eviction is oldest-first.
 */
export class CachedSynthesizer implements Synthesizer {
  readonly #inner: Synthesizer;
  readonly #maxEntries: number;
  readonly #cache = new Map<string, { audio: Uint8Array; mime: string }>();

  readonly #pending = new Map<string, Promise<{ audio: Uint8Array; mime: string }>>();

  constructor(inner: Synthesizer, maxEntries = 256) {
    this.#inner = inner;
    this.#maxEntries = maxEntries;
  }

  async synthesize(
    text: string,
    voice: VoiceChoice = "male",
  ): Promise<{ audio: Uint8Array; mime: string }> {
    const key = createHash("sha256").update(`${voice}:${text}`).digest("hex");
    const hit = this.#cache.get(key);
    if (hit) {
      // Refresh recency.
      this.#cache.delete(key);
      this.#cache.set(key, hit);
      return hit;
    }
    const joined = this.#pending.get(key);
    if (joined) return joined;
    const work = this.#inner.synthesize(text, voice).finally(() => this.#pending.delete(key));
    this.#pending.set(key, work);
    const result = await work;
    this.#cache.set(key, result);
    while (this.#cache.size > this.#maxEntries) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) break;
      this.#cache.delete(oldest);
    }
    return result;
  }
}
