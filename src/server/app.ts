import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import type { ReviewerList } from "../config/reviewers.ts";
import type { InterviewDefinition } from "../interviewer/definition.ts";
import type { Interviewer } from "../interviewer/engine.ts";
import type { DefinitionGenerator } from "../interviewer/generate.ts";
import type { Scorer } from "../interviewer/score.ts";
import type { AskAi } from "../scriptcall/ai.ts";
import type {
  LinePicker,
  ResolvedConfig,
  Storage,
  Synthesizer,
  Transcriber,
} from "../types/index.ts";
import { type AppDeps, registerRoutes } from "./routes.ts";
import { messagePage } from "./views.ts";

export interface BuildAppOptions {
  config: ResolvedConfig;
  storage: Storage;
  transcriber: Transcriber;
  synthesizer: Synthesizer;
  picker: LinePicker;
  speechSecret: string;
  now?: () => Date;
  definitions?: Map<string, InterviewDefinition>;
  interviewer?: Interviewer;
  scorer?: Scorer;
  adminCode?: string;
  generator?: DefinitionGenerator;
  voiceHarnessDefinitions?: string;
  ai?: AskAi;
  aiCalls?: string;
  reviewerSecret?: string;
  reviewers?: ReviewerList;
  requireRecordingAuth?: boolean;
  practiceTurnsPerDay?: number;
  readinessProblems?: string[];
  build?: AppDeps["build"];
  onServices?: AppDeps["onServices"];
}

export function buildApp(options: BuildAppOptions): Hono {
  const { config } = options;
  const demo = config.mode === "demo";
  const app = new Hono();

  app.use(
    "/static/*",
    serveStatic({ root: "./public", rewriteRequestPath: (p) => p.replace(/^\/static/, "") }),
  );
  registerRoutes(app, { ...options, now: options.now ?? (() => new Date()) });

  app.notFound(async (c) => {
    if (c.req.path.startsWith("/api/")) return c.json({ error: "not_found" }, 404);
    return c.html(await messagePage("Not found", "There is nothing at this address.", demo), 404);
  });
  app.onError((error, c) => {
    console.error(error);
    return c.json({ error: "internal" }, 500);
  });
  return app;
}
