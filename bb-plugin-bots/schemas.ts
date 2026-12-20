// Tool name lists for each role and the zod schemas of tool and CLI input.

import { z } from "zod";
import type { Target } from "./board.js";

export const START_TOOLS = ["bots_prepare"] as const;
const READ_TOOLS = [
  "bots_overview",
  "bots_facts",
  "bots_node",
  "bots_search",
  "bots_worker_output",
] as const;
export const BOT_TOOLS = [
  "bots_outline",
  "bots_edit_outline",
  ...READ_TOOLS,
  "bots_hint",
  "bots_set_goals",
  "bots_set_constraints",
  "bots_set_context",
  "bots_set_models",
  "bots_configure",
  "bots_ask_user",
  "bots_post",
  "bots_dispatch",
  "bots_prove_goal",
  "bots_todo",
  "bots_steer",
  "bots_stop_intent",
  "bots_answer",
  "bots_integrate",
  "bots_record_fix",
  "bots_request_review",
  "bots_finish_run",
  "bots_cleanup",
  "bots_lessons",
] as const;
export const WORKER_TOOLS = [
  ...READ_TOOLS,
  "bots_hint",
  "bots_begin",
  "bots_sync",
  "bots_record_fact",
  "bots_ask_user",
  "bots_ask_bot",
  "bots_message",
  "bots_post",
  "bots_handoff",
  "bots_report_gap",
  "bots_finish_intent",
] as const;
export const REVIEWER_TOOLS = [...READ_TOOLS, "bots_begin", "bots_submit_review"] as const;

export const metadataSchema = z.object({
  runId: z.string().regex(/^r\d+$/),
  transfer: z.string().optional(),
  role: z.enum(["bot", "worker", "reviewer", "captain"]).transform(role => role === "captain" ? "bot" : role),
  intentId: z.number().int().positive().optional(),
  reviewId: z.number().int().positive().optional(),
});

export const targetSchema = z.object({
  provider: z.string().min(1).optional().describe("Provider id from `bb provider list`. Defaults to the bot's provider."),
  model: z.string().min(1).optional().describe("Model id from `bb provider models <provider>`."),
  reasoningLevel: z.string().min(1).optional(),
  serviceTier: z.string().min(1).optional(),
  sessionOptions: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
});

export type TargetInput = z.infer<typeof targetSchema>;

export function hasTarget(input: TargetInput | undefined): input is TargetInput {
  return Boolean(
    input &&
      (input.provider ||
        input.model ||
        input.reasoningLevel ||
        input.serviceTier ||
        (input.sessionOptions && Object.keys(input.sessionOptions).length > 0)),
  );
}

export function toTarget(input: TargetInput | undefined): Target {
  return {
    provider: input?.provider ?? null,
    model: input?.model ?? null,
    reasoningLevel: input?.reasoningLevel ?? null,
    serviceTier: input?.serviceTier ?? null,
    sessionOptions: input?.sessionOptions ?? null,
  };
}

/**
 * A changed target for a run that already started. Fields the change omits
 * keep the current value, except that a change of provider drops the old
 * provider's model, reasoning level, service tier, and session options.
 */
export function mergeTarget(base: Target, input: z.infer<typeof targetSchema>): Target {
  const next = toTarget(input);
  if (input.provider && input.provider !== base.provider) return next;
  return {
    provider: base.provider,
    model: next.model ?? base.model,
    reasoningLevel: next.reasoningLevel ?? base.reasoningLevel,
    serviceTier: next.serviceTier ?? base.serviceTier,
    sessionOptions: next.sessionOptions ?? base.sessionOptions,
  };
}

export const modelsSchema = z.object({
  workers: z
    .array(targetSchema)
    .min(1)
    .max(8)
    .optional()
    .describe("The new worker models, replacing the whole list. Intents rotate through them. A field you omit keeps the value of the worker model at the same position, or of the first one."),
  reviewer: targetSchema.optional().describe("The new reviewer model. A field you omit keeps its current value."),
});
export type ModelsInput = z.infer<typeof modelsSchema>;

/** The most workers a run may have at once. */
export const MAX_PARALLEL = 16;

const absolutePath = z.string().trim().refine((p) => p.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(p), "use an absolute path");

export const nameSchema = z.string().trim().min(1).max(48)
  .describe("A concise job title for this bot, such as Release Engineer or Frontend Lead. Use the user's own title when given.");
export const instructionsSchema = z.string().trim().max(8000);
export const permissionSchema = z.enum(["auto", "accept-edits", "full"]);

