// Starting runs, stopping their live work, keeping partial changes, and
// archiving child threads so bb retires their worktrees.

import { BoardError, type BoardNode, describeTarget, emptyTarget, FINISHED_RUN, LIVE_INTENT, type Run } from "./board.js";
import { existsSync } from "node:fs";
import * as git from "./git.js";
import { BASE, message, WORK } from "./shared.js";
import { mergeTarget, type ModelsInput } from "./schemas.js";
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
  cancelRun(run: Run, callerThreadId?: string): Promise<number>;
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
    if (!intent.data.worktreePath) return "none";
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
    await rt.clearBotInterruption(run.id);
    let stopped = 0;
    for (const q of board.listNodes(run.id, "question", { statuses: ["open"] })) {
      rt.cancelQuestionReminder(q.id);
      board.updateNode(q.id, { status: "dismissed", data: { closed: reason } });
    }
    for (const intent of board.listNodes(run.id, "intent", { statuses: [...LIVE_INTENT, "unmerged"] })) {
      if (intent.status === "queued") {
        board.updateNode(intent.id, { status: "skipped", data: { error: reason } });
        continue;
      }
      const finish = async () => {
        if (intent.status !== "unmerged") await savePartial(run, intent);
        const finished = board.finishIntent(intent.id, { status: "stopped", summary: "", origin: "bots", error: reason, quiet: true });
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

  async function cancelRun(found: Run, callerThreadId?: string) {
    const current = board.requireRun(found.id);
    if (board.isArchived(current.botId)) throw new BoardError("This bot is archived.");
    if (current.status !== "running") return 0;
    // Revoke permissions before stopping threads. Do not wake a stopped
    // bot by posting another message into that same thread.
    const run = board.updateRun(current.id, { status: "canceled", finishedAt: Date.now(), summary: "Canceled by the user." });
    return rt.withRunLock(run.id, async () => {
      let stopped = await stopLiveWork(run, "the user canceled the run");
      await archiveChildren(run);
      if (run.botThreadId && run.botThreadId !== callerThreadId && await stopThread(run.botThreadId)) stopped++;
      return stopped;
    });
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
    const next = board.updateRun(run.id, { settings: { ...run.settings, workers, reviewer,
      workersFollow: input.workers ? false : run.settings.workersFollow, reviewerFollows: input.reviewer ? false : run.settings.reviewerFollows } });
    const lines: string[] = [];
    if (input.workers) {
      const live = board.countNodes(run.id, "intent", ["running", "waiting"]);
      lines.push(`Worker models for run ${run.id}: ${workers.map(describeTarget).join("; ")}. Workers that start from now on use ${workers.length === 1 ? "it" : "them"}, queued intents and retries included.`);
      if (live) {
        lines.push(`${live} running worker${live === 1 ? " keeps its" : "s keep their"} model. To move one, stop it with bots_stop_intent and dispatch an intent with continues: [its id].`);
      }
    }
    if (input.reviewer) lines.push(`Reviewer model for run ${run.id}: ${describeTarget(reviewer)}. Reviewers that start from now on use it.`);
    return { run: next, lines };
  }

  return { savePartial, archiveChildThread, stopThread, stopLiveWork, childThreads, archiveChildren, cancelRun, setModels };
}
