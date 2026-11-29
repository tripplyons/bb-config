// The tool registration helper, blackboard_start, and the read tools every
// role shares.

import { z } from "zod";
import { BoardError, clip, describeTarget, oneLine } from "./board.js";
import * as git from "./git.js";
import { DATA_NOTICE, renderNode, renderOverview } from "./prompts.js";
import { errorResult, message } from "./shared.js";
import { startSchema } from "./schemas.js";
import type { Runtime } from "./runtime.js";

export interface ToolSpec<S extends z.ZodType> {
  name: string;
  description: string;
  labels: [string, string];
  parameters: S;
  execute: (params: z.output<S>, ctx: { threadId: string; projectId: string }) => Promise<string> | string;
}

/** What the tools module adds to the runtime. */
export interface ToolsApi {
  /** Registers an agent tool. Board and git refusals become tool errors. */
  tool<S extends z.ZodType>(spec: ToolSpec<S>): void;
}

export function createTools(rt: Runtime): ToolsApi {
  const { bb, board } = rt;

  function tool<S extends z.ZodType>(spec: {
    name: string;
    description: string;
    labels: [string, string];
    parameters: S;
    execute: (params: z.output<S>, ctx: { threadId: string; projectId: string }) => Promise<string> | string;
  }): void {
    bb.agents.registerTool({
      name: spec.name,
      description: spec.description,
      presentation: { label: { pending: spec.labels[0], completed: spec.labels[1] } },
      parameters: spec.parameters,
      async execute(params, ctx) {
        try {
          return await spec.execute(params as z.output<S>, { threadId: ctx.threadId, projectId: ctx.projectId });
        } catch (error) {
          if (error instanceof BoardError || error instanceof git.GitError) return errorResult(error.message);
          throw error;
        }
      },
    });
  }

  tool({
    name: "blackboard_start",
    description:
      "Start a Blackboard run: a separate planner thread turns the request into goals and dispatches parallel worker threads in their own worktrees, which share a board of facts and hints. A fresh reviewer checks each cycle against the goals. When the user gives only a task, draft the goals, setup command, and smoke check from the repository and start at once. Roles without a model use this thread's provider and model.",
    labels: ["Starting Blackboard run", "Started Blackboard run"],
    parameters: startSchema,
    async execute(input, ctx) {
      const { run, plannerThreadId } = await rt.startRun(input, ctx);
      return [
        `Started run ${run.id}. Planner thread: @thread:${plannerThreadId}`,
        `Workers: ${run.settings.workers.map(describeTarget).join("; ")}. Reviewer: ${describeTarget(run.settings.reviewer)}.`,
        `Tell the user to follow and steer the run in the planner thread, then stop. \`bb blackboard show ${run.id}\` prints the board.`,
      ].join("\n");
    },
  });

  tool({
    name: "blackboard_overview",
    description:
      "Read the run's board: goals, constraints, shared context, live and recent intents with lineage and integration state, reviews, open questions, hints, and recent facts.",
    labels: ["Reading the board", "Read the board"],
    parameters: z.object({}),
    async execute(_params, ctx) {
      const role = await rt.requireMember(ctx.threadId);
      const run = board.requireRun(role.run.id);
      const text = renderOverview(board, run, Date.now(), {
        role: role.role,
        ...(role.role === "worker" ? { intent: board.requireNode(role.intent.id) } : {}),
      });
      if (role.role === "worker") return `${text}\n\nYou are the worker for intent #${role.intent.id}.`;
      if (role.role === "reviewer") return `${text}\n\nYou are the reviewer for review #${role.review.id}.`;
      return text;
    },
  });

  tool({
    name: "blackboard_facts",
    description: "Page through the run's facts, newest first, optionally filtered by text or by the intent that yielded them.",
    labels: ["Listing facts", "Listed facts"],
    parameters: z.object({
      query: z.string().optional().describe("Text to match in the summary, detail, or evidence."),
      intentId: z.number().int().positive().optional(),
      limit: z.number().int().min(1).max(50).optional().describe("Default 20."),
      beforeId: z.number().int().positive().optional().describe("Return facts older than this id, for paging."),
    }),
    async execute(params, ctx) {
      const role = await rt.requireMember(ctx.threadId);
      const limit = params.limit ?? 20;
      let facts = params.query
        ? board.search(role.run.id, params.query, 200).filter((n) => n.kind === "fact")
        : board.listNodes(role.run.id, "fact", { order: "desc", beforeId: params.beforeId, limit: params.intentId ? 500 : limit + 1 });
      if (params.beforeId && params.query) facts = facts.filter((f) => f.id < params.beforeId!);
      if (params.intentId) facts = facts.filter((f) => Number(f.data.intentId) === params.intentId);
      const page = facts.slice(0, limit);
      const more = facts.length > limit;
      if (!page.length) return "No matching facts.";
      const lines = page.map((f) => {
        const tags = [String(f.data.confidence), String(f.data.source), f.data.negative ? "negative" : null, f.status !== "active" ? f.status : null]
          .filter(Boolean)
          .join(", ");
        const detail = f.detail ? `\n  ${oneLine(f.detail, 300)}` : "";
        return `- #${f.id} [${tags}]${f.data.intentId ? ` (intent #${String(f.data.intentId)})` : ""} ${oneLine(f.summary, 300)}${detail}\n  evidence: ${oneLine(String(f.data.evidence ?? ""), 300)}`;
      });
      return `${DATA_NOTICE}\n\n${lines.join("\n")}${more ? `\n\nMore facts exist: pass beforeId ${page[page.length - 1]!.id}.` : ""}`;
    },
  });

  tool({
    name: "blackboard_node",
    description: "Read one board node in full: detail, evidence, report, and its upstream and downstream links.",
    labels: ["Reading a board node", "Read a board node"],
    parameters: z.object({ id: z.number().int().positive() }),
    async execute(params, ctx) {
      const role = await rt.requireMember(ctx.threadId);
      return renderNode(board, board.requireNode(params.id, role.run.id));
    },
  });

  tool({
    name: "blackboard_search",
    description: "Search every node of the run (facts, hints, intents and their reports, questions, reviews) for text.",
    labels: ["Searching the board", "Searched the board"],
    parameters: z.object({
      query: z.string().trim().min(2),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    async execute(params, ctx) {
      const role = await rt.requireMember(ctx.threadId);
      const hits = board.search(role.run.id, params.query, params.limit ?? 20);
      if (!hits.length) return `No nodes match "${params.query}".`;
      return `${DATA_NOTICE}\n\n${hits.map((n) => `- #${n.id} ${n.kind} [${n.status}] ${oneLine(n.summary, 240)}`).join("\n")}`;
    },
  });

  tool({
    name: "blackboard_worker_output",
    description:
      "Read what a worker produced for an intent: its summary, its full output, the files it changed, and its thread's final message.",
    labels: ["Reading worker output", "Read worker output"],
    parameters: z.object({ intentId: z.number().int().positive() }),
    async execute(params, ctx) {
      const role = await rt.requireMember(ctx.threadId);
      const intent = board.requireNode(params.intentId, role.run.id, "intent");
      const lines = [`Intent #${intent.id} [${intent.status}] ${intent.summary}`, "", DATA_NOTICE];
      if (intent.data.report) lines.push("", `Summary: ${String(intent.data.report)}`);
      if (intent.data.error) lines.push("", `Error: ${String(intent.data.error)}`);
      const files = (intent.data.files as string[] | undefined) ?? [];
      if (files.length) lines.push("", `Changed: ${files.join(", ")}`);
      if (intent.data.output) lines.push("", `Full output:\n${clip(String(intent.data.output), 12000)}`);
      if (intent.threadId) {
        lines.push("", `Thread: @thread:${intent.threadId} (full trace: \`bb thread log ${intent.threadId}\`)`);
        if (!intent.data.output) {
          try {
            const output = await bb.sdk.threads.output({ threadId: intent.threadId });
            if (output.output) lines.push("", `Final message:\n${clip(output.output, 6000)}`);
          } catch (error) {
            lines.push("", `Could not read the thread output: ${message(error)}`);
          }
        }
      }
      return lines.join("\n");
    },
  });

  tool({
    name: "blackboard_hint",
    description:
      "Add a hint for the planner. Workers: record a lead outside your intent instead of following it; set urgent only for a discovery that changes the plan now. Planner: record the user's guidance (set fromUser) or your own strategic note.",
    labels: ["Adding a hint", "Added a hint"],
    parameters: z.object({
      text: z.string().trim().min(1).max(1000),
      parents: z.array(z.number().int().positive()).max(10).optional().describe("Nodes the hint builds on."),
      fromUser: z.boolean().optional().describe("Planner only: true when the hint records the user's words."),
      urgent: z
        .boolean()
        .optional()
        .describe("Worker only: wake the planner now instead of at its next wake. For a discovery that changes the plan, such as work another intent is doing being wrong or unneeded. At most 3 per intent."),
    }),
    async execute(params, ctx) {
      const role = await rt.requireMember(ctx.threadId);
      if (role.role === "reviewer") throw new BoardError("the reviewer reports through blackboard_submit_review");
      for (const p of params.parents ?? []) board.requireNode(p, role.run.id);
      if (role.role === "worker") {
        const existing = board.findHint(role.run.id, params.text);
        if (existing) return `Hint #${existing.id} already says this; nothing was added.`;
        const node = board.addHint(role.run.id, params.text, `intent #${role.intent.id}`, role.intent.id, params.parents, {
          urgent: params.urgent,
        });
        if (!node.data.urgent) return `Hint #${node.id} recorded for the planner.`;
        await rt.notifyPlanner(
          role.run,
          `[Blackboard] Urgent hint #${node.id} from the worker of intent #${role.intent.id} (${oneLine(role.intent.summary, 120)}):\n${node.summary}\n\nDecide now whether it changes the plan: steer or stop the intents it affects, or dispatch new ones. The worker did not stop.`,
        );
        return `Hint #${node.id} recorded, and the planner was told now. Continue your intent.`;
      }
      const node = board.addHint(role.run.id, params.text, params.fromUser ? "user" : "planner", null, params.parents);
      return `Hint #${node.id} recorded.${params.fromUser && role.run.settings.review ? " User guidance needs a review after it before the run can complete." : ""}`;
    },
  });

  return { tool };
}
