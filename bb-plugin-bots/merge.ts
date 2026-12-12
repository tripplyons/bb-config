// Integration: the merge queue that smoke-checks batches of patches in a
// worker's worktree, worktree syncs, background smoke checks of the
// checkout, and applying patches to the checkout.

import { type BoardNode, clip, oneLine, type Run } from "./board.js";
import * as git from "./git.js";
import { BASE, message, WORK } from "./shared.js";
import type { Runtime } from "./runtime.js";

/** Stands for no intent: a smoke check that only tells whether the checkout passes. */
export const PROBE = 0;

/**
 * True when a patch must pass the smoke check in its worker's worktree
 * before it reaches the checkout. That holds only while the checkout
 * itself passes, so a run that starts red is not held up by its own
 * starting point.
 */
export function gateArmed(run: Run): boolean {
  return Boolean(
    run.settings.mergeGate && run.settings.smokeCheck && run.stats.checkoutSmoke?.status === "passed",
  );
}

export type Synced = { moved: false } | { moved: true; result: git.RebaseResult };

/** What a worker must do after a sync left its changes in conflict with the checkout. */
export async function conflictAdvice(run: Run, worktree: string, result: { status: string; files: string[] }): Promise<string> {
  const setup = run.settings.setup ? ` If a lockfile changed, run the setup command \`${run.settings.setup}\` again.` : "";
  if (result.status === "rejects") {
    return `Some of your changes did not apply to it and were left in .rej files. Apply each rejected hunk by hand, then delete the .rej and .orig files.${setup}`;
  }
  const marked = await git.conflictMarkers(worktree, result.files);
  return `Your changes conflict with it in ${marked.length ? marked.join(", ") : "some files"}. Resolve every <<<<<<< block: \`ours\` is the checkout and \`theirs\` is your change. Keep what both sides intend.${setup}`;
}

const GATE_FAILURE_LIMIT = 2;
/** Times one patch may pass the check and then fail to apply before the bot decides. */
const GATE_CONFLICT_LIMIT = 3;

interface GateMember {
  id: number;
  worktree: string;
  patch: Buffer;
}

/** What the merge module adds to the runtime. */
export interface MergeApi {
  syncWorktree(run: Run, intent: BoardNode, worktree: string, root: string): Promise<Synced>;
  scheduleGate(runId: string, intentId: number): void;
  scheduleSmoke(runId: string, intentId: number): void;
  integrateIntent(run: Run, intentId: number, opts?: { notify?: boolean }): Promise<{ ok: boolean; message: string }>;
}

