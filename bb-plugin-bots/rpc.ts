// The RPC contract shared by server.ts and app.tsx. It imports only the SDK's
// dependency-free contract helper and zod, so the app can bundle it.

import { defineRpcContract, type FollowUpRequest, type NewThreadRequest } from "@get-bb/plugin-sdk";
import { outlineEdit, outlineView } from "./outline";
import { z } from "zod";
import { answerSchema, configureSchema, permissionSchema, startSchema, targetSchema } from "./schemas";

const nodeView = z.object({
  id: z.number(),
  recoveredImages: z.array(z.object({ source: z.string(), path: z.string(), root: z.string() })).optional(),
  imageWorkerIds: z.array(z.string()).optional(),
  imageRoots: z.array(z.string()).optional(),
  kind: z.enum(["goal", "constraint", "intent", "fact", "hint", "question", "review", "fix", "message", "post"]),
  status: z.string(),
  summary: z.string(),
  detail: z.string().nullable(),
  data: z.record(z.string(), z.unknown()),
  origin: z.string(),
  threadId: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type NodeView = z.infer<typeof nodeView>;

const targetView = z.object({
  provider: z.string().nullable(),
  model: z.string().nullable(),
  reasoningLevel: z.string().nullable(),
  serviceTier: z.string().nullable().optional(),
});
export type Model = z.infer<typeof targetView>;

const runView = z.object({
  botId: z.string(),
  id: z.string(),
  title: z.string(),
  request: z.string(),
  status: z.enum(["running", "complete", "blocked", "canceled"]),
  summary: z.string().nullable(),
  cycle: z.number(),
  botThreadId: z.string().nullable(),
  baselineCommit: z.string().nullable(),
  context: z.string().nullable(),
  todo: z.array(z.object({ text: z.string(), status: z.string() })),
  deadlineAt: z.number().nullable(),
  createdAt: z.number(),
  finishedAt: z.number().nullable(),
  settings: z.object({
    parallel: z.number(),
    workspace: z.literal("worktree"),
    checks: z.enum(["review", "once", "thorough"]),
    review: z.literal(true),
    setup: z.string().nullable(),
    smokeCheck: z.string().nullable(),
    workers: z.array(targetView),
    reviewer: targetView,
    /** The most reviewers one review splits the goals among. */
    reviewParts: z.number(),
    /** True when a patch must pass the smoke check in its worktree before it reaches the checkout. */
    mergeGate: z.boolean(),
  }),
});
export type RunView = z.infer<typeof runView>;

/** What a run cost and where its time went. Times are in milliseconds. */
const measureView = z.object({
  botTurns: z.number(),
  botNotices: z.number(),
  botTokens: z.number().nullable(),
  workerTokens: z.number(),
  reviewerTokens: z.number(),
  measured: z.number(),
  started: z.number(),
  medianQueued: z.number().nullable(),
  medianWorked: z.number().nullable(),
  medianMerge: z.number().nullable(),
  gateFailures: z.number(),
  syncs: z.number(),
  /** Smoke checks the merge queue ran, the patches they let in, and the failed batches it split. */
  gateChecks: z.number(),
  gateLanded: z.number(),
  gateBisects: z.number(),
  /** Intents the watchdog ended, and pauses of dispatch for a provider limit. */
  stalls: z.number(),
  backoffs: z.number(),
  /** Files concurrent intents changed at the same time, most contended first. */
  contended: z.array(z.object({ path: z.string(), merges: z.number(), conflicts: z.number(), intents: z.array(z.number()) })),
  /** When the current pause of dispatch ends, or null when dispatch is open. */
  pausedUntil: z.number().nullable(),
});

export const boardView = z.object({
  /** The viewing thread's role in the run. */
  role: z.enum(["bot", "worker", "reviewer"]),
  /** The viewing thread's intent or review node, if it has one. */
  nodeId: z.number().nullable(),
  run: runView,
  measure: measureView,
  /** Every node except facts, oldest first. */
  nodes: z.array(nodeView),
  /** The newest facts, newest first. */
  facts: z.array(nodeView),
  factCount: z.number(),
});
export type BoardView = z.infer<typeof boardView>;

export const FACT_LIMIT = 40;

const id = z.string().regex(/^r[1-9]\d*$/);
const botId = z.string().regex(/^c[1-9]\d*$/);
const key = z.string().trim().min(1).max(180);
const draftId = z.string().uuid();
const launched = z.object({ runId: id, botId, threadId: key });

// Keep native BB inputs intact, including attachments, mentions, selection
// provenance and provider options. BB validates each input again at dispatch.
const parts = z.custom<FollowUpRequest["input"]>(value =>
  Array.isArray(value) && value.length > 0 && value.length <= 200 &&
  value.every(p => p && typeof p === "object" && !p.visibility && (
    (p.type === "text" && typeof p.text === "string" && p.text.length <= 64000) ||
    (p.type === "image" && typeof p.url === "string") ||
    ((p.type === "localImage" || p.type === "localFile") && typeof p.path === "string")
  )), "Enter a message or attach a file.");
const submission = z.object({ pluginId: key, data: z.json() });
const followUp = z.object({
  input: parts, mode: z.enum(["steer-if-active", "queue-if-active"]),
  sendAt: z.number().optional(), pluginSubmission: submission.optional(),
}).strict();
const newThread = z.object({
  providerId: key, model: key, reasoningLevel: z.string(), serviceTier: z.string().optional(),
  permissionMode: permissionSchema, projectId: key, sessionOptions: targetSchema.shape.sessionOptions,
  executionInputSources: z.custom<NewThreadRequest["executionInputSources"]>(x => !!x && typeof x === "object"),
  environment: z.custom<NewThreadRequest["environment"]>(x => !!x && typeof x === "object" && "type" in x),
  input: parts, sendAt: z.number().optional(), pluginSubmission: submission.optional(),
}).strict();
export const draftSchema = z.object({
  request: startSchema, projectId: key, environmentId: key.nullable(), target: targetSchema,
});
export type Draft = z.infer<typeof draftSchema>;

const timeline = z.object({
  items: z.array(nodeView),
  first: z.object({ text: z.string(), at: z.number() }).nullable(),
  before: z.number().nullable(),
});
export type Timeline = z.infer<typeof timeline>;
const card = z.object({
  id: botId, name: key, checkout: z.string(), threadId: key, updatedAt: z.number(),
  archivedAt: z.number().nullable(),
  needs: z.number(), working: z.boolean(), lastMessage: z.string(), lastReplyAt: z.number(),
});
export type Card = z.infer<typeof card>;
const room = z.object({
  board: boardView,
  outline: outlineView,
  earlierDecisions: z.array(nodeView),
  timeline,
  name: key, instructions: z.string(), checkout: z.string(), allowCommit: z.boolean(),
  archivedAt: z.number().nullable(),
  permissionMode: permissionSchema.nullable(),
  bot: targetView, workersFollow: z.boolean(), reviewerFollows: z.boolean(), projectId: key, environmentId: key.nullable(),
  threads: z.array(z.object({ id: key, status: z.string(), pending: z.boolean() })),
});
export type Room = z.infer<typeof room>;
const chatParts = z.array(z.union([
  z.object({ text: z.string() }),
  z.object({ path: z.string() }),
  z.object({ url: z.string() }),
]));
export type ChatParts = z.infer<typeof chatParts>;

export const rpcContract = defineRpcContract({
  bots: {
    input: z.object({}).strict(),
    output: z.array(card),
    tags: () => ["bots"],
  },
  room: {
    input: z.object({ botId }).strict(),
    output: room,
    tags: (input, output) => [`bot:${input.botId}`, `run:${output.board.run.id}`],
  },
  chatImages: {
    input: z.object({ botId, postId: z.number().int().nonnegative() }).strict(),
    output: chatParts.nullable(),
  },
  earlier: {
    input: z.object({ botId, before: z.number().int().positive() }).strict(),
    output: timeline,
  },
  editOutline: {
    input: z.object({ botId, version: z.number().int().nonnegative(), edit: z.union([outlineEdit, z.object({ op: z.literal("discard") })]) }).strict(),
    output: outlineView,
  },
  say: {
    input: z.object({
      botId, request: followUp, outlineVersion: z.number().int().nonnegative().optional(), replyTo: z.number().int().positive().optional(),
      seenQuestions: z.record(z.string(), z.number().int().positive()).optional(),
    }).strict(),
    output: z.object({ id: z.number() }),
  },
  react: {
    input: z.object({ botId, postId: z.number().int().positive(), reaction: z.enum(["helpful", "revisit"]).nullable() }).strict(),
    output: z.object({ id: z.number() }),
  },
  defaults: {
    input: z.object({ draftId: draftId.optional() }).strict(),
    output: z.object({ draft: draftSchema.nullable(), parallel: z.number(), reviewers: z.number(), hostId: z.string().nullable(), providerId: z.string().nullable() }),
  },
  launch: {
    input: z.object({ settings: startSchema.omit({ request: true }), composer: newThread, draftId: draftId.optional() }).strict(),
    output: launched,
  },
  configure: {
    input: z.object({ runId: id, changes: configureSchema.strict() }).strict(),
    output: launched,
  },
  answer: {
    input: z.object({ runId: id, answers: z.array(answerSchema).min(1).max(50) }).strict(),
    output: z.object({ sent: z.array(z.number()), errors: z.array(z.string()) }),
  },
  cancel: {
    input: z.object({ runId: id }).strict(),
    output: z.object({ stopped: z.number() }),
  },
  archive: {
    input: z.object({ botId, runId: id.optional() }).strict(),
    output: z.object({ botId, archivedAt: z.number(), changed: z.boolean() }),
  },
  restore: {
    input: z.object({ botId }).strict(),
    output: z.object({ botId, archivedAt: z.null(), changed: z.boolean() }),
  },
  board: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: boardView.nullable(),
    // A thread outside every run refreshes on any run change, since it may
    // join one (a new bot, worker, or reviewer).
    tags: (input, output) => (output ? [`run:${output.run.id}`] : ["membership"]),
  },
});
