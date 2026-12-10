// Starting runs, stopping their live work, keeping partial changes, and
// archiving child threads so bb retires their worktrees.

import { BoardError, type BoardNode, defaultRunSettings, describeTarget, emptyTarget, FINISHED_RUN, LIVE_INTENT, oneLine, type Run, type RunSettings, type Target } from "./board.js";
import { existsSync } from "node:fs";
import * as git from "./git.js";
import { plannerKickoff } from "./prompts.js";
import { BASE, message, WORK } from "./shared.js";
import { mergeTarget, type ModelsInput, type StartInput, toTarget } from "./schemas.js";
import { targetArgs } from "./workspace.js";
import type { Runtime } from "./runtime.js";

export function archiveReport({ archived, failed }: { archived: number; failed: string[] }): string {
  const failures = failed.length ? `\nFailed:\n${failed.join("\n")}` : "";
  if (!archived && !failed.length) return "All child threads are already archived.";
  return `Archived ${archived} child thread${archived === 1 ? "" : "s"}. bb retires their worktrees after its grace period.${failures}`;
}

export interface StopThreadOptions {
  /** Stop only a thread that is not idle. */
  ifActive?: boolean;
  /** Do not log a failed stop, such as for a thread that may not have started a turn. */
  quiet?: boolean;
  /** Board updates to make before the thread's idle event counts again. */
  settle?: () => Promise<void>;
}

/** What the runs module adds to the runtime. */
export interface RunsApi {
  savePartial(run: Run, intent: BoardNode): Promise<"saved" | "none" | "failed">;
  archiveChildThread(node: BoardNode): Promise<void>;
  stopThread(threadId: string, opts?: StopThreadOptions): Promise<boolean>;
  stopLiveWork(run: Run, reason: string): Promise<number>;
  childThreads(run: Run): Array<{ node: BoardNode; threadId: string }>;
  archiveChildren(run: Run): Promise<{ archived: number; failed: string[] }>;
  startRun(input: StartInput, ctx: { threadId?: string; projectId?: string }): Promise<{ run: Run; plannerThreadId: string }>;
  /** Changes the models that later workers and reviewers of a running run start with. */
  setModels(runId: string, input: ModelsInput): { run: Run; lines: string[] };
}

