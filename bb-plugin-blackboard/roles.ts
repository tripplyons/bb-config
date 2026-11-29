// Role resolution: which run and role a thread has, from the board or from
// thread metadata, and the instructions bb gives each role's agent.

import { BoardError, type BoardNode, type LessonStatus, type Run } from "./board.js";
import { plannerInstructions, renderLessonBlock, reviewerInstructions, START_INSTRUCTIONS, workerInstructions } from "./prompts.js";
import { type LessonMode, type Role } from "./shared.js";
import { metadataSchema, PLANNER_TOOLS, REVIEWER_TOOLS, START_TOOLS, WORKER_TOOLS } from "./schemas.js";
import type { Runtime } from "./runtime.js";

/** What the roles module adds to the runtime. */
export interface RolesApi {
  roleFromDb(threadId: string): Role | null;
  roleFromMetadata(threadId: string, raw: unknown): Role | null;
  requirePlanner(threadId: string, opts?: { finished?: boolean }): Promise<Run>;
  requireWorker(threadId: string): Promise<{ run: Run; intent: BoardNode }>;
  requireMember(threadId: string): Promise<Role>;
}

export function createRoles(rt: Runtime): RolesApi {
  const { bb, board } = rt;

  function roleFromDb(threadId: string): Role | null {
    const intent = board.intentForThread(threadId);
    if (intent) {
      const run = board.getRun(intent.runId);
      if (run) return { role: "worker", run, intent };
    }
    const review = board.reviewForThread(threadId);
    if (review) {
      const run = board.getRun(review.runId);
      if (run) return { role: "reviewer", run, review };
    }
    const run = board.runForPlanner(threadId);
    return run ? { role: "planner", run } : null;
  }

  /** Validates seeded metadata against the board; never trusts it alone. */
  function roleFromMetadata(threadId: string, raw: unknown): Role | null {
    const parsed = metadataSchema.safeParse(raw);
    if (!parsed.success) return null;
    const run = board.getRun(parsed.data.runId);
    if (!run) return null;
    if (parsed.data.role === "planner") {
      if (run.plannerThreadId && run.plannerThreadId !== threadId) return null;
      return { role: "planner", run };
    }
    if (parsed.data.role === "reviewer") {
      const review = parsed.data.reviewId ? board.getNode(parsed.data.reviewId) : null;
      if (!review || review.kind !== "review" || review.runId !== run.id) return null;
      if (review.threadId && review.threadId !== threadId) return null;
      return { role: "reviewer", run, review };
    }
    if (!parsed.data.intentId) return null;
    const intent = board.getNode(parsed.data.intentId);
    if (!intent || intent.kind !== "intent" || intent.runId !== run.id) return null;
    if (intent.threadId && intent.threadId !== threadId) return null;
    return { role: "worker", run, intent };
  }

  async function resolveRole(threadId: string): Promise<Role | null> {
    const fromDb = roleFromDb(threadId);
    if (fromDb) return fromDb;
    let metadata: unknown;
    try {
      metadata = await bb.sdk.threads.getPluginMetadata({ threadId });
    } catch {
      return null;
    }
    const role = roleFromMetadata(threadId, metadata);
    if (!role) return null;
    // Bind the thread so later calls resolve from the board.
    if (role.role === "planner" && !role.run.plannerThreadId) {
      return { role: "planner", run: board.updateRun(role.run.id, { plannerThreadId: threadId }) };
    }
    if (role.role === "worker" && !role.intent.threadId) {
      return { ...role, intent: board.updateNode(role.intent.id, { threadId }) };
    }
    if (role.role === "reviewer" && !role.review.threadId) {
      return { ...role, review: board.updateNode(role.review.id, { threadId }) };
    }
    return role;
  }

  /**
   * Resolves the calling planner's run. A canceled run refuses planner work,
   * because the planner may still be mid-turn when the user cancels; only
   * tools for a finished run (cleanup, lessons) pass `finished`.
   */
  async function requirePlanner(threadId: string, opts: { finished?: boolean } = {}): Promise<Run> {
    const role = await resolveRole(threadId);
    if (role?.role !== "planner") throw new BoardError("only a Blackboard planner thread can use this tool");
    const run = board.requireRun(role.run.id);
    if (run.status === "canceled" && !opts.finished) {
      throw new BoardError(`run ${run.id} was canceled by the user. Stop planning and end your turn.`);
    }
    return run;
  }

  async function requireWorker(threadId: string): Promise<{ run: Run; intent: BoardNode }> {
    const role = await resolveRole(threadId);
    if (role?.role !== "worker") throw new BoardError("only a Blackboard worker thread can use this tool");
    rt.touch(threadId);
    const intent = board.requireNode(role.intent.id, undefined, "intent");
    if (intent.status === "merging") {
      throw new BoardError(`your intent #${intent.id} is in the merge queue. End your turn; a message arrives if the smoke check fails.`);
    }
    if (intent.status !== "running" && intent.status !== "waiting" && intent.status !== "queued") {
      throw new BoardError(`your intent #${intent.id} already finished as ${intent.status}. End your turn.`);
    }
    return { run: board.requireRun(role.run.id), intent };
  }

  async function requireMember(threadId: string): Promise<Role> {
    const role = await resolveRole(threadId);
    if (!role) throw new BoardError("this thread is not part of a Blackboard run");
    return role;
  }

  // ------------------------------------------------------------ agent configuration

  function lessonBlockFor(run: Run, threadId: string, role: string): string {
    const mode = rt.settings.lessons as LessonMode;
    if (mode === "off") return "";
    const statuses: LessonStatus[] = mode === "adopted" ? ["adopted"] : ["adopted", "candidate"];
    const block = renderLessonBlock(board.listLessons({ projectId: run.projectId, statuses }));
    if (block.ids.length) board.recordLessonUsage(block.ids, threadId, run.id, role, mode);
    return mode === "shadow" ? "" : block.text;
  }

  bb.agents.configure((context) => {
    const threadId = context.thread.id;
    const role = roleFromDb(threadId) ?? roleFromMetadata(threadId, context.pluginMetadata);
    if (!role) {
      return { tools: [...START_TOOLS], skills: ["blackboard"], instructions: START_INSTRUCTIONS };
    }
    const now = Date.now();
    if (role.role === "planner") {
      return {
        tools: [...PLANNER_TOOLS],
        skills: ["blackboard"],
        instructions: plannerInstructions(board, role.run, lessonBlockFor(role.run, threadId, "planner"), now),
      };
    }
    if (role.role === "reviewer") {
      return { tools: [...REVIEWER_TOOLS], skills: [], instructions: reviewerInstructions(board, role.run, role.review, now) };
    }
    return {
      tools: [...WORKER_TOOLS],
      skills: [],
      instructions: workerInstructions(board, role.run, role.intent, lessonBlockFor(role.run, threadId, "worker"), now),
    };
  });

  return { roleFromDb, roleFromMetadata, requirePlanner, requireWorker, requireMember };
}
