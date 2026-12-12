// Thread events: idle, active, failed, and deleted.

import { type BoardNode, LIVE_INTENT, oneLine, type Run } from "./board.js";
import { BG_RETRY_LIMIT, evaluateRapidIdle, LIMIT_RETRY_DELAYS_MS, NETWORK_RETRY_DELAYS_MS, RETRY_LIMIT, STARTUP_RESUME_DELAY_MS, TRANSIENT_RETRY_DELAYS_MS } from "./recovery.js";
import { message } from "./shared.js";
import type { Runtime } from "./runtime.js";

export function registerEvents(rt: Runtime): void {
  const { bb, board } = rt;

  async function onWorkerIdle(
    intent: BoardNode,
    thread: { id: string; activeBackgroundAgentCount?: number },
    lastAssistantText: string | undefined,
  ): Promise<void> {
    rt.cancelPendingRetry(intent.id);
    if (rt.stoppingThreads.has(thread.id)) return;
    if (intent.status === "running") {
      const interruption = await rt.readInterruption(thread.id);
      if (rt.disposed) return;
      const freshIntent = board.getNode(intent.id);
      if (!freshIntent) return;
      if (freshIntent.status !== "running") {
        if (!(LIVE_INTENT as readonly string[]).includes(freshIntent.status)) {
          await rt.archiveChildThread(freshIntent);
        }
        await rt.pump(freshIntent.runId);
        return;
      }
      const run = board.requireRun(freshIntent.runId);
      if (interruption) {
        await rt.handleInterruptedNode("worker", freshIntent, run, interruption);
        return;
      }
      const retries = Number(freshIntent.data.retries ?? 0);
      const backgroundRetries = Number(freshIntent.data.backgroundRetries ?? 0);
      const backgroundRunning = run.status === "running" ? await rt.hasActiveBackgroundJob(thread) : false;
      const now = Date.now();
      const rapid = evaluateRapidIdle(freshIntent, now, retries, backgroundRetries);
      if (rapid.triggered && run.status === "running") {
        await rt.handleInterruptedNode(
          "worker",
          freshIntent,
          run,
          { reason: "rapid-idle", key: null, at: now },
          { retries: rapid.restoreRetries, backgroundRetries: rapid.restoreBackgroundRetries },
        );
        return;
      }
      if (!rapid.triggered && backgroundRunning && backgroundRetries < BG_RETRY_LIMIT && run.status === "running") {
        board.updateNode(freshIntent.id, {
          data: { backgroundRetries: backgroundRetries + 1, rapidIdle: rapid.nextState },
        });
        try {
          await rt.sendText(
            thread.id,
            "[Bots] A background job is still running, so your intent is still open. Wait for it in the foreground or poll until it finishes, then record what you found and call bots_finish_intent. Do not end your turn while waiting on a background command.",
            "steer-if-active",
          );
          return;
        } catch (error) {
          bb.log.warn(`could not remind worker of intent #${freshIntent.id}: ${message(error)}`);
        }
      }
      if (!rapid.triggered && !backgroundRunning && retries < RETRY_LIMIT && run.status === "running") {
        board.updateNode(freshIntent.id, {
          data: { retries: retries + 1, rapidIdle: rapid.nextState },
        });
        try {
          await rt.sendText(
            thread.id,
            "[Bots] You ended your turn without calling bots_finish_intent, so your intent is still open. Continue from where you are, record what you found, and call bots_finish_intent.",
            "steer-if-active",
          );
          return;
        } catch (error) {
          bb.log.warn(`could not retry intent #${freshIntent.id}: ${message(error)}`);
        }
      }
      await rt.savePartial(run, freshIntent);
      const exhausted = board.finishIntent(freshIntent.id, {
        status: "exhausted",
        summary: lastAssistantText ? oneLine(lastAssistantText, 1500) : "",
        origin: "bots",
        error: `the worker ended its turn without calling bots_finish_intent, after ${retries} reminder${retries === 1 ? "" : "s"}`,
      });
      await rt.archiveChildThread(exhausted);
    } else if (!(LIVE_INTENT as readonly string[]).includes(intent.status)) {
      await rt.archiveChildThread(intent);
    }
    await rt.pump(intent.runId);
  }

  async function onReviewerIdle(
    review: BoardNode,
    thread: { id: string; activeBackgroundAgentCount?: number },
  ): Promise<void> {
    rt.cancelPendingRetry(review.id);
    if (rt.stoppingThreads.has(thread.id)) return;
    if (review.status !== "running") {
      await rt.archiveChildThread(review);
      return;
    }
    const interruption = await rt.readInterruption(thread.id);
    if (rt.disposed) return;
    const freshReview = board.getNode(review.id);
    if (!freshReview) return;
    if (freshReview.status !== "running") {
      await rt.archiveChildThread(freshReview);
      return;
    }
    const run = board.getRun(freshReview.runId);
    if (interruption) {
      await rt.handleInterruptedNode("reviewer", freshReview, run, interruption);
      return;
    }
    const retries = Number(freshReview.data.retries ?? 0);
    const backgroundRetries = Number(freshReview.data.backgroundRetries ?? 0);
    const backgroundRunning = run?.status === "running" ? await rt.hasActiveBackgroundJob(thread) : false;
    const now = Date.now();
    const rapid = evaluateRapidIdle(freshReview, now, retries, backgroundRetries);
    if (rapid.triggered && run?.status === "running") {
      await rt.handleInterruptedNode(
        "reviewer",
        freshReview,
        run,
        { reason: "rapid-idle", key: null, at: now },
        { retries: rapid.restoreRetries, backgroundRetries: rapid.restoreBackgroundRetries },
      );
      return;
    }
    if (!rapid.triggered && backgroundRunning && backgroundRetries < BG_RETRY_LIMIT && run?.status === "running") {
      board.updateNode(freshReview.id, {
        data: { backgroundRetries: backgroundRetries + 1, rapidIdle: rapid.nextState },
      });
      try {
        await rt.sendText(
          thread.id,
          "[Bots] A background job is still running, so your review is still open. Wait for it in the foreground or poll until it finishes, then call bots_submit_review. Do not end your turn while waiting on a background command.",
          "steer-if-active",
        );
        return;
      } catch {
        // Fall through and fail the review.
      }
    }
    if (!rapid.triggered && !backgroundRunning && retries < RETRY_LIMIT && run?.status === "running") {
      board.updateNode(freshReview.id, {
        data: { retries: retries + 1, rapidIdle: rapid.nextState },
      });
      try {
        await rt.sendText(
          thread.id,
          "[Bots] You ended your turn without calling bots_submit_review. Finish judging and submit your verdict.",
          "steer-if-active",
        );
        return;
      } catch {
        // Fall through and fail the review.
      }
    }
    const failed = board.failReview(freshReview.id, `the reviewer ended its turn without a verdict, after ${retries} reminder${retries === 1 ? "" : "s"}`);
    await rt.archiveChildThread(failed);
    await rt.settleNotices(freshReview.runId);
  }

  async function onBotIdle(run: Run, thread: { id: string }): Promise<void> {
    if (run.status !== "running" || board.isArchived(run.botId)) return;
    if (rt.stoppingThreads.has(thread.id)) return;
    const interruption = await rt.readInterruption(thread.id);
    if (rt.disposed) return;
    if (interruption) {
      const freshRun = board.getRun(run.id);
      if (!freshRun || freshRun.status !== "running") return;
      const prev = await rt.getBotInterruption(run.id);
      const isSame =
        prev != null &&
        prev.interruptedAt > 0 &&
        (interruption.key !== null && prev.interruptedKey !== null ? prev.interruptedKey === interruption.key : true);
      const now = Date.now();
      await rt.setBotInterruption(run.id, {
        interruptedAt: isSame ? prev.interruptedAt : (interruption.at ?? now),
        interruptedReason: interruption.reason,
        interruptedKey: interruption.key,
        interruptedResumedAt: isSame ? (prev.interruptedResumedAt ?? null) : null,
        interruptedResumedKey: isSame ? (prev.interruptedResumedKey ?? null) : (prev?.interruptedResumedKey ?? null),
      });
      if (interruption.reason === "host-daemon-restarted") {
        rt.scheduleBotResume(run.id, thread.id, STARTUP_RESUME_DELAY_MS);
      }
      return;
    }
    if (!rt.settings.stallNudge) return;
    if (board.countNodes(run.id, "intent", LIVE_INTENT) || board.countNodes(run.id, "question", ["open"]) || board.liveReview(run.id)) return;
    const openGoals = board.countNodes(run.id, "goal", ["open"]);
    const unmerged = board.countNodes(run.id, "intent", ["unmerged"]);
    let text: string | null = null;
    if (unmerged) {
      text = `${unmerged} intent${unmerged === 1 ? " is" : "s are"} unmerged and nothing else is running. Integrate, resolve, or stop ${unmerged === 1 ? "it" : "them"}.`;
    } else if (openGoals) {
      text = `${openGoals} goal${openGoals === 1 ? " is" : "s are"} open and no intent is queued, running, or waiting, so nothing is moving. Dispatch at least one intent, request a review, or finish as blocked with the reason.`;
    } else if (board.countNodes(run.id, "goal")) {
      const blocker = board.completeBlocker(run.id);
      if (blocker) text = `every goal is met, but the run cannot complete yet: ${blocker}`;
    }
    if (!text) return;
    const fingerprint = board.fingerprint(run.id);
    if (fingerprint === run.nudgeFingerprint) return;
    board.updateRun(run.id, { nudgeFingerprint: fingerprint });
    await rt.notifyBot(run, `[Bots] Run ${run.id}: ${text} If you are waiting for the user, say so in one sentence and end your turn.`);
  }

  function refresh(threadId: string) {
    const role = rt.roleFromDb(threadId);
    if (role) board.onChange?.(role.run.id);
  }
  bb.events.on("interaction.pending", async ({ thread }) => refresh(thread.id));
  bb.events.on("thread.active", async ({ thread }) => {
    refresh(thread.id);
    rt.touch(thread.id);
    rt.cancelPendingResume(thread.id);
    const intent = board.intentForThread(thread.id);
    if (intent) {
      rt.cancelPendingRetry(intent.id);
      if (intent.data.interruptedAt != null || intent.data.interruptedNotifiedAt != null) {
        board.updateNode(intent.id, {
          data: {
            interruptedAt: null,
            interruptedReason: null,
            interruptedKey: null,
            interruptedNotifiedAt: null,
          },
        });
      }
    }
    const review = board.reviewForThread(thread.id);
    if (review) {
      rt.cancelPendingRetry(review.id);
      if (review.data.interruptedAt != null || review.data.interruptedNotifiedAt != null) {
        board.updateNode(review.id, {
          data: {
            interruptedAt: null,
            interruptedReason: null,
            interruptedKey: null,
            interruptedNotifiedAt: null,
          },
        });
      }
    }
    const run = board.runForBot(thread.id);
    if (run) {
      const prev = await rt.getBotInterruption(run.id);
      if (prev && prev.interruptedAt > 0) {
        if (prev.interruptedResumedKey) {
          await rt.setBotInterruption(run.id, {
            interruptedAt: 0,
            interruptedReason: "",
            interruptedKey: null,
            interruptedResumedAt: prev.interruptedResumedAt ?? null,
            interruptedResumedKey: prev.interruptedResumedKey,
          });
        } else {
          await rt.clearBotInterruption(run.id);
        }
      }
    }
  });

  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    rt.touch(thread.id);
    const intent = board.intentForThread(thread.id);
    if (intent) {
      await rt.measureNode(intent, thread.id);
      return onWorkerIdle(intent, thread, lastAssistantText ?? undefined);
    }
    const review = board.reviewForThread(thread.id);
    if (review) {
      await rt.measureNode(review, thread.id);
      return onReviewerIdle(review, thread);
    }
    const run = board.runForBot(thread.id);
    if (run) {
      board.onChange?.(run.id);
      const reply = lastAssistantText?.trim();
      const afterStop = run.status !== "canceled" || board.pendingMessages(run.id).length > 0;
      if (reply && !rt.stoppingThreads.has(thread.id) && afterStop) {
        const prev = board.listNodes(run.id, "post", { order: "desc", limit: 1 })[0];
        if (prev?.origin !== "bot" || prev.summary !== reply) {
          board.post(run.id, "bot", reply, { final: run.status !== "running" }, thread.id);
        } else if (run.status !== "running" && !prev.data.final) {
          board.updateNode(prev.id, { data: { final: true } });
        }
      }
      if (run.status === "running") {
        const usage = await rt.threadUsage(thread.id);
        if (!rt.disposed && board.getRun(run.id)) board.bumpStats(run.id, { botTurns: 1, botTokens: usage });
      }
      return onBotIdle(run, thread);
    }
  });

  bb.events.on("thread.failed", async ({ thread, error }) => {
    const bot = board.runForBot(thread.id);
    if (bot) {
      board.post(bot.id, "system", `Bot thread failed. ${oneLine(message(error), 400)} Use Settings to switch threads.`, { warning: true });
      return;
    }
    const intent = board.intentForThread(thread.id);
    // A worker whose patch is in the merge queue has handed its work over; the queue decides what happens next.
    if (intent?.status === "merging") return;
    if (intent && (LIVE_INTENT as readonly string[]).includes(intent.status)) {
      const { cause, transient, network, limited } = await rt.readFailureCause(thread, error);
      const freshIntent = board.getNode(intent.id) ?? intent;
      const run = board.requireRun(freshIntent.runId);
      if (limited && run.status === "running") rt.noteLimitHit(run, thread.id, cause);
      if (!(LIVE_INTENT as readonly string[]).includes(freshIntent.status)) {
        rt.cancelPendingRetry(freshIntent.id);
        await rt.archiveChildThread(freshIntent);
        return;
      }
      const errorRetries = Number(freshIntent.data.errorRetries ?? 0);
      const delays = network ? NETWORK_RETRY_DELAYS_MS : limited ? LIMIT_RETRY_DELAYS_MS : TRANSIENT_RETRY_DELAYS_MS;
      if (transient && errorRetries < delays.length && run.status === "running") {
        rt.scheduleTransientRetry({
          role: "worker",
          run,
          node: freshIntent,
          threadId: thread.id,
          cause,
          delayMs: delays[errorRetries]!,
          attempt: errorRetries + 1,
          maxAttempts: delays.length,
          fallbackPrompt: `[Bots] Your turn failed with a transient error (${oneLine(cause, 200)}). Continue from where you are, record what you found, and call bots_finish_intent.`,
        });
        return;
      }
      await rt.failWorkerIntent(run, freshIntent, cause);
      return;
    }
    if (intent) {
      rt.cancelPendingRetry(intent.id);
      await rt.archiveChildThread(intent);
      return;
    }
    const review = board.reviewForThread(thread.id);
    if (review?.status === "running") {
      const { cause, transient, network, limited } = await rt.readFailureCause(thread, error);
      const freshReview = board.getNode(review.id) ?? review;
      const run = board.getRun(freshReview.runId);
      if (limited && run?.status === "running") rt.noteLimitHit(run, thread.id, cause);
      if (freshReview.status !== "running") {
        rt.cancelPendingRetry(freshReview.id);
        await rt.archiveChildThread(freshReview);
        return;
      }
      const errorRetries = Number(freshReview.data.errorRetries ?? 0);
      const delays = network ? NETWORK_RETRY_DELAYS_MS : limited ? LIMIT_RETRY_DELAYS_MS : TRANSIENT_RETRY_DELAYS_MS;
      if (transient && errorRetries < delays.length && run?.status === "running") {
        rt.scheduleTransientRetry({
          role: "reviewer",
          run,
          node: freshReview,
          threadId: thread.id,
          cause,
          delayMs: delays[errorRetries]!,
          attempt: errorRetries + 1,
          maxAttempts: delays.length,
          fallbackPrompt: `[Bots] Your review turn failed with a transient error (${oneLine(cause, 200)}). Continue judging and call bots_submit_review.`,
        });
        return;
      }
      await rt.failReviewerNode(freshReview, cause);
      return;
    }
    if (review) {
      rt.cancelPendingRetry(review.id);
      await rt.archiveChildThread(review);
    }
  });

  bb.events.on("thread.deleted", async ({ thread }) => {
    const bot = board.runForBot(thread.id);
    if (bot) {
      board.post(bot.id, "system", "BB deleted the bot thread. Open Settings to continue in a fresh thread.", { warning: true });
      return;
    }
    const intent = board.intentForThread(thread.id);
    if (intent && (LIVE_INTENT as readonly string[]).includes(intent.status)) {
      rt.cancelPendingRetry(intent.id);
      board.finishIntent(intent.id, { status: "stopped", summary: "", origin: "bots", error: "the worker thread was deleted" });
      await rt.pump(intent.runId);
      return;
    }
    const review = board.reviewForThread(thread.id);
    if (review?.status === "running") {
      rt.cancelPendingRetry(review.id);
      board.failReview(review.id, "the reviewer thread was deleted");
      await rt.settleNotices(review.runId);
    }
  });
}
