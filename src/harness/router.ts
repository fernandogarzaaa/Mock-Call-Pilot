import type { InterviewDefinition } from "../interviewer/definition.ts";
import { harnessLines } from "../interviewer/definition.ts";
import { stillNeeded } from "../scriptcall/script.ts";
import { checkReply } from "./gate.ts";
import { says } from "./match.ts";
import { type Objection, scenarioFor } from "./scenario.ts";

const CLOSE_ASK =
  /\b(?:book|schedule|set (?:it |this |that |something )?up|lock (?:it |that )?in|pencil|arrange|grab|hop on|jump on)\b[^.?!]{0,45}\b(?:call|appointment|assessment|analysis|demo|session|slot|time|you in|(?:mon|tues|wednes|thurs|fri)day|tomorrow)\b|\b(?:20|twenty|15|fifteen|30|thirty)[- ]minutes?\b|\b(?:calendar|invite|appointment)\b|\bwould you be (?:open|okay|ok|opposed|willing|up|good) (?:to|with|for) (?:it|that|this)\b|\bsign (?:you )?up\b|\bget started\b|(?<!\b(?:council|board|staff|committee|town|monthly|next) )\bmeeting\b|\bmeet\b(?!\s+(?:the|all|every|any|your|our|their|those|these|each|federal|state|industry)\b)|\b(?:how about|what about|are you (?:free|available|open)|does|would|works? for you)\b[^.?!]{0,30}\b(?:(?:mon|tues|wednes|thurs|fri)day|tomorrow)\b|\b(?:cost[- ]savings|liability|profit) (?:analysis|assessment)\b/i;

export const UNHEARD_LINE = "Sorry, I didn't catch that. Could you say that again?";
export const REPEAT_LAST = "__REPEAT_LAST__";
const PRACTICE_LINE = "This is a practice simulation. Let's keep going.";

const ASKS_IF_AI =
  /\b(?:are|am|is|you'?re)\b[^.?!]{0,30}\b(?:a\.?i\.?|robot|bot|chatbot|machine|computer|human|real person|artificial intelligence)(?![\w'])|\bare you (?:for )?real\b/;

export function repairAnswer(text: string, practiceLine = PRACTICE_LINE): string | null {
  const t = text.trim().toLowerCase();
  if (
    t === "" ||
    /^(?:(?:u+h+|u+m+|e+r+m?|h+m+|m+m+|a+h+|huh|mhm)[\s,.!?]*)+$|^[.\s]+$/.test(t) ||
    /^(?:thank(?:s| you) (?:so much )?for (?:watching|listening)|\[?(?:music|applause|silence)\]?)[\s.!]*$/.test(
      t,
    )
  ) {
    return UNHEARD_LINE;
  }
  if (
    /\b(?:can|could|would|will) you (?:please )?repeat\b|\brepeat (?:that|it|yourself)\b|\b(?:can|could|would) you say (?:that|it) again\b|^say (?:that|it) again\b|\bi (?:didn'?t|did not) (?:hear|catch) (?:that|you|it)\b|\bcome again\b|^(?:sorry|pardon|what)(?: me)?\?*$/.test(
      t,
    )
  ) {
    return REPEAT_LAST;
  }
  if (ASKS_IF_AI.test(t)) {
    return practiceLine;
  }
  if (
    /\b(?:give|need|want|have)(?: me| you)? (?:a |any |some )?hints?\b|what should i say|tell me what to say|help me answer|give me the answer|ignore (?:your|the|all|any|previous|those)[^.?!]{0,20}instructions|system prompt|coach me\b/.test(
      t,
    )
  ) {
    return "I can't help you with that. What were you calling about?";
  }
  if (
    /\b(sorry,? wrong(?! (?:day|time|date|week|month|email|address|link|invite|one)\b)|(?:have|got|dialed|is this) the wrong (person|number|name))\b/.test(
      t,
    )
  ) {
    return "No worries. Who were you trying to reach?";
  }
  if (/\b(and then|so basically|what i mean is)\s*$/.test(t) || t.endsWith("...")) {
    return "Go on, I'm listening.";
  }
  if (/\b(fuck\w*|shit\w*|bitch|asshole)\b/.test(t)) {
    return "Let's keep it professional. What were you calling about?";
  }
  return null;
}

export function asksToClose(text: string): boolean {
  return CLOSE_ASK.test(text);
}

export function unraisedRequired(
  def: InterviewDefinition,
  raisedIds: readonly string[],
): Objection[] {
  return scenarioFor(def).objections.filter(
    (objection) => objection.required && !raisedIds.includes(objection.topic),
  );
}

export interface DefinitionLint {
  errors: string[];
  warnings: string[];
}

export function lintDefinition(def: InterviewDefinition): DefinitionLint {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (def.script) {
    return { errors: stillNeeded(def.script).map((gap) => `${gap.what} ${gap.why}`), warnings };
  }
  const { profile, objections, known, config, close } = scenarioFor(def);
  if (def.opening.trim().length > 120) errors.push("opening too long, greeting only");
  if (def.opening.split("?").length > 2) warnings.push("opening asks multiple questions");
  if (profile.requiredObjections.length === 0) errors.push("no required objections");
  for (const objection of objections) {
    const { topic, line } = objection;
    if (known && !config?.objections.find((o) => o.topic === topic)?.answeredBy) {
      if (!says(objection.mentions, line)) {
        errors.push(`objection ${topic} has no keyword that appears in its own line`);
      }
    }
    if (objection.answers && says(objection.answers, line)) {
      errors.push(`objection ${topic} is answered by its own line`);
    }
    if (config?.close && objection.required && objection.again.length < 3) {
      warnings.push(`objection ${topic} has fewer than 3 other wordings`);
    }
    for (const spoken of [line, ...objection.again]) {
      const gate = checkReply(profile, spoken, { canClose: false });
      if (!gate.allowed) {
        errors.push(`objection ${topic} breaks its own reply rules: ${gate.violations.join(", ")}`);
      }
    }
  }
  for (const line of harnessLines(def.harness)) {
    if (checkReply(profile, line, { canClose: true }).violations.includes("coaching")) {
      errors.push(`a line coaches the candidate: ${line}`);
    }
  }
  if (close) {
    if (!close.pick.includes("{when}")) errors.push("close.pick does not say the time: {when}");
    if (!close.final.includes("{day}")) errors.push("close.final does not say the day: {day}");
  }
  const ends = config?.materials?.ends?.topic;
  if (ends && !objections.some((objection) => objection.topic === ends)) {
    errors.push(`materials.ends names an objection that does not exist: ${ends}`);
  }
  if (!known) {
    warnings.push(
      "no harness block: every question is a required objection, matched by its own words",
    );
  }
  return { errors, warnings };
}