export function createMerge(rt: Runtime): MergeApi {
  const { bb, board } = rt;

  const smokeState = new Map<string, { running: boolean; pending: number | null; command: string | null }>();

  /**
   * Brings the checkout's current state into a worker's worktree and keeps
   * the worker's own changes on top. Conflicts stay as markers for the worker.
   */
  function syncWorktree(run: Run, intent: BoardNode, worktree: string, root: string): Promise<Synced> {
    const baseline = run.baselineCommit!;
    return rt.withRunLock(run.id, async () => {
      const oldBase = board.getPatch(run.id, BASE(intent.id));
      const newBase = await git.snapshot(root, baseline);
      if (git.sameBytes(oldBase, newBase)) return { moved: false } as const;
      const result = await git.rebase(worktree, root, oldBase, newBase);
      if (result.status !== "refused") {
        board.savePatch(run.id, BASE(intent.id), newBase);
        board.updateNode(intent.id, { data: { syncs: Number(board.getNode(intent.id)?.data.syncs ?? 0) + 1, syncedAt: Date.now() } });
        // The files this worker and other work both changed are where the plan had two intents meet.
        const moved = new Set(git.movedPaths(oldBase, newBase));
        const met = result.files.filter((file) => moved.has(file));
        if (met.length) {
          const marked = result.status === "conflicts" ? await git.conflictMarkers(worktree, met) : [];
          const conflicts = result.status === "rejects" ? met : met.filter((file) => marked.includes(file));
          board.noteContention(run.id, intent.id, conflicts, "conflicts");
          board.noteContention(run.id, intent.id, met.filter((file) => !conflicts.includes(file)), "merges");
        }
      }
      return { moved: true, result } as const;
    });
  }
  const gates = new Map<string, { running: boolean; waiting: number[] }>();

  /** Puts a merging intent in line for the smoke check on its patch. */
  function scheduleGate(runId: string, intentId: number): void {
    const state = gates.get(runId) ?? { running: false, waiting: [] };
    gates.set(runId, state);
    if (!state.waiting.includes(intentId)) state.waiting.push(intentId);
    void drainGates(runId);
  }

  /**
   * Works through a run's merge queue, one batch at a time. A batch is every
   * patch that waits when the batch before it ends, so the queue keeps pace
   * with any number of workers. Each batch is checked on top of the checkout
   * that the batch before it left, so a passing batch leaves the checkout in
   * a state the smoke check has already seen.
   */
  async function drainGates(runId: string): Promise<void> {
    const state = gates.get(runId);
    if (!state || state.running || rt.disposed) return;
    state.running = true;
    try {
      while (state.waiting.length && !rt.disposed) {
        const batch = state.waiting.splice(0, Math.max(1, Number(rt.settings.mergeBatch) || 1));
        try {
          await runBatch(runId, batch);
        } catch (error) {
          bb.log.warn(`merge queue for intents ${batch.map((id) => `#${id}`).join(", ")} failed: ${message(error)}`);
          if (rt.disposed) return;
          // Nothing else would move these intents again, so the bot decides.
          for (const id of batch) {
            if (board.getRun(runId)?.status === "running" && board.getNode(id)?.status === "merging") {
              await leaveUnmerged(runId, id, `the merge queue failed on this patch: ${oneLine(message(error), 400)}`);
            }
          }
        }
      }
    } finally {
      state.running = false;
    }
  }

  /** The run and intent while the intent still waits in the merge queue. */
  function mergingIntent(runId: string, intentId: number): { run: Run; intent: BoardNode } | null {
    const run = board.getRun(runId);
    const intent = board.getNode(intentId);
    return run?.status === "running" && intent?.status === "merging" ? { run, intent } : null;
  }

  /** Ends a merging intent as unmerged, for the bot to decide. */
  async function leaveUnmerged(runId: string, intentId: number, integrationError: string, extra: Record<string, unknown> = {}): Promise<void> {
    const worker = String(board.getNode(intentId)?.data.finishedBy ?? `intent #${intentId}`);
    const unmerged = board.finishIntent(intentId, { status: "unmerged", summary: "", origin: worker, extra: { integrationError, ...extra } });
    await archiveWhenIdle(unmerged);
    await rt.pump(runId);
  }

  /**
   * Brings the first worktree of a batch up to the checkout, so the smoke
   * check runs on what the checkout will hold. False when the intent left
   * the queue instead: its changes conflict with work that landed, or the
   * checkout already holds them.
   */
  async function prepareLead(runId: string, lead: GateMember, root: string): Promise<boolean> {
    const start = mergingIntent(runId, lead.id);
    if (!start) return false;
    if (start.intent.data.overlaid) {
      // A reload interrupted a batch and left other patches on this worktree.
      await git.restore(lead.worktree, board.getPatch(runId, BASE(lead.id)), lead.patch);
      board.updateNode(lead.id, { data: { overlaid: null } });
    }
    const synced = await syncWorktree(start.run, start.intent, lead.worktree, root);
    const after = mergingIntent(runId, lead.id);
    if (!after) return false;
    if (!synced.moved) return true;
    if (synced.result.status === "clean") {
      // The three-way merge needed no help: check the merged result.
      const collected = await git.collect(lead.worktree, root, board.getPatch(runId, BASE(lead.id)));
      board.savePatch(runId, WORK(lead.id), collected.patch);
      board.updateNode(lead.id, { data: { files: collected.files, patch: Boolean(collected.patch) } });
      if (collected.patch) {
        lead.patch = collected.patch;
        return true;
      }
      // The checkout already holds every change.
      board.finishIntent(lead.id, { status: "unmerged", summary: "", origin: String(after.intent.data.finishedBy ?? `intent #${lead.id}`), quiet: true });
      await archiveWhenIdle(settleIntegrated(lead.id, { noticeAt: Date.now() }));
      await rt.pump(runId);
      return false;
    }
    const advice = synced.result.status === "refused" ? null : await conflictAdvice(after.run, lead.worktree, synced.result);
    if (!advice || !after.intent.threadId) {
      await leaveUnmerged(runId, lead.id, "the patch does not apply to the checkout as it is now, and its worker cannot merge it");
      return false;
    }
    board.reopenIntent(lead.id);
    try {
      await rt.sendText(
        after.intent.threadId,
        `[Bots] Other work reached the checkout before the smoke check ran on your changes, so your intent is open again. Your worktree now holds the current checkout with your changes on top. ${advice} Then run your checks and call bots_finish_intent again.`,
        "steer-if-active",
      );
    } catch (error) {
      await leaveUnmerged(runId, lead.id, `the patch does not apply to the checkout, and its worker could not be told: ${message(error)}`);
    }
    return false;
  }

  /** Gives a patch that failed the smoke check alone back to its worker, or to the bot after the second failure. */
  async function failGate(runId: string, member: GateMember, command: string, result: git.SmokeResult): Promise<void> {
    const live = mergingIntent(runId, member.id);
    if (!live) return;
    board.updateNode(member.id, { data: { gate: result } });
    const failures = Number(live.intent.data.gateFailures ?? 0) + 1;
    if (failures >= GATE_FAILURE_LIMIT || !live.intent.threadId) {
      await leaveUnmerged(
        runId,
        member.id,
        `the smoke check \`${command}\` failed on this patch ${failures} time${failures === 1 ? "" : "s"} (exit ${result.exitCode}): ${oneLine(result.tail.slice(-400), 400)}`,
        { gateFailures: failures },
      );
      return;
    }
    board.reopenIntent(member.id, { gateFailures: failures });
    const setup = live.run.settings.setup ? ` If it fails because dependencies are stale, run the setup command \`${live.run.settings.setup}\` first.` : "";
    try {
      await rt.sendText(
        live.intent.threadId,
        `[Bots] The smoke check \`${command}\` failed (exit ${result.exitCode}) on your changes, in your worktree, so they were not applied to the checkout. Your intent is open again. Your worktree holds the current work plus your changes. Fix the failure, run the check yourself until it passes, and call bots_finish_intent again.${setup} If your changes did not cause it, finish as blocked and say so in the handover.\n\n${clip(result.tail, 1500)}`,
        "steer-if-active",
      );
    } catch (error) {
      await leaveUnmerged(runId, member.id, `the smoke check \`${command}\` failed on this patch, and its worker could not be told: ${message(error)}`, { gateFailures: failures });
    }
  }

  /**
   * One batch of the merge queue. The first intent's worktree is brought up
   * to the checkout, the other patches are put on top of it, and the smoke
   * check runs once on all of them. On a pass every patch goes to the
   * checkout, which then holds exactly what was checked. On a failure the
   * batch is split in two and each half is checked in turn, until the patch
   * at fault stands alone and goes back to its worker. After the second
   * failure of one patch the intent stays unmerged for the bot.
   */
  async function runBatch(runId: string, ids: number[]): Promise<void> {
    const run = board.getRun(runId);
    if (!run || run.status !== "running" || rt.disposed) return;
    const command = run.settings.smokeCheck;
    const root = await rt.checkoutRoot(run);
    const members: GateMember[] = [];
    for (const id of ids) {
      const live = mergingIntent(runId, id);
      if (!live) continue;
      const worktree = live.intent.data.worktreePath ? String(live.intent.data.worktreePath) : null;
      const patch = board.getPatch(runId, WORK(id));
      if (!command || !worktree || !root || !patch) {
        await leaveUnmerged(runId, id, "the merge queue could not find the worktree, the checkout, or the patch");
        continue;
      }
      members.push({ id, worktree, patch });
    }
    const lead = members[0];
    if (!lead || !command || !root) return;
    const rest = members.slice(1);
    if (!(await prepareLead(runId, lead, root))) {
      await runBatch(runId, rest.map((m) => m.id));
      return;
    }

    // A patch that does not fit on top of the others waits for the next batch, where the worktree merge can help.
    const stacked: GateMember[] = [lead];
    const deferred: GateMember[] = [];
    if (rest.length) board.updateNode(lead.id, { data: { overlaid: true } });
    for (const other of rest) {
      if (!mergingIntent(runId, other.id)) continue;
      if (await git.overlay(lead.worktree, other.patch)) stacked.push(other);
      else deferred.push(other);
    }
    const result = await git.smoke(lead.worktree, command);
    // After a reload, prepareLead finds the mark and takes the other patches off.
    if (rt.disposed) return;
    if (rest.length) {
      await git.restore(lead.worktree, board.getPatch(runId, BASE(lead.id)), lead.patch);
      board.updateNode(lead.id, { data: { overlaid: null } });
    }
    if (board.getRun(runId)?.status !== "running") return;
    board.bumpStats(runId, { gateChecks: 1 });

    if (result.status === "failed") {
      if (stacked.length === 1) {
        await failGate(runId, lead, command, result);
      } else {
        board.bumpStats(runId, { gateBisects: 1 });
        const half = Math.ceil(stacked.length / 2);
        await runBatch(runId, stacked.slice(0, half).map((m) => m.id));
        await runBatch(runId, stacked.slice(half).map((m) => m.id));
      }
    } else {
      // Passed. Apply the patches, and learn whether the checkout moved under the check.
      const baseline = run.baselineCommit!;
      const applied = await rt.withRunLock(runId, async () => {
        const moved = !git.sameBytes(board.getPatch(runId, BASE(lead.id)), await git.snapshot(root, baseline));
        const outcomes: Array<{ member: GateMember; outcome: git.IntegrateResult }> = [];
        for (const member of stacked) {
          if (mergingIntent(runId, member.id)) outcomes.push({ member, outcome: await git.integrate(root, member.patch) });
        }
        return { moved, outcomes };
      });
      const landed = applied.outcomes.filter((o) => o.outcome.status !== "conflict").map((o) => o.member);
      // The check ran on exactly what the checkout now holds, unless something
      // else changed the checkout meanwhile or a patch of the batch stayed out.
      const stale = applied.moved || landed.length !== stacked.length || Boolean(smokeState.get(runId)?.running);
      const together = stacked.length > 1 ? { gateBatch: stacked.map((m) => m.id) } : {};
      const done: BoardNode[] = [];
      for (const member of landed) {
        const worker = String(board.getNode(member.id)?.data.finishedBy ?? `intent #${member.id}`);
        board.updateNode(member.id, { data: { gate: result, ...together } });
        board.finishIntent(member.id, { status: "unmerged", summary: "", origin: worker, quiet: true });
        done.push(settleIntegrated(member.id, { noticeAt: Date.now(), ...(stale ? {} : { smoke: result }) }));
      }
      if (landed.length) {
        board.bumpStats(runId, { gateLanded: landed.length, ...(stale ? {} : { checkoutSmoke: { status: "passed" as const, at: result.at } }) });
        if (stale) scheduleSmoke(runId, landed.at(-1)!.id);
      }
      for (const { member, outcome } of applied.outcomes) {
        if (outcome.status !== "conflict") continue;
        // Something outside the queue changed the checkout during the check. The next batch merges it in the worktree.
        const conflicts = Number(board.getNode(member.id)?.data.gateConflicts ?? 0) + 1;
        board.noteContention(runId, member.id, git.failedPaths(outcome.error), "conflicts");
        if (conflicts >= GATE_CONFLICT_LIMIT) {
          await leaveUnmerged(runId, member.id, `the patch does not apply to the checkout: ${oneLine(outcome.error, 600)}`, { gateConflicts: conflicts });
        } else {
          board.updateNode(member.id, { data: { gateConflicts: conflicts } });
          deferred.push(member);
        }
      }
      for (const node of done) await archiveWhenIdle(node);
      await rt.pump(runId);
    }
    if (deferred.length) await runBatch(runId, deferred.map((m) => m.id));
  }

  /** Archives a finished worker's thread unless a turn is still running; the idle event archives it then. */
  async function archiveWhenIdle(node: BoardNode): Promise<void> {
    if (!node.threadId) return;
    try {
      if ((await bb.sdk.threads.get({ threadId: node.threadId })).status !== "idle") return;
    } catch {
      return;
    }
    await rt.archiveChildThread(node);
  }

  /** Marks an intent, and every unmerged intent it resolves, as in the checkout. */
  function settleIntegrated(intentId: number, extra: Record<string, unknown> = {}): BoardNode {
    const intent = board.markIntegrated(intentId, extra);
    for (const id of (intent.data.resolves as number[] | undefined) ?? []) {
      const resolved = board.getNode(id);
      if (resolved?.status === "unmerged") board.markIntegrated(id, { resolvedBy: intentId });
      else if (resolved) board.updateNode(id, { data: { continuedBy: intentId } });
    }
    return intent;
  }

  /**
   * Runs the smoke check after an integration, one at a time per run. A burst
   * of integrations coalesces into one check, credited to the newest intent.
   * It runs outside the run lock so a slow check does not hold up dispatch.
   */
  function scheduleSmoke(runId: string, intentId: number): void {
    const command = board.getRun(runId)?.settings.smokeCheck;
    if (!command) return;
    const state = smokeState.get(runId) ?? { running: false, pending: null, command: null };
    if (intentId === PROBE && state.running && command === state.command) return;
    smokeState.set(runId, state);
    // A probe (0) never replaces an intent that waits for its check.
    if (intentId !== PROBE || state.pending === null) state.pending = intentId;
    if (state.running) return;
    state.running = true;
    void (async () => {
      try {
        while (state.pending !== null) {
          const target = state.pending;
          state.pending = null;
          const run = board.getRun(runId);
          const root = run ? await rt.checkoutRoot(run) : null;
          if (!run?.settings.smokeCheck || !root) break;
          state.command = run.settings.smokeCheck;
          const result = await git.smoke(root, state.command);
          if (rt.disposed) break;
          const latest = board.getRun(runId);
          if (!latest || latest.status !== "running") break;
          if (state.command !== latest.settings.smokeCheck) continue;
          // A change that landed during the check makes its result stale for the merge queue.
          if (state.pending === null) board.bumpStats(runId, { checkoutSmoke: { status: result.status, at: result.at } });
          if (target === PROBE) continue;
          board.updateNode(target, { data: { smoke: result } });
          if (result.status === "failed") {
            await rt.notifyBot(
              latest,
              `[Bots] The smoke check \`${run.settings.smokeCheck}\` failed (exit ${result.exitCode}) after intent #${target} was integrated. Dispatch an intent that fixes it, with #${target} in dependsOn.\n\n${clip(result.tail, 1500)}`,
            );
          }
        }
      } catch (error) {
        bb.log.warn(`smoke check for ${runId} failed to run: ${message(error)}`);
      } finally {
        smokeState.delete(runId);
      }
    })();
  }

  /**
   * Applies an unmerged intent's saved patch to the checkout. On success the
   * intent, and any unmerged intent it resolves, becomes done. On a conflict
   * it stays unmerged with the error.
   */
  async function integrateIntent(run: Run, intentId: number, opts: { notify?: boolean } = {}): Promise<{ ok: boolean; message: string }> {
    const patch = board.getPatch(run.id, WORK(intentId));
    const root = await rt.checkoutRoot(run);
    // `notify` is for a caller that is not the bot: the bot then hears of the outcome in a digest.
    const notice = opts.notify ? { noticeAt: Date.now() } : {};
    if (patch && !root) {
      board.updateNode(intentId, { data: { integrationError: "the bot's checkout could not be found", ...notice } });
      return { ok: false, message: "the bot's checkout could not be found" };
    }
    const result = await rt.withRunLock(run.id, async () => {
      if (board.requireRun(run.id).status !== "running") return null;
      return patch ? git.integrate(root, patch) : ({ status: "applied" } as const);
    });
    if (!result) return { ok: false, message: "Work stopped before integration." };
    if (result.status === "conflict") {
      board.updateNode(intentId, { data: { integrationError: `the patch does not apply to the checkout: ${oneLine(result.error, 600)}`, ...notice } });
      board.noteContention(run.id, intentId, git.failedPaths(result.error), "conflicts");
      return { ok: false, message: result.error };
    }
    settleIntegrated(intentId, notice);
    if (!patch) return { ok: true, message: "recorded; it changed no files" };
    scheduleSmoke(run.id, intentId);
    return { ok: true, message: result.status === "already-held" ? "already in the checkout" : "applied to the checkout" };
  }

  return { syncWorktree, scheduleGate, scheduleSmoke, integrateIntent };
}