export function createRuns(rt: Runtime): RunsApi {
  const { bb, board } = rt;

  /**
   * Best-effort save of what a worker left in its worktree, so a later intent
   * can continue from it. Tells whether there were changes, and whether they
   * could be read.
   */
  async function savePartial(run: Run, intent: BoardNode): Promise<"saved" | "none" | "failed"> {
    if (run.settings.workspace !== "worktree" || !intent.data.worktreePath) return "none";
    const worktree = String(intent.data.worktreePath);
    try {
      const root = await rt.checkoutRoot(run);
      if (!root) return "none";
      if (!existsSync(worktree)) {
        bb.log.warn(`could not save partial work of intent #${intent.id}: its worktree ${worktree} is gone`);
        return "failed";
      }
      const collected = await git.collect(worktree, root, board.getPatch(run.id, BASE(intent.id)));
      if (!collected.patch) return "none";
      board.savePatch(run.id, WORK(intent.id), collected.patch);
      board.updateNode(intent.id, { data: { patch: true, files: collected.files } });
      return "saved";
    } catch (error) {
      bb.log.warn(`could not save partial work of intent #${intent.id}: ${message(error)}`);
      return "failed";
    }
  }

  /** Best-effort archive of a finished worker or reviewer thread so bb can retire its worktree. */
  async function archiveChildThread(node: BoardNode): Promise<void> {
    const fresh = board.getNode(node.id) ?? node;
    if (!fresh.threadId || fresh.data.archived) return;
    if (fresh.kind === "intent" && (LIVE_INTENT as readonly string[]).includes(fresh.status)) return;
    if (fresh.kind === "review" && fresh.status === "running") return;
    try {
      await bb.sdk.threads.archive({ threadId: fresh.threadId });
      board.updateNode(fresh.id, { data: { archived: true } });
    } catch (error) {
      bb.log.warn(`could not archive ${fresh.threadId}: ${message(error)}`);
    }
  }

  /**
   * Stops a thread on purpose. Its idle event is ignored until `settle` has
   * run, so the stop does not read as the end of its work. Tells whether the
   * stop went through.
   */
  async function stopThread(threadId: string, opts: StopThreadOptions = {}): Promise<boolean> {
    rt.stoppingThreads.add(threadId);
    try {
      let stopped = false;
      try {
        if (!opts.ifActive || (await bb.sdk.threads.get({ threadId })).status !== "idle") await bb.sdk.threads.stop({ threadId });
        stopped = true;
      } catch (error) {
        if (!opts.quiet) bb.log.warn(`could not stop ${threadId}: ${message(error)}`);
      }
      await opts.settle?.();
      return stopped;
    } finally {
      rt.stoppingThreads.delete(threadId);
    }
  }

  async function stopLiveWork(run: Run, reason: string): Promise<number> {
    rt.cancelPendingRetriesForRun(run.id);
    rt.cancelPendingResumesForRun(run.id);
    await rt.clearPlannerInterruption(run.id);
    let stopped = 0;
    for (const intent of board.listNodes(run.id, "intent", { statuses: [...LIVE_INTENT, "unmerged"] })) {
      if (intent.status === "queued") {
        board.updateNode(intent.id, { status: "skipped", data: { error: reason } });
        continue;
      }
      const finish = async () => {
        const finished = board.finishIntent(intent.id, { status: "stopped", summary: "", origin: "blackboard", error: reason, quiet: true });
        await archiveChildThread(finished);
      };
      if (intent.threadId && intent.status !== "unmerged") {
        await stopThread(intent.threadId, { settle: finish });
        stopped += 1;
      } else {
        await finish();
      }
    }
    for (const review of board.liveReviews(run.id)) {
      const fail = async () => {
        const failed = board.failReview(review.id, reason, true);
        await archiveChildThread(failed);
      };
      // The reviewer may already be idle, so a failed stop is not logged or counted.
      if (review.threadId) {
        if (await stopThread(review.threadId, { quiet: true, settle: fail })) stopped += 1;
      } else {
        await fail();
      }
    }
    for (const q of board.listNodes(run.id, "question", { statuses: ["open"] })) {
      board.updateNode(q.id, { status: "answered", data: { answer: null, closed: reason } });
    }
    return stopped;
  }

  function childThreads(run: Run): Array<{ node: BoardNode; threadId: string }> {
    return [...board.listNodes(run.id, "intent"), ...board.listNodes(run.id, "review")]
      .filter((n) => n.threadId)
      .map((node) => ({ node, threadId: node.threadId! }));
  }

  /** Archives a finished run's remaining unarchived child threads, which retires their managed worktrees. */
  async function archiveChildren(run: Run): Promise<{ archived: number; failed: string[] }> {
    if (!FINISHED_RUN.includes(run.status)) throw new BoardError(`run ${run.id} is still running. Finish or cancel it first.`);
    let archived = 0;
    const failed: string[] = [];
    for (const { node, threadId } of childThreads(run)) {
      if (node.data.archived) continue;
      try {
        await bb.sdk.threads.archive({ threadId });
        board.updateNode(node.id, { data: { archived: true } });
        archived += 1;
      } catch (error) {
        failed.push(`${threadId}: ${message(error)}`);
      }
    }
    return { archived, failed };
  }

  // ------------------------------------------------------------ start a run

  /**
   * A thread's provider, plus the model and reasoning level of its latest turn
   * request. The thread record does not carry the model; the turn event does.
   */
  async function threadTarget(threadId: string, providerId: string): Promise<Target> {
    const target: Target = { ...emptyTarget(), provider: providerId };
    try {
      const [row] = await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "1" });
      const execution = (row?.data as { execution?: { model?: unknown; reasoningLevel?: unknown } } | undefined)?.execution;
      if (typeof execution?.model === "string" && execution.model) target.model = execution.model;
      if (typeof execution?.reasoningLevel === "string" && execution.reasoningLevel) target.reasoningLevel = execution.reasoningLevel;
    } catch {
      // Without the event, the provider's default model applies.
    }
    return target;
  }

  async function startRun(input: StartInput, ctx: { threadId?: string; projectId?: string }): Promise<{ run: Run; plannerThreadId: string }> {
    if (!ctx.projectId) throw new BoardError("no project: run this from a project thread or pass a project");
    let environmentId: string | null = null;
    let callerProvider: string | undefined;
    // Roles the request names no model for use the calling thread's model.
    let callerTarget: Target | null = null;
    const orCaller = (t: Target): Target => (!t.provider && !t.model && callerTarget ? callerTarget : t);
    if (ctx.threadId) {
      try {
        const caller = await bb.sdk.threads.get({ threadId: ctx.threadId });
        // A caller in another project (a CLI call with --project) lends
        // neither its checkout nor its provider.
        if (caller.projectId === ctx.projectId) {
          environmentId = caller.environmentId ?? null;
          callerProvider = caller.providerId;
          callerTarget = await threadTarget(ctx.threadId, caller.providerId);
        }
      } catch {
        // A CLI call outside a thread falls back to the project default.
      }
    }
    const runSettings: RunSettings = {
      ...defaultRunSettings(),
      parallel: input.parallel ?? rt.settings.parallel,
      checks: input.checks ?? (rt.settings.checks as RunSettings["checks"]),
      review: input.review ?? rt.settings.review,
      setup: input.setup?.trim() || null,
      smokeCheck: input.smokeCheck?.trim() || null,
      sources: input.sources ?? [],
      inputs: input.inputs ?? [],
      workers: input.workers?.length ? input.workers.map((w) => orCaller(toTarget(w))) : [callerTarget ?? emptyTarget()],
      reviewer: orCaller(toTarget(input.reviewer)),
      workerVisibility: rt.settings.workerVisibility as RunSettings["workerVisibility"],
      reviewParts: input.reviewers ?? rt.settings.reviewParts,
      mergeGate: input.mergeGate ?? rt.settings.mergeGate,
    };
    let run = board.createRun({
      projectId: ctx.projectId,
      originThreadId: ctx.threadId ?? null,
      environmentId,
      title: input.title?.trim() || oneLine(input.request, 60),
      request: input.request,
      settings: runSettings,
      deadlineAt: input.deadlineMinutes ? Date.now() + input.deadlineMinutes * 60_000 : null,
      context: input.context?.trim() || null,
    });
    if (input.goals?.length) board.addGoals(run.id, input.goals, "user");
    if (input.constraints?.length) board.addConstraints(run.id, input.constraints, "user");
    // Fix the baseline now, so later commits in the checkout do not move it.
    if (environmentId) run = await rt.ensureWorkspace(run);
    try {
      const thread = await bb.sdk.threads.spawn({
        projectId: run.projectId,
        environment: environmentId ? { type: "reuse", environmentId } : await rt.projectCheckout(run.projectId),
        prompt: plannerKickoff(board, run),
        title: oneLine(`Blackboard ${run.id}: ${run.title}`, 80),
        ...targetArgs(orCaller(toTarget(input.planner)), callerProvider ?? null),
        pluginMetadata: { runId: run.id, role: "planner" },
      });
      run = board.updateRun(run.id, {
        plannerThreadId: thread.id,
        ...(thread.environmentId && !environmentId ? { environmentId: thread.environmentId } : {}),
      });
      return { run, plannerThreadId: thread.id };
    } catch (error) {
      board.updateRun(run.id, { status: "canceled", finishedAt: Date.now(), summary: `planner did not start: ${message(error)}` });
      throw error;
    }
  }

  /**
   * Changes the models of a running run. Workers and reviewers that start
   * later use them; threads that already started keep their model.
   */
  function setModels(runId: string, input: ModelsInput): { run: Run; lines: string[] } {
    const run = board.requireRun(runId);
    if (run.status !== "running") throw new BoardError(`run ${run.id} finished as ${run.status}; its models cannot change`);
    if (!input.workers && !input.reviewer) throw new BoardError("name a worker model or a reviewer model to change");
    const current = run.settings.workers.length ? run.settings.workers : [emptyTarget()];
    const workers = input.workers ? input.workers.map((w, i) => mergeTarget(current[i] ?? current[0]!, w)) : run.settings.workers;
    const reviewer = input.reviewer ? mergeTarget(run.settings.reviewer, input.reviewer) : run.settings.reviewer;
    const next = board.updateRun(run.id, { settings: { ...run.settings, workers, reviewer } });
    const lines: string[] = [];
    if (input.workers) {
      const live = board.countNodes(run.id, "intent", ["running", "waiting"]);
      lines.push(`Worker models for run ${run.id}: ${workers.map(describeTarget).join("; ")}. Workers that start from now on use ${workers.length === 1 ? "it" : "them"}, queued intents and retries included.`);
      if (live) {
        lines.push(`${live} running worker${live === 1 ? " keeps its" : "s keep their"} model. To move one, stop it with blackboard_stop_intent and dispatch an intent with continues: [its id].`);
      }
    }
    if (input.reviewer) lines.push(`Reviewer model for run ${run.id}: ${describeTarget(reviewer)}. Reviewers that start from now on use it.`);
    return { run: next, lines };
  }

  return { savePartial, archiveChildThread, stopThread, stopLiveWork, childThreads, archiveChildren, startRun, setModels };
}