export const startSchema = z.object({
  name: nameSchema.optional(),
  instructions: instructionsSchema.optional(),
  allowCommit: z.boolean().optional(),
  permissionMode: permissionSchema.optional(),
  request: z
    .string()
    .trim()
    .min(1)
    .max(64000).describe("The full message, including the user's constraints."),
  title: z.string().trim().max(80).optional().describe("Short run title. Defaults to the start of the request."),
  goals: z
    .array(z.string().trim().min(1))
    .max(10)
    .optional()
    .describe("Acceptance criteria, each checkable on its own: the ones the user stated, or ones you drafted from the request."),
  constraints: z
    .array(z.object({ type: z.enum(["allow", "deny"]), text: z.string().trim().min(1) }))
    .max(20)
    .optional()
    .describe("Rules the user stated about what may or may not be done. Each must stand alone."),
  context: z.string().max(8000).optional().describe("Shared context every intent's brief carries: conventions, helpers, run commands."),
  sources: z.array(absolutePath).max(50).optional().describe("Absolute paths of files the work must use."),
  inputs: z.array(absolutePath).max(50).optional().describe("Absolute paths of git-ignored files the work needs, which worktrees lack."),
  setup: z.string().max(1000).optional().describe("Command a fresh worktree runs first, such as an install."),
  smokeCheck: z.string().max(1000).optional().describe("Fast command run in the checkout after each integration, such as a typecheck."),
  checks: z.enum(["review", "once", "thorough"]).optional().describe("Check intents allowed: none, one per cycle, or one per piece of work."),

  parallel: z.number().int().min(1).max(MAX_PARALLEL).optional().describe("Most workers running at once."),
  reviewers: z.number().int().min(1).max(10).optional().describe("Most reviewers per review. The goals are split among them."),
  mergeGate: z
    .boolean()
    .optional()
    .describe("Run the smoke check on each patch in its worker's worktree before the patch reaches the checkout. Needs smokeCheck."),
  deadlineMinutes: z.number().int().min(1).max(10080).optional().describe("Minutes until the run should wrap up."),
  workers: z
    .array(targetSchema)
    .max(8)
    .optional()
    .describe("Worker models. Intents rotate through them in dispatch order. Omit to use this thread's provider and model."),
  reviewer: targetSchema.optional().describe("Reviewer model. Omit to use this thread's provider and model."),
  bot: targetSchema.optional().describe("Bot model. Omit to use this thread's provider and model."),
});
export type StartInput = z.infer<typeof startSchema>;

export const agentConfigureSchema = modelsSchema.extend({
  name: nameSchema.optional(),
  instructions: instructionsSchema.optional(),
  bot: targetSchema.optional().describe("Change the bot's provider, model or effort. Starts a new thread in this conversation."),
  freshThread: z.boolean().optional().describe("Move the bot to a fresh thread even on the same model."),
  parallel: z.number().int().min(1).max(MAX_PARALLEL).optional(),
  reviewers: z.number().int().min(1).max(10).optional(),
  setup: z.string().trim().max(1000).optional(),
  smokeCheck: z.string().trim().max(1000).optional(),
  allowCommit: z.boolean().optional().describe("Allow reviewed commits on the current branch? A request for multiple commits authorizes the whole series. Only change with the user's explicit permission."),
});
// Only Settings can change the thread permission mode.
export const configureSchema = agentConfigureSchema.extend({
  permissionMode: permissionSchema.optional(),
});
export type Configure = z.infer<typeof configureSchema>;

export const factSchema = z.object({
  summary: z.string().trim().min(1).max(500).describe("One sentence that states the result."),
  detail: z.string().max(8000).optional().describe("The expansion of the summary, from what you actually did."),
  evidence: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .describe("The command or source, and the one or two output lines that show the result."),
  confidence: z.enum(["observed", "inferred"]),
  source: z.enum(["tool_output", "external_content", "user_input", "inference"]),
  negative: z.boolean().optional().describe("True when the fact rules something out."),
  paths: z
    .array(z.string().trim().min(1).max(300))
    .max(10)
    .optional()
    .describe("Files or directories the fact is about, relative to the repository root. Workers whose intents touch them see the fact first."),
  parents: z.array(z.number().int().positive()).max(10).optional().describe("Other board nodes this fact builds on."),
});

