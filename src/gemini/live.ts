import { spawn } from "node:child_process";
import { GoogleGenAI, Modality } from "@google/genai";
import type { GeneratorClient } from "../prospect/claude.ts";
import type { Synthesizer, Transcriber, VoiceChoice } from "../types/index.ts";
import { SynthesizeError, TranscribeError } from "../types/index.ts";

export interface GeminiLiveOptions {
  project: string;
  location?: string;
  textLocation?: string;
  model?: string;
  textModel?: string;
  maleVoice?: string;
  femaleVoice?: string;
}

interface LiveMessage {
  serverContent?: {
    inputTranscription?: { text?: string };
    outputTranscription?: { text?: string };
    modelTurn?: { parts?: { text?: string; inlineData?: { data?: string } }[] };
    turnComplete?: boolean;
    interrupted?: boolean;
  };
  setupComplete?: unknown;
}

interface LiveSession {
  sendClientContent(params: unknown): void;
  sendRealtimeInput(params: unknown): void;
  close(): void;
}

export type LiveConnect = (params: {
  model: string;
  config: Record<string, unknown>;
  callbacks: {
    onmessage(message: LiveMessage): void;
    onerror?(event: { error?: unknown; message?: string }): void;
    onclose?(event: { code?: number; reason?: string }): void;
  };
}) => Promise<LiveSession>;

export class GeminiLive {
  readonly model: string;
  readonly #textModel: string;
  readonly #ai: GoogleGenAI;
  readonly #textAi: GoogleGenAI;
  readonly #connect: LiveConnect;
  readonly #maleVoice: string;
  readonly #femaleVoice: string;

  constructor(options: GeminiLiveOptions, connect?: LiveConnect) {
    this.model = options.model || "gemini-3.8-live";
    this.#textModel = options.textModel || "gemini-3.8-flash";
    // Vertex AI with service-account ADC. No API key. Live and structured text
    // have different region support, so each gets its own regional client.
    this.#ai = new GoogleGenAI({
      vertexai: true,
      project: options.project,
      location: options.location || "asia-south1",
    });
    this.#textAi = new GoogleGenAI({
      vertexai: true,
      project: options.project,
      location: options.textLocation || "us",
    });
    this.#maleVoice = options.maleVoice || "Puck";
    this.#femaleVoice = options.femaleVoice || "Kore";
    if (connect) {
      this.#connect = connect;
    } else {
      this.#connect = (params) => this.#ai.live.connect(params as never) as Promise<LiveSession>;
    }
  }

  async #run(
    config: Record<string, unknown>,
    send: (session: LiveSession) => void,
    timeoutMs: number,
  ): Promise<{ text: string; input: string; output: string; audio: Uint8Array }> {
    return await new Promise((resolve, reject) => {
      let session: LiveSession | undefined;
      let settled = false;
      let text = "";
      let input = "";
      let output = "";
      const chunks: Uint8Array[] = [];
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          session?.close();
        } catch {}
        if (error) reject(error);
        else {
          const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
          const audio = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) {
            audio.set(chunk, offset);
            offset += chunk.byteLength;
          }
          resolve({ text: text.trim(), input: input.trim(), output: output.trim(), audio });
        }
      };
      const timer = setTimeout(() => finish(new Error("gemini_live_timeout")), timeoutMs);
      this.#connect({
        model: this.model,
        config,
        callbacks: {
          onmessage: (message) => {
            const content = message.serverContent;
            if (content?.inputTranscription?.text) input += content.inputTranscription.text;
            if (content?.outputTranscription?.text) output += content.outputTranscription.text;
            for (const part of content?.modelTurn?.parts ?? []) {
              if (part.text) text += part.text;
              if (part.inlineData?.data) chunks.push(Buffer.from(part.inlineData.data, "base64"));
            }
            if (content?.turnComplete) finish();
          },
          onerror: (event) =>
            finish(new Error(`gemini_live_error:${event.message || String(event.error || "")}`)),
          onclose: (event) => {
            if (!settled) {
              finish(new Error(`gemini_live_closed:${event.code ?? ""}:${event.reason ?? ""}`));
            }
          },
        },
      })
        .then((opened) => {
          session = opened;
          if (settled) {
            opened.close();
            return;
          }
          send(opened);
        })
        .catch((error: unknown) =>
          finish(error instanceof Error ? error : new Error(String(error))),
        );
    });
  }

  /** Structured Gemini text model. Live models are audio-only and do not support schemas. */
  async askJson(
    system: string,
    message: string,
    schema: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<string> {
    const response = await this.#textAi.models.generateContent({
      model: this.#textModel,
      contents: message,
      config: {
        systemInstruction: system,
        responseMimeType: "application/json",
        responseJsonSchema: schema,
        temperature: 0.2,
        abortSignal: AbortSignal.timeout(timeoutMs),
      },
    });
    return (response.text ?? "").trim();
  }

  async transcribePcm(pcm: Uint8Array): Promise<string> {
    const result = await this.#run(
      {
        responseModalities: [Modality.AUDIO],
        systemInstruction:
          "You are a transcription service. Listen to the user audio. Reply with only the word Okay. Never answer the content.",
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: this.#maleVoice } },
        },
      },
      (session) => {
        for (let offset = 0; offset < pcm.byteLength; offset += 6400) {
          session.sendRealtimeInput({
            audio: {
              data: Buffer.from(pcm.subarray(offset, offset + 6400)).toString("base64"),
              mimeType: "audio/pcm;rate=16000",
            },
          });
        }
        session.sendRealtimeInput({ audioStreamEnd: true });
      },
      30000,
    );
    return result.input;
  }

  async speak(text: string, voice: VoiceChoice = "male"): Promise<Uint8Array> {
    const result = await this.#run(
      {
        responseModalities: [Modality.AUDIO],
        systemInstruction:
          "Speak the user's text exactly as written, once. Add nothing, omit nothing, do not repeat any sentence.",
        outputAudioTranscription: {},
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: voice === "female" ? this.#femaleVoice : this.#maleVoice,
            },
          },
        },
      },
      (session) =>
        session.sendClientContent({
          turns: [{ role: "user", parts: [{ text }] }],
          turnComplete: true,
        }),
      30000,
    );
    if (result.audio.byteLength === 0) throw new Error("gemini_live_empty_audio");
    return wav24k(result.audio);
  }
}

