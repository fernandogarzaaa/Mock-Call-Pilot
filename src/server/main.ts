import { randomBytes } from "node:crypto";
import { serve } from "@hono/node-server";
import { loadConfig } from "../config/load.ts";
import { readinessProblems } from "../config/readiness.ts";
import {
  GeminiLive,
  GeminiSynthesizer,
  GeminiTranscriber,
  geminiGeneratorClient,
} from "../gemini/live.ts";
import { loadDefinitions } from "../interviewer/definition.ts";
import { FakeInterviewer, type Interviewer } from "../interviewer/engine.ts";
import { type DefinitionGenerator, UnavailableGenerator } from "../interviewer/generate.ts";
import { type Scorer, UnavailableScorer } from "../interviewer/score.ts";
import { ClaudePicker } from "../picker/claude.ts";
import { FakePicker } from "../picker/fake.ts";
import { systemPrompt } from "../picker/prompt.ts";
import type { AskAi } from "../scriptcall/ai.ts";
import { ScriptScorer } from "../scriptcall/assess.ts";
import { buildStorage, type Env, requireEnv } from "../storage/build.ts";
import { DeepgramTranscriber, FallbackTranscriber } from "../stt/deepgram.ts";
import { FakeTranscriber } from "../stt/fake.ts";
import { GroqTranscriber } from "../stt/groq.ts";
import { ScribeTranscriber } from "../stt/scribe.ts";
import { CachedSynthesizer } from "../tts/cache.ts";
import { DeepgramSynthesizer } from "../tts/deepgram.ts";
import { FakeSynthesizer } from "../tts/fake.ts";
import { GroqSynthesizer } from "../tts/groq.ts";
import { warmLines, warmVoice } from "../tts/warm.ts";
import type { LinePicker, ResolvedConfig, Synthesizer, Transcriber } from "../types/index.ts";
import { ConfigError } from "../types/index.ts";
import { buildApp } from "./app.ts";
import { startMaintenance } from "./services.ts";

function geminiLive(env: Env): GeminiLive {
  return new GeminiLive({
    project: requireEnv(env, "GOOGLE_CLOUD_PROJECT"),
    location: env.GEMINI_LOCATION || "asia-south1",
    textLocation: env.GEMINI_TEXT_LOCATION || "us",
    model: env.GEMINI_LIVE_MODEL || "gemini-3.8-live",
    textModel: env.GEMINI_TEXT_MODEL || "gemini-3.8-flash",
    transcribeModel: env.GEMINI_TRANSCRIBE_MODEL,
    ttsModel: env.GEMINI_TTS_MODEL,
    maleVoice: env.GEMINI_VOICE_MALE,
    femaleVoice: env.GEMINI_VOICE_FEMALE,
  });
}
function buildTranscriber(env: Env): Transcriber {
  if (env.STT === "gemini") return new GeminiTranscriber(geminiLive(env));
  if (env.STT === "fake") return new FakeTranscriber();
  if (env.STT === "deepgram") {
    const primary = new DeepgramTranscriber(
      requireEnv(env, "DEEPGRAM_API_KEY"),
      env.DEEPGRAM_STT_MODEL || "nova-3",
    );
    if (!env.GROQ_API_KEY) return primary;
    return new FallbackTranscriber(
      primary,
      new GroqTranscriber(env.GROQ_API_KEY, env.GROQ_STT_MODEL || "whisper-large-v3-turbo"),
      "deepgram",
      "groq",
    );
  }
  if (env.STT === "groq") {
    return new GroqTranscriber(
      requireEnv(env, "GROQ_API_KEY"),
      env.GROQ_STT_MODEL || "whisper-large-v3-turbo",
    );
  }
  return new ScribeTranscriber(
    requireEnv(env, "ELEVENLABS_API_KEY"),
    env.SCRIBE_MODEL || "scribe_v1",
  );
}

function buildSynthesizer(env: Env): Synthesizer {
  if (env.TTS === "gemini") return new CachedSynthesizer(new GeminiSynthesizer(geminiLive(env)));
  if (env.TTS === "deepgram") {
    return new CachedSynthesizer(
      new DeepgramSynthesizer(
        requireEnv(env, "DEEPGRAM_API_KEY"),
        env.DEEPGRAM_TTS_MODEL || "aura-2-orpheus-en",
        env.DEEPGRAM_TTS_MODEL_FEMALE || "aura-2-thalia-en",
      ),
    );
  }
  if (env.TTS === "groq") {
    return new CachedSynthesizer(
      new GroqSynthesizer(
        requireEnv(env, "GROQ_API_KEY"),
        env.GROQ_TTS_MODEL || "canopylabs/orpheus-v1-english",
        env.GROQ_TTS_VOICE || "troy",
        env.GROQ_TTS_VOICE_FEMALE || "autumn",
      ),
    );
  }
  return new FakeSynthesizer();
}

async function buildPicker(env: Env, config: ResolvedConfig): Promise<LinePicker> {
  if (env.PROSPECT === "generative") {
    const { ClaudeGenerator } = await import("../prospect/claude.ts");
    const { generatorSystemPrompt } = await import("../prospect/prompt.ts");
    if (env.AI_PROVIDER === "gemini")
      return new ClaudeGenerator(
        geminiGeneratorClient(geminiLive(env)),
        env.GEMINI_LIVE_MODEL || "gemini-3.8-live",
        "low",
        generatorSystemPrompt(config.script),
      );
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const client = new Anthropic({ apiKey: requireEnv(env, "ANTHROPIC_API_KEY") });
    return new ClaudeGenerator(
      client,
      env.PICKER_MODEL || "claude-opus-5-5",
      env.PICKER_EFFORT || "low",
      generatorSystemPrompt(config.script),
    );
  }
  if (env.PICKER === "fake") return new FakePicker(config.script);
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic({ apiKey: requireEnv(env, "ANTHROPIC_API_KEY") });
  return new ClaudePicker(
    client,
    env.PICKER_MODEL || "claude-opus-5-5",
    env.PICKER_EFFORT || "low",
    systemPrompt(config.script),
  );
}