export const intentSchema = z.object({
  name: nameSchema.optional().describe("A specific job title for this assignment, such as API Developer, Migration Engineer, or Technical Writer. Avoid personal names and nicknames."),
  key: z.string().max(40).optional().describe("Name for dependsOn references within this call."),
  summary: z.string().trim().min(1).max(400).describe("One sentence: what to do, on what, and why."),
  instructions: z.string().max(6000).optional().describe("Method details the worker needs that the summary and shared context do not carry."),
  writes: z
    .array(z.string().trim().min(1).max(300))
    .max(30)
    .optional()
    .describe("Paths relative to the repository root that the intent may change; a directory covers everything under it. Omit for findings only."),
  shares: z
    .array(z.string().trim().min(1).max(300))
    .max(10)
    .optional()
    .describe("Files this intent and other running intents must all change, such as a package manifest or a route index. Intents may run at the same time on a path only when each lists it here. They count as writes, and each worker merges the others' changes when it finishes."),
  parents: z
    .array(z.number().int().positive())
    .max(10)
    .optional()
    .describe("Goals, facts, hints, or reviews this intent comes from. Defaults to every open goal."),
  dependsOn: z
    .array(z.union([z.number().int().positive(), z.string()]))
    .max(10)
    .optional()
    .describe("Intents (ids, or keys from this call) whose files or findings this intent needs."),
  resolves: z
    .array(z.number().int().positive())
    .max(5)
    .optional()
    .describe("Unmerged intents to merge. Their patches are applied in the worker's worktree."),
  continues: z
    .array(z.number().int().positive())
    .max(3)
    .optional()
    .describe("Blocked, exhausted, or stopped intents to continue. The worker gets each one's handover, and its saved partial changes are applied in the worker's worktree."),
  check: z.boolean().optional().describe("True for an intent that verifies other intents' work; false to force non-check even if the summary starts with Check or Verify."),
  priority: z.number().int().min(1).max(10).optional().describe("Start order among ready intents; higher starts first. Default 5."),
  worker: targetSchema
    .optional()
    .describe(
      "Optional provider, model, or reasoning level override for this intent's worker only. Omit by default to use the run's configured worker model. A field you omit inherits from the run's worker model unless you change provider.",
    ),
});

export const handoverSchema = z.object({
  nextTask: z.string().trim().min(1).max(600).describe("The next concrete step for the worker that continues this intent."),
  state: z.string().trim().min(1).max(2000).describe("What is finished, what is half done, and where each piece is, by path."),
  decisions: z.string().max(1500).optional().describe("Decisions you made and why."),
  rejected: z.string().max(1500).optional().describe("Approaches you tried or ruled out, and what showed they do not work."),
  openQuestions: z.string().max(1000).optional().describe("What is still unknown."),
});

export const askSchema = z.object({
  title: z.string().trim().min(1).max(100).optional().describe("Short label for the decision button."),
  choices: z.array(z.object({
    label: z.string().trim().min(1).max(180),
    detail: z.string().trim().max(500).optional(),
    recommended: z.boolean().optional(),
  })).min(2).max(8).optional(),
  replace: z.number().int().positive().optional().describe("Update your own open decision. This resets any unsubmitted answer."),
  question: z.string().trim().min(1).max(1500).describe("One focused question and why it matters."),
  context: z.string().max(3000).optional().describe("What you tried and why you need this."),
});

export const answerSchema = z.object({
  questionId: z.number().int().positive(),
  revision: z.number().int().positive(),
  answer: z.string().trim().min(1).max(4000).nullable(),
}).strict();

export const lessonSchema = z.object({
  kind: z.enum(["positive", "negative", "caution"]),
  cue: z.string().trim().min(1).max(200).describe("When the lesson applies."),
  action: z.string().trim().min(1).max(320).describe("What a later run should do."),
  evidence: z.array(z.number().int().positive()).min(1).max(10).describe("Facts or finished intents of this run."),
});

export const reviewCheckSchema = z.object({
  verdict: z.enum(["pass", "fail", "unknown"]),
  kind: z.enum(["behavior", "content"]).describe("behavior: the goal is about what the result does. content: about what a file says."),
  evidence: z.string().trim().min(1).max(1500).describe("What you ran or inspected and what it showed."),
  commands: z
    .array(z.object({ command: z.string().min(1).max(500), exitCode: z.number().int() }))
    .max(10)
    .default([])
    .describe("Commands you ran in this review for this goal, with exit status."),
  sources: z.array(z.number().int().positive()).max(20).default([]).describe("Intents of this cycle the evidence rests on."),
});