export function wav24k(pcm: Uint8Array): Uint8Array {
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const ascii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) header[offset + i] = value.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + pcm.byteLength, true);
  ascii(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 24000, true);
  view.setUint32(28, 48000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, pcm.byteLength, true);
  const wav = new Uint8Array(44 + pcm.byteLength);
  wav.set(header);
  wav.set(pcm, 44);
  return wav;
}

async function decodePcm(audio: Uint8Array): Promise<Uint8Array> {
  return await new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", [
      "-v",
      "error",
      "-i",
      "pipe:0",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-f",
      "s16le",
      "pipe:1",
    ]);
    const chunks: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`ffmpeg_${code}:${stderr.slice(0, 200)}`));
    });
    child.stdin.end(audio);
  });
}

export class GeminiTranscriber implements Transcriber {
  readonly #live: GeminiLive;
  constructor(live: GeminiLive) {
    this.#live = live;
  }
  async transcribe(audio: Uint8Array): Promise<string> {
    try {
      return await this.#live.transcribePcm(await decodePcm(audio));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new TranscribeError(detail.includes("timeout") ? "stt_timeout" : "stt_error", detail);
    }
  }
}

export class GeminiSynthesizer implements Synthesizer {
  readonly #live: GeminiLive;
  constructor(live: GeminiLive) {
    this.#live = live;
  }
  async synthesize(text: string, voice: VoiceChoice = "male") {
    if (!text.trim()) throw new SynthesizeError("tts_error", "empty text");
    try {
      return { audio: await this.#live.speak(text, voice), mime: "audio/wav" };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new SynthesizeError(detail.includes("timeout") ? "tts_timeout" : "tts_error", detail);
    }
  }
}

/** Adapter reusing every existing prompt, schema, parser, scorer and harness rule. */
export function geminiGeneratorClient(live: GeminiLive): GeneratorClient {
  return {
    beta: {
      messages: {
        create: async (params, options) => {
          const system = Array.isArray(params.system)
            ? params.system.map((part) => ("text" in part ? part.text : "")).join("\n")
            : String(params.system ?? "");
          const message = params.messages
            .map((item) =>
              typeof item.content === "string" ? item.content : JSON.stringify(item.content),
            )
            .join("\n");
          const schema =
            (params.output_config?.format as { schema?: Record<string, unknown> } | undefined)
              ?.schema ?? {};
          const text = await live.askJson(system, message, schema, options.timeout);
          return { stop_reason: "end_turn", content: [{ type: "text", text }] };
        },
      },
    },
  } as GeneratorClient;
}