/**
 * Interviewer and scorer share the Anthropic key with the prospect. Without a key the
 * interview still runs on seeded probes and the scorecard reports itself unavailable,
 * so demo mode never needs a key and a missing key never breaks a call.
 */
async function buildInterviewer(env: Env): Promise<{
  interviewer: Interviewer;
  scorer: Scorer;
  generator: DefinitionGenerator;
  ai?: AskAi;
}> {
  if (env.AI_PROVIDER === "gemini") {
    const { claudeAi, ClaudeDefinitionGenerator, ClaudeInterviewer, ClaudeScorer } = await import(
      "../interviewer/claude.ts"
    );
    const client = geminiGeneratorClient(geminiLive(env));
    const model = env.GEMINI_LIVE_MODEL || "gemini-3.8-live";
    const ai = claudeAi(client, model, model);
    return {
      ai,
      interviewer: new ClaudeInterviewer(client, model, "low"),
      scorer: new ScriptScorer(ai, new ClaudeScorer(client, model, "low")),
      generator: new ClaudeDefinitionGenerator(client, model, "low"),
    };
  }
  if (!env.ANTHROPIC_API_KEY) {
    return {
      interviewer: new FakeInterviewer(),
      scorer: new UnavailableScorer(),
      generator: new UnavailableGenerator(),
    };
  }
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const { claudeAi, ClaudeDefinitionGenerator, ClaudeInterviewer, ClaudeScorer } = await import(
    "../interviewer/claude.ts"
  );
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const model = env.PICKER_MODEL || "claude-opus-5-5";
  const effort = env.PICKER_EFFORT || "low";
  const ai = claudeAi(client, model, env.ANTHROPIC_LIVE_MODEL || model);
  return {
    ai,
    // Live turns can run a faster model. Scoring and generation keep the strong model.
    interviewer: new ClaudeInterviewer(client, env.ANTHROPIC_LIVE_MODEL || model, effort),
    scorer: new ScriptScorer(ai, new ClaudeScorer(client, model, effort)),
    generator: new ClaudeDefinitionGenerator(client, model, effort),
  };
}

async function main(): Promise<void> {
  const env: Env = process.env;
  const config = loadConfig("./config", env);
  const definitions = loadDefinitions(env.DEFINITIONS_DIR || "./config/definitions");
  const { interviewer, scorer, generator, ai } = await buildInterviewer(env);
  const speechSecret = env.SPEECH_SECRET || randomBytes(32).toString("hex");
  const synthesizer = buildSynthesizer(env);
  // Warm the cache with finite lines every candidate hears (opening, fallback, final
  // confirmations) so their first play is not a vendor call. Background, best effort.
  if (env.TTS === "groq" || env.TTS === "deepgram" || env.TTS === "gemini") {
    void warmVoice(
      synthesizer,
      warmLines(config.script, definitions.values(), env.VOICE_HARNESS_DEFINITIONS),
    );
  }
  const problems = readinessProblems(env);
  for (const problem of problems) console.warn(`not ready: ${problem}`);
  const app = buildApp({
    config,
    storage: await buildStorage(env),
    transcriber: buildTranscriber(env),
    synthesizer,
    picker: await buildPicker(env, config),
    speechSecret,
    definitions,
    interviewer,
    scorer,
    adminCode: env.ADMIN_CODE,
    generator,
    voiceHarnessDefinitions: env.VOICE_HARNESS_DEFINITIONS,
    ai,
    aiCalls: env.AI_CALLS,
    reviewerSecret: env.REVIEWER_GRANT_SECRET,
    requireRecordingAuth:
      env.REQUIRE_RECORDING_AUTH === undefined
        ? config.mode === "live"
        : env.REQUIRE_RECORDING_AUTH !== "0",
    practiceTurnsPerDay: Number(env.PRACTICE_TURNS_PER_DAY) || undefined,
    readinessProblems: problems,
    build: {
      commit: env.RENDER_GIT_COMMIT || env.GIT_COMMIT || null,
      stt: env.STT || "scribe",
      tts: env.TTS || "fake",
      prospect:
        env.AI_PROVIDER === "gemini"
          ? "gemini-vertex-live"
          : env.PROSPECT === "generative"
            ? "claude"
            : env.PICKER || "claude",
    },
    onServices: ({ maintenance, worker }) => startMaintenance(maintenance, worker),
  });
  // Bind IPv4 explicitly: with the default dual-stack "::" bind, a port 0 the kernel picks can
  // already be held on 127.0.0.1 by another process, and IPv4 clients then reach that process.
  const server = serve(
    { fetch: app.fetch, port: Number(env.PORT ?? 8080), hostname: "0.0.0.0" },
    (info) => {
      console.log(`listening on ${info.port}`);
    },
  );
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(`Cannot start:\n${error.problems.map((problem) => `  ${problem}`).join("\n")}`);
  } else {
    console.error(error);
  }
  process.exit(1);
});
